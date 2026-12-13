import { execFile } from 'node:child_process'
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  statSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type LiveSessionBinding = {
  pid: number
  agent: string
  sessionId: string
  terminalHandle: string | null
  paneKey: string | null
  tabId: string | null
  worktreeId: string | null
  source: string
  /** Monotonic count of foreground stream starts seen in this PID's log (increments on /resume, even to the same session). */
  streamCount?: number
}

type PidEnvInfo = {
  terminalHandle: string | null
  paneKey: string | null
  tabId: string | null
  worktreeId: string | null
  cliConversationId: string | null
}

const AGENT_BIN_MAP: Record<string, string> = {
  agy: 'antigravity',
  antigravity: 'antigravity',
  codex: 'codex',
  claude: 'claude',
  openclaude: 'claude',
  trae: 'trae',
  'trae-cli': 'trae'
}

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

/**
 * Extracts an active session ID from an open file path held by an agent process.
 */
export function extractSessionFromOpenFile(
  agent: string,
  filePath: string
): { sessionId: string; priority: number; source: string } | null {
  if (!filePath) return null

  if (agent === 'antigravity') {
    const presenceMatch = /\/presence\/([0-9a-f-]{36})\.lock$/i.exec(filePath)
    if (presenceMatch) {
      return { sessionId: presenceMatch[1], priority: 3, source: 'lsof:agy-presence' }
    }
    const convMatch = /\/conversations\/([0-9a-f-]{36})\.db$/i.exec(filePath)
    if (convMatch) {
      return { sessionId: convMatch[1], priority: 2, source: 'lsof:agy-conv-db' }
    }
    return null
  }

  if (agent === 'codex') {
    const lockMatch = /\/thread-writer-locks\/([0-9a-f-]{36})\.lock$/i.exec(filePath)
    if (lockMatch) {
      return { sessionId: lockMatch[1], priority: 3, source: 'lsof:codex-lock' }
    }
    if (filePath.includes('/.codex/sessions/') || filePath.includes('/codex-accounts/')) {
      const rolloutMatch = /rollout-[^/]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(
        filePath
      )
      if (rolloutMatch) {
        return { sessionId: rolloutMatch[1], priority: 2, source: 'lsof:codex-rollout' }
      }
    }
    return null
  }

  if (agent === 'trae') {
    if (filePath.includes('/.trae/cli/sessions/')) {
      const rolloutMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(filePath)
      if (rolloutMatch) {
        return { sessionId: rolloutMatch[1], priority: 2, source: 'lsof:trae-rollout' }
      }
    }
    return null
  }

  if (agent === 'claude') {
    if (
      filePath.includes('/.claude/projects/') &&
      !filePath.includes('/subagents/') &&
      filePath.endsWith('.jsonl')
    ) {
      const m = UUID_RE.exec(basename(filePath))
      if (m) {
        return { sessionId: m[1], priority: 3, source: 'lsof:claude-transcript' }
      }
    }
    return null
  }

  return null
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed.replace(/^['"]+|['"]+$/g, '')
}

function extractEnvVarFromPsLine(line: string, name: string, allowSpaces = false): string | null {
  const quoted = new RegExp(`(?:^|[\\s.])${name}=(?:'([^']*)'|"([^"]*)")`).exec(line)
  if (quoted) {
    const val = (quoted[1] ?? quoted[2] ?? '').trim()
    return val || null
  }
  if (allowSpaces) {
    // Capture up to the next ` KEY=` env assignment or end-of-line so paths containing spaces
    // (e.g. `/Users/demo/Work Spaces/My Repo`) are preserved intact.
    const spaced = new RegExp(`(?:^|\\s)${name}=(.+?)(?=\\s+[A-Za-z_][A-Za-z0-9_]*=|\\s*$)`).exec(line)
    if (spaced) {
      const val = stripWrappingQuotes(spaced[1])
      return val || null
    }
  }
  const simple = new RegExp(`(?:^|[\\s.])${name}=([^\\s]+)`).exec(line)
  if (!simple) return null
  const val = stripWrappingQuotes(simple[1])
  return val || null
}

/**
 * Parses `ps eww -o pid=,command=` output and extracts ONLY non-sensitive Orca terminal identity env vars
 * (plus optional `--conversation <UUID>` CLI flag for Antigravity).
 */
export function parseOrcaEnvFromPsOutput(stdout: string): Map<number, PidEnvInfo> {
  const result = new Map<number, PidEnvInfo>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const pidMatch = /^(\d+)\s+/.exec(line)
    if (!pidMatch) continue
    const pid = Number.parseInt(pidMatch[1], 10)
    if (!Number.isFinite(pid)) continue

    const rawHandle = extractEnvVarFromPsLine(line, 'ORCA_TERMINAL_HANDLE')
    const terminalHandle = rawHandle && rawHandle.startsWith('term_') ? rawHandle : null
    const paneKey =
      extractEnvVarFromPsLine(line, 'ORCA_PANE_KEY') ??
      extractEnvVarFromPsLine(line, 'ORCA_AGENT_PANE')
    const tabId = extractEnvVarFromPsLine(line, 'ORCA_TAB_ID')
    const worktreeId = extractEnvVarFromPsLine(line, 'ORCA_WORKTREE_ID', true)
    const convMatch =
      /(?:^|\s)--conversation(?:=|\s+)['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?/i.exec(
        line
      )
    const cliConversationId = convMatch?.[1] ?? null

    if (terminalHandle || paneKey || tabId) {
      result.set(pid, { terminalHandle, paneKey, tabId, worktreeId, cliConversationId })
    }
  }
  return result
}

export type LsofOpenFile = {
  path: string
  access: string
}

/**
 * Parses `lsof -n -P -a -p <pids> -F pfan` output into per-PID open file entries with access mode.
 */
export function parseLsofFilesByPid(stdout: string): Map<number, LsofOpenFile[]> {
  const byPid = new Map<number, LsofOpenFile[]>()
  let currentPid: number | null = null
  let currentAccess = ''
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue
    const tag = line[0]
    const value = line.slice(1)
    if (tag === 'p') {
      const parsed = Number.parseInt(value, 10)
      currentPid = Number.isFinite(parsed) ? parsed : null
      currentAccess = ''
      if (currentPid !== null && !byPid.has(currentPid)) {
        byPid.set(currentPid, [])
      }
    } else if (tag === 'f') {
      currentAccess = ''
    } else if (tag === 'a') {
      currentAccess = value
    } else if (tag === 'n' && currentPid !== null) {
      byPid.get(currentPid)?.push({ path: value, access: currentAccess })
    }
  }
  return byPid
}

