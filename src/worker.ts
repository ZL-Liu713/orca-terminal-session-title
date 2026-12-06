import { existsSync, readdirSync, watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  createLiveSessionDiscoverer,
  resolveAgySessionFromLogs,
  resolveUnclaimedAgySessionFromLogs,
  scanRecentAgyCliLogs,
  type AgyCliLogSnapshot,
  type LiveSessionBinding,
  type LiveSessionDiscoverer
} from './live-sessions'
import {
  createOrcaCliClient,
  findTerminalRecord,
  inspectTabLayout,
  type OrcaCliClient,
  type OrcaTerminalRecord
} from './orca-cli'
import {
  extractCodexTerminalOscTitle,
  lookupLocalSessionTitle,
  sanitizeTitle,
  shouldUpdateTitle,
  type LocalLookupOptions,
  type ResolvedSessionTitle,
  type ShouldUpdateTitleOptions
} from './title-resolver'

const AUTO_TITLES_STORAGE_KEY = 'autoTitles.v1'
const MAX_STORED_ENTRIES = 600
const RETRY_DELAYS_MS = [2000, 5000, 10000]
const DEFAULT_POLL_INTERVAL_MS = 2500

export type SyncSettings = {
  enabled: boolean
  maxLength: number
  respectManualTitle: boolean
  splitPaneMode: 'pane-only' | 'tab-and-pane'
  showStatusBarItem: boolean
}

export type WorkerDependencies = {
  cli?: OrcaCliClient
  liveDiscoverer?: LiveSessionDiscoverer
  scanAgyLogs?: () => AgyCliLogSnapshot[]
  platform?: NodeJS.Platform
  lookupLocal?: (
    agent: string | null | undefined,
    sessionId: string | null | undefined
  ) => Promise<ResolvedSessionTitle | null>
  lookupOptions?: LocalLookupOptions
  retryDelaysMs?: readonly number[]
  startupDelayMs?: number
  workspaceDebounceMs?: number
  pollIntervalMs?: number
  enableFileWatchers?: boolean
}

type SyncTarget = {
  workspaceId: string | null
  paneKey?: string | null
  terminalId?: string | null
  agent?: string | null
  sessionId?: string | null
  forceLiveSession?: boolean
}

type SyncOutcome =
  | { status: 'updated'; title: string; authoritative: boolean; target: string }
  | { status: 'unchanged'; authoritative: boolean }
  | { status: 'skipped'; reason: string; authoritative: boolean }

let activeCleanup: (() => void) | null = null

function parseAutoTitles(raw: JsonValue | null): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && v.trim()) {
      out[k] = v
    }
  }
  return out
}

function pruneAutoTitles(map: Record<string, string>): Record<string, string> {
  const entries = Object.entries(map)
  if (entries.length <= MAX_STORED_ENTRIES) return map
  return Object.fromEntries(entries.slice(entries.length - MAX_STORED_ENTRIES))
}

function getTabStorageKeys(terminal: OrcaTerminalRecord): string[] {
  const keys = [`tab:${terminal.tabId}`, `handle:${terminal.handle}`]
  if (terminal.ptyId) {
    keys.push(`pty:${terminal.ptyId}`, `tab:pty:${terminal.ptyId}`)
  }
  return keys
}

function getPaneStorageKeys(terminal: OrcaTerminalRecord): string[] {
  const keys = [`pane:${terminal.tabId}:${terminal.leafId}`, `pane-handle:${terminal.handle}`]
  if (terminal.ptyId) {
    keys.push(`pane-pty:${terminal.ptyId}`)
  }
  return keys
}

function findMatchingAutoTitle(
  store: Record<string, string>,
  keys: readonly string[],
  currentTitle: string | null | undefined
): string | null {
  const current = currentTitle?.trim() ?? ''
  if (current) {
    for (const k of keys) {
      if (store[k] && store[k].trim() === current) {
        return store[k]
      }
    }
  }
  for (const k of keys) {
    if (store[k]) return store[k]
  }
  return null
}

