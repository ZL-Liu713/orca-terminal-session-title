import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type OrcaTerminalRecord = {
  handle: string
  ptyId?: string
  worktreeId?: string
  worktreePath?: string
  tabId: string
  leafId: string
  title?: string | null
  paneTitle?: string | null
  agentIdentity?: string | null
  connected?: boolean
}

export type OrcaVisualNode =
  | {
      type: 'split'
      first?: OrcaVisualNode
      second?: OrcaVisualNode
    }
  | {
      type: 'group'
      tabs?: OrcaVisualTab[]
    }
  | {
      type: 'terminal'
      handle?: string
      tabId?: string
      leafId?: string
      title?: string | null
      paneTitle?: string | null
    }

export type OrcaVisualTab = {
  tabId: string
  title?: string | null
  panes?: OrcaVisualNode
}

export type OrcaVisualLayout = {
  worktreeId?: string
  root?: OrcaVisualNode
}

export type TerminalSnapshot = {
  terminals: OrcaTerminalRecord[]
  visualLayouts: OrcaVisualLayout[]
}

export type TabLayoutInfo = {
  tabTitle: string | null
  paneCount: number
  paneTitle: string | null
}

export type OrcaCliClient = {
  listTerminals(worktreeId?: string | null): Promise<TerminalSnapshot>
  renameTab(handle: string, title: string): Promise<void>
  setPaneTitle(handle: string, title: string): Promise<void>
  invalidateCache(): void
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveOrcaBinary(): string {
  const isWin = process.platform === 'win32'
  const isLinux = process.platform === 'linux'
  const home = homedir()
  const exeName = isWin ? 'orca.exe' : isLinux ? 'orca-ide' : 'orca'
  const candidates = [
    process.env.ORCA_CLI_COMMAND,
    process.env.ORCA_CLI_BIN_DIR ? join(process.env.ORCA_CLI_BIN_DIR, isWin ? 'orca.exe' : 'orca') : undefined,
    process.env.ORCA_CLI_BIN_DIR ? join(process.env.ORCA_CLI_BIN_DIR, exeName) : undefined,
    ...(isWin
      ? [
          process.env.LOCALAPPDATA
            ? join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
            : undefined,
          join(dirname(process.execPath), 'resources', 'bin', 'orca.exe'),
          join(process.cwd(), 'resources', 'bin', 'orca.exe')
        ]
      : isLinux
        ? [
            join(home, '.orca', 'cli', 'bin', 'orca'),
            '/usr/local/bin/orca-ide',
            '/usr/bin/orca-ide',
            '/usr/local/bin/orca'
          ]
        : [
            '/Applications/Orca.app/Contents/Resources/bin/orca',
            join(home, '.orca', 'cli', 'bin', 'orca'),
            '/usr/local/bin/orca',
            '/opt/homebrew/bin/orca'
          ])
  ].filter((v): v is string => Boolean(v))

  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate
  }
  return isWin ? 'orca.exe' : isLinux ? 'orca-ide' : 'orca'
}

function countTerminalLeaves(node: OrcaVisualNode | undefined): { count: number; paneTitleByLeaf: Map<string, string | null> } {
  const paneTitleByLeaf = new Map<string, string | null>()
  let count = 0

  const visit = (current: OrcaVisualNode | undefined): void => {
    if (!current) return
    if (current.type === 'terminal') {
      count += 1
      if (current.leafId) {
        paneTitleByLeaf.set(current.leafId, current.paneTitle ?? current.title ?? null)
      }
      return
    }
    if (current.type === 'split') {
      visit(current.first)
      visit(current.second)
      return
    }
    if (current.type === 'group' && Array.isArray(current.tabs)) {
      for (const tab of current.tabs) {
        visit(tab.panes)
      }
    }
  }

  visit(node)
  return { count, paneTitleByLeaf }
}