// Match ONLY the foreground TUI stream switch (`conversation_manager.go] Streaming conversation <UUID>`).
// Do NOT match `server.go] Starting conversation update stream for <UUID>`, which is also emitted
// for background subagents and swarm workers and would otherwise overwrite the parent tab title.
const AGY_STREAMING_RE =
  /Streaming conversation\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
const AGY_STOPPING_RE = /Stopping conversation stream/i
const AGY_PRINT_MODE_RE = /Print mode: starting/i
const AGY_HEADER_PID_RE = /Starting language server process with pid\s+(\d+)/g
const AGY_MIDLINE_GLOG_RE = /[^\r\n][IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d{6}\s+\d+\s+[A-Za-z0-9_.-]+:\d+\]/

/**
 * Inspects an AGY `cli-YYYYMMDD_HHMMSS.log` file's header (and optional tail) to determine
 * whether two `agy` processes started in the same second and collided on the same log file.
 * Returns `shared: true` when multiple PIDs wrote into the log or when `expectedPid` does not
 * match the PID recorded in the log header.
 */
export function inspectAgyCliLogOwnership(
  headText: string,
  tailText?: string | null,
  expectedPid?: number
): { headerPids: number[]; shared: boolean } {
  const pids = new Set<number>()
  AGY_HEADER_PID_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = AGY_HEADER_PID_RE.exec(headText)) !== null) {
    const parsed = Number.parseInt(m[1], 10)
    if (Number.isFinite(parsed)) pids.add(parsed)
  }

  const headerPids = Array.from(pids)
  if (headerPids.length > 1) {
    return { headerPids, shared: true }
  }
  if (expectedPid !== undefined && headerPids.length === 1 && headerPids[0] !== expectedPid) {
    return { headerPids, shared: true }
  }
  if (AGY_MIDLINE_GLOG_RE.test(headText) || (tailText ? AGY_MIDLINE_GLOG_RE.test(tailText) : false)) {
    return { headerPids, shared: true }
  }
  return { headerPids, shared: false }
}