async function readSettings(orca: OrcaWorkerApi): Promise<SyncSettings> {
  try {
    const all = await orca.settings.get()
    return {
      enabled: typeof all.enabled === 'boolean' ? all.enabled : true,
      maxLength: typeof all.maxLength === 'number' ? all.maxLength : 32,
      respectManualTitle: typeof all.respectManualTitle === 'boolean' ? all.respectManualTitle : true,
      splitPaneMode: all.splitPaneMode === 'tab-and-pane' ? 'tab-and-pane' : 'pane-only',
      showStatusBarItem: typeof all.showStatusBarItem === 'boolean' ? all.showStatusBarItem : false
    }
  } catch {
    return {
      enabled: true,
      maxLength: 32,
      respectManualTitle: true,
      splitPaneMode: 'pane-only',
      showStatusBarItem: false
    }
  }
}

function collectWatchDirs(options?: LocalLookupOptions): string[] {
  const home = options?.homeDir ?? homedir()
  const agyDir = options?.antigravityAppDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR ?? join(home, '.gemini', 'antigravity-cli')
  const dirs = new Set<string>([
    join(agyDir, 'annotations'),
    join(agyDir, 'presence'),
    join(agyDir, 'cache'),
    join(agyDir, 'log'),
    join(home, '.codex'),
    join(home, '.codex', 'thread-writer-locks'),
    join(home, '.trae', 'cli'),
    join(home, '.claude', 'projects')
  ])

  const userDataCandidates = [
    options?.orcaUserDataDir,
    process.env.ORCA_USER_DATA_PATH,
    process.env.APPDATA ? join(process.env.APPDATA, 'orca') : undefined,
    join(home, 'Library', 'Application Support', 'orca'),
    join(home, '.config', 'orca')
  ].filter((v): v is string => Boolean(v))

  for (const dataDir of userDataCandidates) {
    const accountsDir = join(dataDir, 'codex-accounts')
    if (!existsSync(accountsDir)) continue
    try {
      for (const account of readdirSync(accountsDir)) {
        dirs.add(join(accountsDir, account, 'home'))
      }
    } catch {
      // Ignore unreadable dir
    }
  }

  return Array.from(dirs).filter((d) => existsSync(d))
}