export function inspectTabLayout(
  visualLayouts: readonly OrcaVisualLayout[],
  tabId: string,
  leafId: string
): TabLayoutInfo | null {
  const findTab = (node: OrcaVisualNode | undefined): OrcaVisualTab | null => {
    if (!node) return null
    if (node.type === 'group' && Array.isArray(node.tabs)) {
      for (const tab of node.tabs) {
        if (tab.tabId === tabId) return tab
      }
      return null
    }
    if (node.type === 'split') {
      return findTab(node.first) ?? findTab(node.second)
    }
    return null
  }

  for (const layout of visualLayouts) {
    const tab = findTab(layout.root)
    if (!tab) continue
    const { count, paneTitleByLeaf } = countTerminalLeaves(tab.panes)
    return {
      tabTitle: tab.title ?? null,
      paneCount: Math.max(1, count),
      paneTitle: paneTitleByLeaf.get(leafId) ?? null
    }
  }
  return null
}

export function findTerminalRecord(
  terminals: readonly OrcaTerminalRecord[],
  ref: { paneKey?: string | null; terminalId?: string | null }
): OrcaTerminalRecord | null {
  if (ref.paneKey) {
    const byPaneKey = terminals.find((t) => `${t.tabId}:${t.leafId}` === ref.paneKey)
    if (byPaneKey) return byPaneKey
  }
  if (ref.terminalId) {
    const byId = terminals.find(
      (t) => t.handle === ref.terminalId || t.ptyId === ref.terminalId || t.leafId === ref.terminalId
    )
    if (byId) return byId
  }
  return null
}

export type OrcaCliClientOptions = {
  environment?: string | null
}

export function createOrcaCliClient(
  binary = resolveOrcaBinary(),
  options: OrcaCliClientOptions = {}
): OrcaCliClient {
  const cache = new Map<string, { expiresAt: number; snapshot: TerminalSnapshot }>()
  const envPrefix = options.environment ? ['--environment', options.environment] : []

  async function runJson<T>(args: string[]): Promise<T> {
    const childEnv = { ...process.env }
    delete childEnv.ELECTRON_RUN_AS_NODE
    const fullArgs = [...envPrefix, ...args]
    const { stdout } = await execFileAsync(binary, fullArgs, {
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
      env: childEnv
    })
    const parsed = JSON.parse(stdout) as { ok?: boolean; result?: T; error?: { message?: string } }
    if (!parsed.ok || !parsed.result) {
      throw new Error(parsed.error?.message ?? `orca ${fullArgs.join(' ')} returned ok=false`)
    }
    return parsed.result
  }

  return {
    async listTerminals(worktreeId?: string | null): Promise<TerminalSnapshot> {
      const key = worktreeId ? `wt:${worktreeId}` : 'all'
      const now = Date.now()
      const cached = cache.get(key)
      if (cached && cached.expiresAt > now) {
        return cached.snapshot
      }

      const args = ['terminal', 'list', '--include-visual-layouts', '--json']
      if (worktreeId && worktreeId.includes('::')) {
        args.splice(2, 0, '--worktree', `id:${worktreeId}`)
      }

      const result = await runJson<{
        terminals?: OrcaTerminalRecord[]
        visualLayouts?: OrcaVisualLayout[]
      }>(args)

      const snapshot: TerminalSnapshot = {
        terminals: Array.isArray(result.terminals) ? result.terminals : [],
        visualLayouts: Array.isArray(result.visualLayouts) ? result.visualLayouts : []
      }
      cache.set(key, { expiresAt: now + 800, snapshot })
      return snapshot
    },

    async renameTab(handle: string, title: string): Promise<void> {
      await runJson(['terminal', 'rename', '--terminal', handle, '--title', title, '--json'])
      cache.clear()
    },

    async setPaneTitle(handle: string, title: string): Promise<void> {
      await runJson(['terminal', 'set-pane-title', '--terminal', handle, '--title', title, '--json'])
      cache.clear()
    },

    invalidateCache(): void {
      cache.clear()
    }
  }
}