export type AgyLogHistory = {
  allSessionIds: string[]
  latestSessionId: string | null
  stopped: boolean
  isPrintMode: boolean
  streamCount: number
}

/**
 * Extracts all streamed conversation UUIDs (in chronological order, deduplicated) and
 * the currently active conversation ID from an AGY CLI log tail.
 */
export function parseAgyConversationHistoryFromLog(logTail: string): AgyLogHistory {
  const lines = logTail.split(/\r?\n/)
  const seen = new Set<string>()
  const ordered: string[] = []
  let latestSessionId: string | null = null
  let stopped = false
  let isPrintMode = false
  let streamCount = 0

  for (const line of lines) {
    if (!line) continue
    if (AGY_PRINT_MODE_RE.test(line)) {
      isPrintMode = true
    }
    const streamMatch = AGY_STREAMING_RE.exec(line)
    if (streamMatch) {
      const id = streamMatch[1]
      streamCount += 1
      if (!seen.has(id)) {
        seen.add(id)
        ordered.push(id)
      }
      latestSessionId = id
      stopped = false
      continue
    }
    if (AGY_STOPPING_RE.test(line)) {
      latestSessionId = null
      stopped = true
    }
  }

  return {
    allSessionIds: ordered,
    latestSessionId,
    stopped,
    isPrintMode,
    streamCount
  }
}

/**
 * Extracts the latest actively streamed conversation ID from an AGY CLI log tail.
 * Returns `stopped: true` when the stream was explicitly stopped (e.g. `/new`) after the last stream start.
 */
export function parseAgyActiveConversationFromLog(
  logTail: string
): { sessionId: string | null; stopped: boolean; streamCount: number } {
  const history = parseAgyConversationHistoryFromLog(logTail)
  return { sessionId: history.latestSessionId, stopped: history.stopped, streamCount: history.streamCount }
}

export type AgyCliLogSnapshot = {
  logPath: string
  mtimeMs: number
  allSessionIds: string[]
  latestSessionId: string | null
  stopped: boolean
}

/**
 * Scans recent interactive AGY CLI log files (used on Windows where lsof is unavailable)
 * to track live /resume conversation switches per AGY process.
 */
export function scanRecentAgyCliLogs(
  antigravityAppDataDir?: string,
  maxAgeMs = 12 * 60 * 60 * 1000,
  maxFiles = 20
): AgyCliLogSnapshot[] {
  const baseDir =
    antigravityAppDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR ?? join(homedir(), '.gemini', 'antigravity-cli')
  const logDir = join(baseDir, 'log')
  if (!existsSync(logDir)) return []

  const now = Date.now()
  let candidates: Array<{ logPath: string; mtimeMs: number }> = []
  try {
    candidates = readdirSync(logDir)
      .filter((name) => /^cli-[^/\\]+\.log$/i.test(name))
      .map((name) => {
        const logPath = join(logDir, name)
        return { logPath, mtimeMs: safeMtimeMs(logPath) }
      })
      .filter((entry) => entry.mtimeMs > 0 && now - entry.mtimeMs <= maxAgeMs)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, maxFiles)
  } catch {
    return []
  }

  const snapshots: AgyCliLogSnapshot[] = []
  for (const entry of candidates) {
    const head = readHeadUtf8(entry.logPath, 8 * 1024) ?? ''
    const tail = readTailUtf8(entry.logPath, 512 * 1024)
    if (!tail) continue
    // Two agy processes launched within the same second collide on `cli-YYYYMMDD_HHMMSS.log`;
    // skip shared logs so neither terminal steals the other's session title.
    if (inspectAgyCliLogOwnership(head, tail).shared) continue
    const parsed = parseAgyConversationHistoryFromLog(tail)
    if (parsed.isPrintMode) continue
    snapshots.push({
      logPath: entry.logPath,
      mtimeMs: entry.mtimeMs,
      allSessionIds: parsed.allSessionIds,
      latestSessionId: parsed.latestSessionId,
      stopped: parsed.stopped
    })
  }
  return snapshots
}

/**
 * Resolves the live session ID for an Antigravity terminal on platforms without lsof (Windows):
 * matches the terminal's last host-reported sessionId against recent AGY CLI log histories
 * and returns that log's latest actively streamed conversation ID.
 */