export function createWorkerRuntime(orca: OrcaWorkerApi, deps: WorkerDependencies = {}) {
  const cli = deps.cli ?? createOrcaCliClient()
  const liveDiscoverer = deps.liveDiscoverer ?? createLiveSessionDiscoverer()
  const scanAgyLogs = deps.scanAgyLogs ?? (() => scanRecentAgyCliLogs(deps.lookupOptions?.antigravityAppDataDir))
  const platform = deps.platform ?? process.platform
  const isPosixLiveDiscovery = platform === 'darwin' || platform === 'linux'
  const lookupLocal =
    deps.lookupLocal ??
    ((agent: string | null | undefined, sessionId: string | null | undefined) =>
      lookupLocalSessionTitle(agent, sessionId, deps.lookupOptions))
  const retryDelaysMs = deps.retryDelaysMs ?? RETRY_DELAYS_MS
  const startupDelayMs = deps.startupDelayMs ?? 1000
  const workspaceDebounceMs = deps.workspaceDebounceMs ?? 400
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const enableFileWatchers = deps.enableFileWatchers ?? true

  let disposed = false
  let autoTitlesLoaded = false
  let autoTitles: Record<string, string> = {}
  let liveScanRunning = false
  const inFlight = new Set<string>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const workspaceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const lastLiveSignatures = new Map<string, string>()
  const watchers: FSWatcher[] = []
  let watchDebounceTimer: ReturnType<typeof setTimeout> | null = null

  async function syncStatusBarVisibility(): Promise<void> {
    if (disposed) return
    const settings = await readSettings(orca)
    try {
      await orca.host.call('statusBar.update', {
        id: 'sync',
        visible: settings.showStatusBarItem
      })
    } catch {
      // statusBar.update is desktop-only; ignore in headless/test hosts if unavailable
    }
  }

  async function ensureAutoTitles(): Promise<Record<string, string>> {
    if (autoTitlesLoaded) return autoTitles
    try {
      autoTitles = parseAutoTitles(await orca.storage.get(AUTO_TITLES_STORAGE_KEY))
    } catch {
      autoTitles = {}
    }
    autoTitlesLoaded = true
    return autoTitles
  }

  async function saveAutoTitles(keys: readonly string[], title: string): Promise<void> {
    const store = await ensureAutoTitles()
    let changed = false
    for (const key of keys) {
      if (store[key] !== title) {
        store[key] = title
        changed = true
      }
    }
    if (!changed) return
    autoTitles = pruneAutoTitles(store)
    try {
      await orca.storage.set(AUTO_TITLES_STORAGE_KEY, autoTitles)
    } catch (err) {
      orca.log(`storage write failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function clearRetry(key: string): void {
    const existing = retryTimers.get(key)
    if (existing) {
      clearTimeout(existing)
      retryTimers.delete(key)
    }
  }

  async function resolveSessionTitle(
    agent: string | null | undefined,
    sessionId: string | null | undefined,
    workspaceId: string | null,
    maxLength: number,
    excludeSessionIds?: ReadonlySet<string>
  ): Promise<ResolvedSessionTitle | null> {
    // 1. Prefer crisp local AI-generated or user-renamed session titles (AGY, Codex, Trae, Claude).
    if (sessionId) {
      const local = await lookupLocal(agent, sessionId)
      if (local) {
        const clean = sanitizeTitle(local.title, maxLength)
        if (clean) {
          return { ...local, title: clean }
        }
      }
    }

    // 2. Universal fallback via Orca's Agent Session History (covers all other Orca-supported agents).
    try {
      const params = workspaceId ? { workspaceId, limit: 100 } : { limit: 100 }
      let { sessions } = await orca.host.call('agent.listSessions', params)
      let match = sessionId ? sessions.find((s) => s.sessionId === sessionId) : undefined

      if (!match && sessionId && workspaceId) {
        const globalRes = await orca.host.call('agent.listSessions', { limit: 100 })
        sessions = globalRes.sessions
        match = sessions.find((s) => s.sessionId === sessionId)
      }

      if (!match && !sessionId) {
        const normalizedAgent = (agent ?? '').toLowerCase()
        const running = sessions.filter(
          (s) =>
            s.running &&
            (!normalizedAgent || s.agent.toLowerCase() === normalizedAgent) &&
            !excludeSessionIds?.has(s.sessionId.toLowerCase())
        )
        if (running.length === 1) {
          match = running[0]
        }
      }

      if (match?.title) {
        const clean = sanitizeTitle(match.title, maxLength)
        if (clean) {
          const isAuthoritativeAgent =
            !['antigravity', 'codex', 'trae', 'claude'].includes(match.agent.toLowerCase())
          return {
            title: clean,
            authoritative: isAuthoritativeAgent,
            source: `orca:history:${match.agent}`
          }
        }
      }
    } catch {
      // history:read unavailable or transient failure; skip silently.
    }

    return null
  }

  async function resolveAgentInfoFromHost(
    workspaceId: string | null,
    terminal: OrcaTerminalRecord | null,
    terminalId: string | null | undefined
  ): Promise<{ agent: string | null; sessionId: string | null; otherSessionIds: Set<string>; sameAgentUnboundCount: number }> {
    const otherSessionIds = new Set<string>()
    let sameAgentUnboundCount = 0
    try {
      const params = workspaceId && orca.api.minor >= 10 ? { workspaceId } : undefined
      const { agents } = await orca.host.call('agents.list', params)
      const candidates = new Set<string>(
        [terminalId, terminal?.handle, terminal?.ptyId].filter((v): v is string => Boolean(v))
      )
      const matched = agents.find((a) => a.terminalId && candidates.has(a.terminalId))
      const matchedAgent = (matched?.agent ?? terminal?.agentIdentity ?? '').toLowerCase()
      for (const a of agents) {
        const isSelf = Boolean(a.terminalId && candidates.has(a.terminalId))
        if (!isSelf && a.sessionId) {
          otherSessionIds.add(a.sessionId.toLowerCase())
        }
        if (matchedAgent && (a.agent ?? '').toLowerCase() === matchedAgent && !a.sessionId) {
          sameAgentUnboundCount += 1
        }
      }
      if (matched) {
        return {
          agent: matched.agent ?? null,
          sessionId: matched.sessionId ?? null,
          otherSessionIds,
          sameAgentUnboundCount
        }
      }
    } catch {
      // Ignore if workspace is not focused or host call fails.
    }
    return { agent: null, sessionId: null, otherSessionIds, sameAgentUnboundCount }
  }

  function matchLiveBinding(
    bindings: readonly LiveSessionBinding[],
    terminal: OrcaTerminalRecord
  ): LiveSessionBinding | null {
    const paneKey = `${terminal.tabId}:${terminal.leafId}`
    return (
      bindings.find((b) => b.terminalHandle === terminal.handle) ??
      bindings.find((b) => b.paneKey === paneKey) ??
      bindings.find((b) => b.tabId === terminal.tabId) ??
      null
    )
  }

  async function collectKnownSessionTitles(
    workspaceId: string | null,
    maxLength: number
  ): Promise<Set<string>> {
    const known = new Set<string>()
    try {
      const params = workspaceId ? { workspaceId, limit: 100 } : { limit: 100 }
      const { sessions } = await orca.host.call('agent.listSessions', params)
      for (const s of sessions) {
        if (!s.title) continue
        const raw = s.title.trim()
        if (raw) known.add(raw)
        const clean = sanitizeTitle(raw, maxLength)
        if (clean) known.add(clean)
      }
    } catch {
      // Ignore if history:read is unavailable
    }
    return known
  }

  async function canAutoUpdateTitle(
    currentTitle: string | null | undefined,
    lastAutoTitle: string | null | undefined,
    nextTitle: string,
    respectManualTitle: boolean,
    workspaceId: string | null,
    maxLength: number
  ): Promise<boolean> {
    if (shouldUpdateTitle(currentTitle, lastAutoTitle, nextTitle, respectManualTitle)) {
      return true
    }
    const current = currentTitle?.trim() ?? ''
    if (!current || current === nextTitle || !respectManualTitle) {
      return false
    }
    // Check if the existing tab title matches a known session title (e.g. Orca's native initial title before /rename or /resume)
    const knownSessionTitles = await collectKnownSessionTitles(workspaceId, maxLength)
    const opts: ShouldUpdateTitleOptions = { knownSessionTitles }
    if (shouldUpdateTitle(currentTitle, lastAutoTitle, nextTitle, respectManualTitle, opts)) {
      return true
    }
    // Also recognize Codex's native "<thread title> | <folder>" OSC format if it was cached as the tab title
    const strippedCodex = extractCodexTerminalOscTitle(current, maxLength)
    if (strippedCodex && (strippedCodex === nextTitle || knownSessionTitles.has(strippedCodex))) {
      return true
    }
    return false
  }

  async function syncSingleTarget(
    target: SyncTarget,
    preloadedBindings?: readonly LiveSessionBinding[],
    preloadedAgyLogs?: readonly AgyCliLogSnapshot[],
    claimedAgyLogs?: Set<string>,
    claimedSessionIds?: Set<string>,
    unclaimedAgyTerminalCount?: number
  ): Promise<SyncOutcome> {
    if (disposed) return { status: 'skipped', reason: 'disposed', authoritative: true }

    const settings = await readSettings(orca)
    if (!settings.enabled) {
      return { status: 'skipped', reason: 'disabled', authoritative: true }
    }

    const dedupeKey = target.terminalId ?? target.paneKey ?? target.sessionId ?? 'unknown'
    if (inFlight.has(dedupeKey)) {
      return { status: 'skipped', reason: 'in-flight', authoritative: false }
    }

    inFlight.add(dedupeKey)
    try {
      let snapshot = await cli.listTerminals(target.workspaceId)
      let terminal = findTerminalRecord(snapshot.terminals, {
        paneKey: target.paneKey,
        terminalId: target.terminalId
      })
      if (!terminal && target.workspaceId) {
        snapshot = await cli.listTerminals(null)
        terminal = findTerminalRecord(snapshot.terminals, {
          paneKey: target.paneKey,
          terminalId: target.terminalId
        })
      }
      if (!terminal) {
        return { status: 'skipped', reason: 'terminal-not-found', authoritative: false }
      }

      let agent = target.agent ?? terminal.agentIdentity ?? null
      let sessionId = target.sessionId ?? null
      let hasOsLiveBinding = Boolean(target.forceLiveSession)
      const excludeSessionIds = new Set<string>(claimedSessionIds ?? [])
      let unboundSameAgentCount = unclaimedAgyTerminalCount ?? 0

      // Prefer live OS-level session binding when available (reflects live /resume even before any prompt is sent)
      if (!target.forceLiveSession) {
        const bindings = preloadedBindings ?? (await liveDiscoverer.discover())
        const live = matchLiveBinding(bindings, terminal)
        if (live) {
          agent = live.agent
          sessionId = live.sessionId
          hasOsLiveBinding = true
        }
      }

      if (!sessionId || !agent) {
        const hostInfo = await resolveAgentInfoFromHost(
          target.workspaceId ?? terminal.worktreeId ?? null,
          terminal,
          target.terminalId
        )
        agent = agent ?? hostInfo.agent
        sessionId = sessionId ?? hostInfo.sessionId
        for (const otherId of hostInfo.otherSessionIds) {
          excludeSessionIds.add(otherId)
        }
        if (unboundSameAgentCount === 0 && hostInfo.sameAgentUnboundCount > 0) {
          unboundSameAgentCount = hostInfo.sameAgentUnboundCount
        }
      }

      // Windows / non-lsof live /resume tracking for Antigravity via interactive cli-*.log stream history
      const normalizedAgent = (agent ?? '').toLowerCase()
      if (!hasOsLiveBinding && normalizedAgent === 'antigravity') {
        const logs = preloadedAgyLogs ?? scanAgyLogs()
        const usedLogs = claimedAgyLogs ?? new Set<string>()
        if (sessionId) {
          const liveSessionId = resolveAgySessionFromLogs(sessionId, logs, usedLogs)
          if (liveSessionId) {
            sessionId = liveSessionId
          }
        } else {
          // Claim other terminals' logs first so we never steal another tab's log
          for (const otherId of excludeSessionIds) {
            resolveAgySessionFromLogs(otherId, logs, usedLogs)
          }
          const unclaimedSessionId = resolveUnclaimedAgySessionFromLogs(
            logs,
            usedLogs,
            excludeSessionIds,
            Math.max(1, unboundSameAgentCount)
          )
          if (unclaimedSessionId) {
            sessionId = unclaimedSessionId
          }
        }
      }

      if (sessionId) {
        claimedSessionIds?.add(sessionId.toLowerCase())
      }

      let resolved: ResolvedSessionTitle | null = null
      // Windows / non-lsof live /resume & /rename tracking for Codex via its real-time OSC terminal title
      if (!hasOsLiveBinding && normalizedAgent === 'codex') {
        const codexOscTitle = extractCodexTerminalOscTitle(terminal.title, settings.maxLength)
        if (codexOscTitle) {
          resolved = {
            title: codexOscTitle,
            authoritative: true,
            source: 'codex:osc-title'
          }
        }
      }

      if (!resolved) {
        resolved = await resolveSessionTitle(
          agent,
          sessionId,
          target.workspaceId ?? terminal.worktreeId ?? null,
          settings.maxLength,
          excludeSessionIds
        )
      }
      if (!resolved) {
        return { status: 'skipped', reason: 'title-not-ready', authoritative: false }
      }

      const layout = inspectTabLayout(snapshot.visualLayouts, terminal.tabId, terminal.leafId)
      const isSplit = (layout?.paneCount ?? 1) > 1
      const store = await ensureAutoTitles()
      const tabKeys = getTabStorageKeys(terminal)
      const paneKeys = getPaneStorageKeys(terminal)

      const currentTabTitle = layout?.tabTitle ?? terminal.title ?? null
      const currentPaneTitle = terminal.paneTitle ?? layout?.paneTitle ?? null
      const lastAutoTab = findMatchingAutoTitle(store, tabKeys, currentTabTitle)
      const lastAutoPane = findMatchingAutoTitle(store, paneKeys, currentPaneTitle)
      const effectiveWorkspaceId = target.workspaceId ?? terminal.worktreeId ?? null

      let updatedAny = false

      if (!isSplit) {
        if (
          await canAutoUpdateTitle(
            currentTabTitle,
            lastAutoTab,
            resolved.title,
            settings.respectManualTitle,
            effectiveWorkspaceId,
            settings.maxLength
          )
        ) {
          await cli.renameTab(terminal.handle, resolved.title)
          await saveAutoTitles(tabKeys, resolved.title)
          orca.log(`renamed tab ${terminal.tabId} (${agent ?? 'agent'}) -> "${resolved.title}" [${resolved.source}]`)
          updatedAny = true
        } else if (currentTabTitle?.trim() === resolved.title) {
          // Ensure all current keys (e.g. after reattach changing tabId) stay recorded as auto-managed
          await saveAutoTitles(tabKeys, resolved.title)
        }
      } else {
        if (
          await canAutoUpdateTitle(
            currentPaneTitle,
            lastAutoPane,
            resolved.title,
            settings.respectManualTitle,
            effectiveWorkspaceId,
            settings.maxLength
          )
        ) {
          await cli.setPaneTitle(terminal.handle, resolved.title)
          await saveAutoTitles(paneKeys, resolved.title)
          orca.log(`renamed pane ${terminal.leafId} (${agent ?? 'agent'}) -> "${resolved.title}" [${resolved.source}]`)
          updatedAny = true
        } else if (currentPaneTitle?.trim() === resolved.title) {
          await saveAutoTitles(paneKeys, resolved.title)
        }
        if (
          settings.splitPaneMode === 'tab-and-pane' &&
          (await canAutoUpdateTitle(
            currentTabTitle,
            lastAutoTab,
            resolved.title,
            settings.respectManualTitle,
            effectiveWorkspaceId,
            settings.maxLength
          ))
        ) {
          await cli.renameTab(terminal.handle, resolved.title)
          await saveAutoTitles(tabKeys, resolved.title)
          updatedAny = true
        }
      }

      if (updatedAny) {
        return {
          status: 'updated',
          title: resolved.title,
          authoritative: resolved.authoritative,
          target: terminal.handle
        }
      }
      return { status: 'unchanged', authoritative: resolved.authoritative }
    } catch (err) {
      orca.log(`sync failed (${dedupeKey}): ${err instanceof Error ? err.message : String(err)}`)
      return { status: 'skipped', reason: 'error', authoritative: false }
    } finally {
      inFlight.delete(dedupeKey)
    }
  }

  function scheduleSyncWithRetry(target: SyncTarget, attempt = 0): void {
    if (disposed) return
    const key = target.terminalId ?? target.paneKey ?? target.sessionId ?? 'unknown'
    clearRetry(key)

    void (async () => {
      const outcome = await syncSingleTarget(target)
      if (disposed) return
      if (outcome.authoritative) return
      if (outcome.status === 'skipped' && (outcome.reason === 'disabled' || outcome.reason === 'disposed')) {
        return
      }
      if (attempt >= retryDelaysMs.length) return

      const delay = retryDelaysMs[attempt]
      const timer = setTimeout(() => {
        retryTimers.delete(key)
        scheduleSyncWithRetry(target, attempt + 1)
      }, delay)
      retryTimers.set(key, timer)
    })()
  }

  /**
   * Fast live-binding scan: detects /resume session switches and /rename title updates
   * without waiting for any agent lifecycle hook. Makes ZERO Orca CLI calls when nothing changed.
   */
  async function syncLiveBindings(force = false): Promise<{ updated: number; checked: number }> {
    if (disposed || liveScanRunning) return { updated: 0, checked: 0 }
    const settings = await readSettings(orca)
    if (!settings.enabled) return { updated: 0, checked: 0 }

    liveScanRunning = true
    let updated = 0
    let checked = 0
    try {
      const bindings = await liveDiscoverer.discover()
      const activeKeys = new Set<string>()

      for (const b of bindings) {
        const key = b.terminalHandle ?? b.paneKey ?? `pid:${b.pid}`
        activeKeys.add(key)

        const resolved = await resolveSessionTitle(b.agent, b.sessionId, b.worktreeId, settings.maxLength)
        const signature = `${b.sessionId}::${resolved?.title ?? ''}`

        if (!force && lastLiveSignatures.get(key) === signature) {
          continue
        }

        checked += 1
        cli.invalidateCache()
        const outcome = await syncSingleTarget(
          {
            workspaceId: b.worktreeId,
            paneKey: b.paneKey,
            terminalId: b.terminalHandle,
            agent: b.agent,
            sessionId: b.sessionId,
            forceLiveSession: true
          },
          bindings
        )

        if (outcome.status === 'updated') {
          updated += 1
          lastLiveSignatures.set(key, signature)
        } else if (outcome.status === 'unchanged') {
          lastLiveSignatures.set(key, signature)
        }
      }

      // Evict signatures of exited terminals
      for (const key of lastLiveSignatures.keys()) {
        if (!activeKeys.has(key)) {
          lastLiveSignatures.delete(key)
        }
      }
    } catch (err) {
      orca.log(`live scan error: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      liveScanRunning = false
    }
    return { updated, checked }
  }

  function triggerDebouncedLiveScan(): void {
    if (disposed) return
    if (watchDebounceTimer) return
    watchDebounceTimer = setTimeout(() => {
      watchDebounceTimer = null
      if (isPosixLiveDiscovery) {
        void syncLiveBindings(false)
      } else {
        void runNonPosixLiveSync()
      }
    }, 350)
  }

  let nonPosixSyncRunning = false
  async function runNonPosixLiveSync(): Promise<void> {
    if (disposed || nonPosixSyncRunning) return
    nonPosixSyncRunning = true
    try {
      await syncAllWorkspaces()
    } finally {
      nonPosixSyncRunning = false
    }
  }

  function startFileWatchers(): void {
    if (!enableFileWatchers) return
    for (const dir of collectWatchDirs(deps.lookupOptions)) {
      try {
        const watcher = watch(dir, { persistent: false }, () => {
          triggerDebouncedLiveScan()
        })
        watcher.on('error', () => {
          // Ignore transient watcher errors (e.g. rotated/removed folder)
        })
        watchers.push(watcher)
      } catch {
        // Skip directories that cannot be watched
      }
    }
  }

  async function syncWorkspace(
    workspaceId: string,
    preloadedBindings?: readonly LiveSessionBinding[],
    preloadedAgyLogs?: readonly AgyCliLogSnapshot[],
    claimedAgyLogs?: Set<string>,
    claimedSessionIds?: Set<string>
  ): Promise<{ updated: number; checked: number }> {
    if (disposed) return { updated: 0, checked: 0 }
    const settings = await readSettings(orca)
    if (!settings.enabled) return { updated: 0, checked: 0 }

    let updated = 0
    let checked = 0
    try {
      const bindings = preloadedBindings ?? (await liveDiscoverer.discover())
      const agyLogs = preloadedAgyLogs ?? (isPosixLiveDiscovery ? undefined : scanAgyLogs())
      const claimedLogs = claimedAgyLogs ?? new Set<string>()
      const claimedSessions = claimedSessionIds ?? new Set<string>()
      const params = orca.api.minor >= 10 ? { workspaceId } : undefined
      const { agents } = await orca.host.call('agents.list', params)

      // Two-pass order: process terminals that already have a host sessionId first so they claim
      // their own logs & session IDs before any freshly opened terminal (sessionId === null) runs.
      const boundItems = agents.filter((a) => Boolean(a.sessionId))
      const unboundItems = agents.filter((a) => !a.sessionId && Boolean(a.terminalId))
      const unboundAgyCount = unboundItems.filter((a) => (a.agent ?? '').toLowerCase() === 'antigravity').length

      for (const item of boundItems) {
        if (item.sessionId) claimedSessions.add(item.sessionId.toLowerCase())
      }

      for (const item of [...boundItems, ...unboundItems]) {
        if (!item.terminalId && !item.sessionId) continue
        checked += 1
        const res = await syncSingleTarget(
          {
            workspaceId,
            terminalId: item.terminalId,
            agent: item.agent,
            sessionId: item.sessionId ?? null
          },
          bindings,
          agyLogs,
          claimedLogs,
          claimedSessions,
          !item.sessionId && (item.agent ?? '').toLowerCase() === 'antigravity' ? unboundAgyCount : undefined
        )
        if (res.status === 'updated') updated += 1
      }
    } catch (err) {
      orca.log(`workspace sync skipped (${workspaceId}): ${err instanceof Error ? err.message : String(err)}`)
    }
    return { updated, checked }
  }

  async function syncAllWorkspaces(): Promise<{ updated: number; checked: number; workspaces: number }> {
    if (disposed) return { updated: 0, checked: 0, workspaces: 0 }
    const settings = await readSettings(orca)
    if (!settings.enabled) return { updated: 0, checked: 0, workspaces: 0 }

    cli.invalidateCache()
    // 1. Sync all live OS-bound agent terminals first (handles /resume & /rename immediately on macOS/Linux)
    const liveRes = isPosixLiveDiscovery ? await syncLiveBindings(true) : { updated: 0, checked: 0 }
    let updated = liveRes.updated
    let checked = liveRes.checked
    let workspacesCount = 0

    // 2. Sweep all workspaces via Orca host API (and on Windows, resolve live /resume from AGY logs & Codex OSC titles)
    try {
      const bindings = isPosixLiveDiscovery ? await liveDiscoverer.discover() : []
      const agyLogs = isPosixLiveDiscovery ? undefined : scanAgyLogs()
      const claimedAgyLogs = new Set<string>()
      const claimedSessionIds = new Set<string>()
      const { workspaces } = await orca.host.call('workspace.list', { includeStatus: true })
      const targets = workspaces.filter((w) => (w.status?.terminalCount ?? 1) > 0)
      for (const ws of targets) {
        workspacesCount += 1
        const res = await syncWorkspace(ws.id, bindings, agyLogs, claimedAgyLogs, claimedSessionIds)
        updated += res.updated
        checked += res.checked
      }
    } catch (err) {
      orca.log(`syncAllWorkspaces failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    return { updated, checked, workspaces: workspacesCount }
  }

  const disposables = [
    orca.events.on('agent.status.changed', (event) => {
      scheduleSyncWithRetry({
        workspaceId: event.workspaceListId ?? event.workspaceId ?? null,
        paneKey: event.paneKey,
        terminalId: event.terminalId ?? null,
        sessionId: event.sessionId ?? null
      })
    }),

    orca.events.on('workspace.changed', (event) => {
      const wsId = event.context?.workspaceId
      if (!wsId) return
      const existing = workspaceTimers.get(wsId)
      if (existing) clearTimeout(existing)
      const timer = setTimeout(() => {
        workspaceTimers.delete(wsId)
        void syncWorkspace(wsId)
      }, workspaceDebounceMs)
      workspaceTimers.set(wsId, timer)
    }),

    orca.settings.onDidChange((change) => {
      if (change.key === 'showStatusBarItem') {
        void syncStatusBarVisibility()
      } else if (change.key === 'enabled' || change.key === 'maxLength' || change.key === 'respectManualTitle') {
        lastLiveSignatures.clear()
        void syncAllWorkspaces()
      }
    }),

    orca.commands.register('syncNow', async () => {
      lastLiveSignatures.clear()
      const summary = await syncAllWorkspaces()
      return `Synced ${summary.updated} terminal title(s) across ${summary.checked} agent(s) in ${summary.workspaces} workspace(s).`
    })
  ]

  startFileWatchers()
  void syncStatusBarVisibility()

  let startupTimer: ReturnType<typeof setTimeout> | null = null
  if (startupDelayMs >= 0) {
    startupTimer = setTimeout(() => {
      startupTimer = null
      void syncAllWorkspaces()
    }, startupDelayMs)
  }

  let pollTimer: ReturnType<typeof setInterval> | null = null
  if (pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (isPosixLiveDiscovery) {
        void syncLiveBindings(false)
      } else {
        void runNonPosixLiveSync()
      }
    }, pollIntervalMs)
  }

  const cleanup = () => {
    disposed = true
    if (startupTimer) {
      clearTimeout(startupTimer)
      startupTimer = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer)
      watchDebounceTimer = null
    }
    for (const watcher of watchers) {
      try {
        watcher.close()
      } catch {
        // Ignore close errors
      }
    }
    watchers.length = 0
    for (const timer of retryTimers.values()) clearTimeout(timer)
    retryTimers.clear()
    for (const timer of workspaceTimers.values()) clearTimeout(timer)
    workspaceTimers.clear()
    for (const d of disposables) d.dispose()
  }

  return {
    syncSingleTarget,
    syncLiveBindings,
    syncWorkspace,
    syncAllWorkspaces,
    cleanup
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
  const runtime = createWorkerRuntime(orca)
  activeCleanup = runtime.cleanup
  orca.log('Terminal Session Title plugin activated (v1.0.0 live-sync)')
}

export function deactivate(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
