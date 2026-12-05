import { execFile } from 'node:child_process'
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { basename } from 'node:path'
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
}

type PidEnvInfo = {
  terminalHandle: string | null
  paneKey: string | null
  tabId: string | null
  worktreeId: string | null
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
    if (filePath.includes('/.claude/projects/') && filePath.endsWith('.jsonl')) {
      const m = UUID_RE.exec(basename(filePath))
      if (m) {
        return { sessionId: m[1], priority: 3, source: 'lsof:claude-transcript' }
      }
    }
    return null
  }

  return null
}

/**
 * Parses `ps eww -o pid=,command=` output and extracts ONLY non-sensitive Orca terminal identity env vars.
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

    const handleMatch = /\bORCA_TERMINAL_HANDLE=(term_[^\s]+)/.exec(line)
    const paneMatch = /\bORCA_PANE_KEY=([^\s]+)/.exec(line)
    const agentPaneMatch = /\bORCA_AGENT_PANE=([^\s]+)/.exec(line)
    const tabMatch = /\bORCA_TAB_ID=([^\s]+)/.exec(line)
    const wtMatch = /\bORCA_WORKTREE_ID=([^\s]+)/.exec(line)

    const terminalHandle = handleMatch?.[1] ?? null
    const paneKey = paneMatch?.[1] ?? agentPaneMatch?.[1] ?? null
    const tabId = tabMatch?.[1] ?? null
    const worktreeId = wtMatch?.[1] ?? null

    if (terminalHandle || paneKey || tabId) {
      result.set(pid, { terminalHandle, paneKey, tabId, worktreeId })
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

const AGY_STREAMING_RE = /Streaming conversation ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
const AGY_STOPPING_RE = /Stopping conversation stream/i

/**
 * Extracts the latest actively streamed conversation ID from an AGY CLI log tail.
 * Returns `stopped: true` when the stream was explicitly stopped (e.g. `/new`) after the last stream start.
 */
export function parseAgyActiveConversationFromLog(
  logTail: string
): { sessionId: string | null; stopped: boolean } {
  const lines = logTail.split(/\r?\n/)
  let sawStop = false
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line) continue
    const streamMatch = AGY_STREAMING_RE.exec(line)
    if (streamMatch) {
      if (sawStop) {
        return { sessionId: null, stopped: true }
      }
      return { sessionId: streamMatch[1], stopped: false }
    }
    if (AGY_STOPPING_RE.test(line)) {
      sawStop = true
    }
  }
  return { sessionId: null, stopped: sawStop }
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
        try {
          const { stdout } = await execFileAsync(
            'ps',
            ['eww', '-p', uncachedPids.join(','), '-o', 'pid=,command='],
            { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }
          )
          const parsed = parseOrcaEnvFromPsOutput(stdout)
          for (const pid of uncachedPids) {
            pidEnvCache.set(pid, parsed.get(pid) ?? null)
          }
        } catch {
          // Do not cache transient ps failure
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

      // 4. Inspect open session & log files for ONLY those Orca-hosted agent PIDs (~20-60ms)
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

      const filesByPid = parseLsofFilesByPid(lsofOut)
      const bestByTarget = new Map<string, { binding: LiveSessionBinding; mtime: number }>()

      for (const pid of orcaPids) {
        const env = pidEnvCache.get(pid)
        const agent = agentByPid.get(pid)
        const files = filesByPid.get(pid)
        if (!env || !agent || !files || files.length === 0) continue

        let best: { sessionId: string; priority: number; mtime: number; source: string } | null = null

        // For Antigravity, the PID's own write-mode cli-*.log records every /resume switch immediately
        // ("Streaming conversation <UUID>"), even before presence/<UUID>.lock is updated on the next turn.
        if (agent === 'antigravity') {
          const ownLog = files.find(
            (f) => (f.access === 'w' || f.access === 'u') && /\/log\/cli-[^/]+\.log$/.test(f.path)
          )
          if (ownLog) {
            const tail = readTailUtf8(ownLog.path)
            if (tail) {
              const parsedLog = parseAgyActiveConversationFromLog(tail)
              if (parsedLog.sessionId) {
                best = {
                  sessionId: parsedLog.sessionId,
                  priority: 4,
                  mtime: safeMtimeMs(ownLog.path),
                  source: 'lsof:agy-cli-log'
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
              best = { ...hit, mtime }
            }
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
            source: best.source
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