export function resolveAgySessionFromLogs(
  hostSessionId: string | null | undefined,
  logSnapshots: readonly AgyCliLogSnapshot[],
  claimedLogPaths?: Set<string>
): string | null {
  if (!hostSessionId || logSnapshots.length === 0) return null
  const target = hostSessionId.toLowerCase()

  // Prefer the most recently modified interactive log whose stream history includes hostSessionId
  for (const snap of logSnapshots) {
    if (claimedLogPaths?.has(snap.logPath)) continue
    if (snap.allSessionIds.some((id) => id.toLowerCase() === target)) {
      claimedLogPaths?.add(snap.logPath)
      return snap.latestSessionId
    }
  }
  return null
}

/**
 * Resolves the live session ID for a newly opened Antigravity terminal whose host sessionId
 * is still null (e.g. immediately after running `/resume` before sending any prompt).
 * Inspects ONLY the newest unclaimed interactive log so an empty fresh tab never falls back
 * to an older closed CLI log or hijacks another terminal's session.
 */
export function resolveUnclaimedAgySessionFromLogs(
  logSnapshots: readonly AgyCliLogSnapshot[],
  claimedLogPaths: Set<string>,
  claimedSessionIds: ReadonlySet<string>,
  unclaimedAgyTerminalCount = 1
): string | null {
  if (unclaimedAgyTerminalCount !== 1 || logSnapshots.length === 0) return null
  const newestUnclaimed = logSnapshots.find((snap) => !claimedLogPaths.has(snap.logPath))
  if (!newestUnclaimed) return null
  if (newestUnclaimed.stopped || !newestUnclaimed.latestSessionId) return null
  if (claimedSessionIds.has(newestUnclaimed.latestSessionId.toLowerCase())) return null
  claimedLogPaths.add(newestUnclaimed.logPath)
  return newestUnclaimed.latestSessionId
}

function readHeadUtf8(filePath: string, maxBytes = 8 * 1024): string | null {
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return ''
    const length = Math.min(size, maxBytes)
    const buf = Buffer.allocUnsafe(length)
    const bytesRead = readSync(fd, buf, 0, length, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors
      }
    }
  }
}

function readTailUtf8(filePath: string, maxBytes = 256 * 1024): string | null {
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return ''
    const length = Math.min(size, maxBytes)
    const start = Math.max(0, size - length)
    const buf = Buffer.allocUnsafe(length)
    const bytesRead = readSync(fd, buf, 0, length, start)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors
      }
    }
  }
}

function safeMtimeMs(filePath: string): number {
  try {
    return statSync(filePath).mtimeMs
  } catch {
    return 0
  }
}

export type ProcEntry = {
  pid: number
  ppid: number
  tty: string
  comm: string
}

/**
 * Parses `ps -eo pid=,ppid=,tty=,comm=` into a process table.
 */
export function parseProcessTable(stdout: string): Map<number, ProcEntry> {
  const table = new Map<number, ProcEntry>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(trimmed)
    if (!match) continue
    const pid = Number.parseInt(match[1], 10)
    const ppid = Number.parseInt(match[2], 10)
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue
    table.set(pid, {
      pid,
      ppid,
      tty: match[3],
      comm: match[4].trim()
    })
  }
  return table
}

/**
 * Returns true only when the process is attached to an interactive TTY and
 * descends from an Orca PTY host process (filtering out detached daemons like
 * tmux/pm2/background daemons that inherited ORCA_TERMINAL_HANDLE from the shell that started them).
 */
export function isOrcaManagedTerminalProcess(pid: number, table: ReadonlyMap<number, ProcEntry>): boolean {
  const self = table.get(pid)
  if (!self) return false
  if (!self.tty || self.tty === '??' || self.tty === '?' || self.tty === '-') return false

  let cur = self.ppid
  const visited = new Set<number>([pid])
  while (cur > 1 && !visited.has(cur)) {
    visited.add(cur)
    const parent = table.get(cur)
    if (!parent) break
    const parentName = basename(parent.comm).toLowerCase()
    if (parentName.includes('orca')) {
      return true
    }
    cur = parent.ppid
  }
  return false
}

/**
 * Parses Linux `/proc/<pid>/environ` and `/proc/<pid>/cmdline` buffers (NUL-delimited) into
 * Orca terminal identity env vars without invoking `ps eww`.
 */
export function parseLinuxProcEnv(
  environRaw: string,
  cmdlineRaw = ''
): PidEnvInfo | null {
  const vars = new Map<string, string>()
  for (const item of environRaw.split('\0')) {
    const eq = item.indexOf('=')
    if (eq <= 0) continue
    const key = item.slice(0, eq)
    if (key.startsWith('ORCA_')) {
      vars.set(key, item.slice(eq + 1))
    }
  }

  const rawHandle = vars.get('ORCA_TERMINAL_HANDLE')?.trim() ?? ''
  const terminalHandle = rawHandle.startsWith('term_') ? rawHandle : null
  const paneKey = (vars.get('ORCA_PANE_KEY') ?? vars.get('ORCA_AGENT_PANE'))?.trim() || null
  const tabId = vars.get('ORCA_TAB_ID')?.trim() || null
  const worktreeId = vars.get('ORCA_WORKTREE_ID')?.trim() || null

  let cliConversationId: string | null = null
  const args = cmdlineRaw.split('\0').filter(Boolean)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--conversation' && i + 1 < args.length) {
      const m = UUID_RE.exec(args[i + 1])
      if (m) cliConversationId = m[1]
    } else if (arg.startsWith('--conversation=')) {
      const m = UUID_RE.exec(arg.slice('--conversation='.length))
      if (m) cliConversationId = m[1]
    }
  }

  if (!terminalHandle && !paneKey && !tabId) return null
  return { terminalHandle, paneKey, tabId, worktreeId, cliConversationId }
}

/**
 * Extracts `r` / `w` / `u` access mode from Linux `/proc/<pid>/fdinfo/<fd>` octal `flags:` line.
 */
export function parseLinuxFdInfoAccess(fdInfoText: string): string {
  const m = /^flags:\s*0*([0-7]+)/m.exec(fdInfoText)
  if (!m) return ''
  const flags = Number.parseInt(m[1], 8)
  if (!Number.isFinite(flags)) return ''
  const acc = flags & 3
  if (acc === 1) return 'w'
  if (acc === 2) return 'u'
  return 'r'
}

function readLinuxProcEnv(pid: number): PidEnvInfo | null | undefined {
  try {
    const environRaw = readFileSync(`/proc/${pid}/environ`, 'utf8')
    let cmdlineRaw = ''
    try {
      cmdlineRaw = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    } catch {
      // Optional cmdline
    }
    return parseLinuxProcEnv(environRaw, cmdlineRaw)
  } catch {
    return undefined
  }
}

function readLinuxProcOpenFiles(pids: readonly number[]): Map<number, LsofOpenFile[]> | null {
  if (!existsSync('/proc')) return null
  const byPid = new Map<number, LsofOpenFile[]>()
  for (const pid of pids) {
    const fdDir = `/proc/${pid}/fd`
    let fds: string[]
    try {
      fds = readdirSync(fdDir)
    } catch {
      continue
    }
    const entries: LsofOpenFile[] = []
    for (const fd of fds) {
      let target: string
      try {
        target = readlinkSync(`${fdDir}/${fd}`)
      } catch {
        continue
      }
      if (!target.startsWith('/')) continue
      // Keep only paths that could possibly match session locks, DBs, logs, or transcripts
      if (
        !target.includes('/antigravity-cli/') &&
        !target.includes('/.codex/') &&
        !target.includes('/codex-accounts/') &&
        !target.includes('/.claude/projects/') &&
        !target.includes('/.trae/cli/')
      ) {
        continue
      }
      let access = ''
      try {
        access = parseLinuxFdInfoAccess(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'))
      } catch {
        try {
          const mode = lstatSync(`${fdDir}/${fd}`).mode & 0o600
          access = mode === 0o600 ? 'u' : mode === 0o200 ? 'w' : 'r'
        } catch {
          access = ''
        }
      }
      entries.push({ path: target, access })
    }
    if (entries.length > 0) {
      byPid.set(pid, entries)
    }
  }
  return byPid
}

export type LiveSessionDiscoverer = {
  discover(): Promise<LiveSessionBinding[]>
}

export function createLiveSessionDiscoverer(): LiveSessionDiscoverer {
  // Process env vars never change after spawn, so cache pid -> Orca terminal metadata.
  const pidEnvCache = new Map<number, PidEnvInfo | null>()

  return {
    async discover(): Promise<LiveSessionBinding[]> {
      if (process.platform !== 'darwin' && process.platform !== 'linux') {
        return []
      }

      // 1. Snapshot process table (single fast `ps` call) and keep only Orca-hosted interactive agent CLIs
      let psListOut = ''
      try {
        const res = await execFileAsync('ps', ['-eo', 'pid=,ppid=,tty=,comm='], {
          timeout: 3000,
          maxBuffer: 2 * 1024 * 1024
        })
        psListOut = res.stdout
      } catch {
        return []
      }

      const procTable = parseProcessTable(psListOut)
      const agentByPid = new Map<number, string>()
      for (const proc of procTable.values()) {
        const binName = basename(proc.comm).toLowerCase()
        const agent = AGENT_BIN_MAP[binName]
        if (!agent) continue
        if (!isOrcaManagedTerminalProcess(proc.pid, procTable)) continue
        agentByPid.set(proc.pid, agent)
      }

      // Evict dead PIDs from env cache
      for (const cachedPid of pidEnvCache.keys()) {
        if (!agentByPid.has(cachedPid)) {
          pidEnvCache.delete(cachedPid)
        }
      }

      if (agentByPid.size === 0) return []

      // 2. Resolve Orca terminal env vars ONLY for newly seen PIDs
      const uncachedPids = Array.from(agentByPid.keys()).filter((pid) => !pidEnvCache.has(pid))
      if (uncachedPids.length > 0) {
        const remainingForPs: number[] = []
        if (process.platform === 'linux') {
          for (const pid of uncachedPids) {
            const fromProc = readLinuxProcEnv(pid)
            if (fromProc !== undefined) {
              pidEnvCache.set(pid, fromProc)
            } else {
              remainingForPs.push(pid)
            }
          }
        } else {
          remainingForPs.push(...uncachedPids)
        }
        if (remainingForPs.length > 0) {
          try {
            const { stdout } = await execFileAsync(
              'ps',
              ['eww', '-p', remainingForPs.join(','), '-o', 'pid=,command='],
              { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }
            )
            const parsed = parseOrcaEnvFromPsOutput(stdout)
            for (const pid of remainingForPs) {
              pidEnvCache.set(pid, parsed.get(pid) ?? null)
            }
          } catch {
            // Do not cache transient ps failure
          }
        }
      }

      // 3. Keep only PIDs actually running inside an Orca terminal
      const orcaPids: number[] = []
      for (const pid of agentByPid.keys()) {
        if (pidEnvCache.get(pid)) {
          orcaPids.push(pid)
        }
      }
      if (orcaPids.length === 0) return []

      // 4. Inspect open session & log files for ONLY those Orca-hosted agent PIDs.
      // On Linux, read /proc/<pid>/fd directly (zero external binaries, works without `lsof`).
      let filesByPid: Map<number, LsofOpenFile[]> | null =
        process.platform === 'linux' ? readLinuxProcOpenFiles(orcaPids) : null

      if (!filesByPid) {
        let lsofOut = ''
        try {
          const res = await execFileAsync(
            'lsof',
            ['-n', '-P', '-a', '-p', orcaPids.join(','), '-F', 'pfan'],
            { timeout: 4000, maxBuffer: 4 * 1024 * 1024 }
          )
          lsofOut = res.stdout
        } catch (err) {
          // lsof exits 1 if one PID exited mid-scan, while still outputting valid stdout for remaining PIDs
          const maybeStdout = (err as { stdout?: unknown })?.stdout
          if (typeof maybeStdout === 'string' && maybeStdout.length > 0) {
            lsofOut = maybeStdout
          } else {
            return []
          }
        }
        filesByPid = parseLsofFilesByPid(lsofOut)
      }
      const bestByTarget = new Map<string, { binding: LiveSessionBinding; mtime: number }>()

      // Pre-scan AGY write-mode cli-*.log writers and exclusive presence/*.lock owners across all live PIDs.
      // Because `agy` names log files to 1-second precision (`cli-YYYYMMDD_HHMMSS.log`), two tabs restored
      // in the same second share one log file; relying on a shared log causes both tabs to get the same title.
      const agyLogWriters = new Map<string, Set<number>>()
      const agyPresenceOwner = new Map<string, Set<number>>()
      for (const pid of orcaPids) {
        if (agentByPid.get(pid) !== 'antigravity') continue
        const files = filesByPid.get(pid)
        if (!files) continue
        for (const f of files) {
          if ((f.access === 'w' || f.access === 'u') && /\/log\/cli-[^/]+\.log$/.test(f.path)) {
            let writers = agyLogWriters.get(f.path)
            if (!writers) {
              writers = new Set<number>()
              agyLogWriters.set(f.path, writers)
            }
            writers.add(pid)
          }
          const presence = /\/presence\/([0-9a-f-]{36})\.lock$/i.exec(f.path)
          if (presence) {
            const sid = presence[1].toLowerCase()
            let owners = agyPresenceOwner.get(sid)
            if (!owners) {
              owners = new Set<number>()
              agyPresenceOwner.set(sid, owners)
            }
            owners.add(pid)
          }
        }
      }

      for (const pid of orcaPids) {
        const env = pidEnvCache.get(pid)
        const agent = agentByPid.get(pid)
        const files = filesByPid.get(pid)
        if (!env || !agent || !files || files.length === 0) continue

        let best: { sessionId: string; priority: number; mtime: number; source: string; streamCount?: number } | null =
          null
        let sharedLogStreamCount: number | undefined

        // For Antigravity, an exclusive write-mode cli-*.log records every /resume switch immediately
        // ("Streaming conversation <UUID>"), even before presence/<UUID>.lock is updated on the next turn.
        // Skip the log whenever multiple PIDs share it (same-second launch collision) or another PID owns its session.
        if (agent === 'antigravity') {
          const ownLog = files.find(
            (f) => (f.access === 'w' || f.access === 'u') && /\/log\/cli-[^/]+\.log$/.test(f.path)
          )
          const writerCount = ownLog ? agyLogWriters.get(ownLog.path)?.size ?? 0 : 0
          if (ownLog) {
            const head = readHeadUtf8(ownLog.path, 8 * 1024) ?? ''
            const tail = readTailUtf8(ownLog.path)
            if (tail) {
              const parsedLog = parseAgyActiveConversationFromLog(tail)
              sharedLogStreamCount = parsedLog.streamCount
              if (writerCount <= 1 && !inspectAgyCliLogOwnership(head, tail, pid).shared && parsedLog.sessionId) {
                const owners = agyPresenceOwner.get(parsedLog.sessionId.toLowerCase())
                const ownedByOtherPid = Boolean(owners && owners.size > 0 && !owners.has(pid))
                if (!ownedByOtherPid) {
                  best = {
                    sessionId: parsedLog.sessionId,
                    priority: 4,
                    mtime: safeMtimeMs(ownLog.path),
                    source: 'lsof:agy-cli-log',
                    streamCount: parsedLog.streamCount
                  }
                }
              }
            }
          }
        }

        if (!best) {
          for (const entry of files) {
            const hit = extractSessionFromOpenFile(agent, entry.path)
            if (!hit) continue
            const mtime = safeMtimeMs(entry.path)
            if (
              !best ||
              hit.priority > best.priority ||
              (hit.priority === best.priority && mtime > best.mtime)
            ) {
              best = { ...hit, mtime, streamCount: sharedLogStreamCount }
            }
          }
        }

        // Last-resort fallback for restored Antigravity tabs sharing a log before opening presence/*.lock
        if (!best && agent === 'antigravity' && env.cliConversationId) {
          best = {
            sessionId: env.cliConversationId,
            priority: 1,
            mtime: 0,
            source: 'ps:agy-cli-arg',
            streamCount: sharedLogStreamCount
          }
        }

        if (best) {
          const targetKey = env.terminalHandle ?? env.paneKey ?? `pid:${pid}`
          const candidate: LiveSessionBinding = {
            pid,
            agent,
            sessionId: best.sessionId,
            terminalHandle: env.terminalHandle,
            paneKey: env.paneKey,
            tabId: env.tabId,
            worktreeId: env.worktreeId,
            source: best.source,
            ...(best.streamCount !== undefined ? { streamCount: best.streamCount } : {})
          }
          const prev = bestByTarget.get(targetKey)
          if (!prev || best.mtime > prev.mtime) {
            bestByTarget.set(targetKey, { binding: candidate, mtime: best.mtime })
          }
        }
      }

      return Array.from(bestByTarget.values()).map((entry) => entry.binding)
    }
  }
}
