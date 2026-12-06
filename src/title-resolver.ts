import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type ResolvedSessionTitle = {
  title: string
  /** True when sourced from an explicit/AI-generated session name rather than a raw first prompt preview. */
  authoritative: boolean
  source: string
}

export type LocalLookupOptions = {
  homeDir?: string
  orcaUserDataDir?: string
  antigravityAppDataDir?: string
  codexHomeDir?: string
  sqliteQuery?: (dbPath: string, sql: string) => Promise<string | null>
}

const ANSI_PATTERN = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\))/g
const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]{6,128}$/

const PLACEHOLDER_TITLES = new Set([
  'new chat',
  'new conversation',
  'new session',
  'untitled',
  'untitled chat',
  'session',
  'chat',
  'conversation'
])

const DEFAULT_SHELL_OR_AGENT_TITLES = new Set([
  'terminal',
  'zsh',
  '-zsh',
  'bash',
  '-bash',
  'sh',
  '-sh',
  'fish',
  '-fish',
  'pwsh',
  'powershell',
  'cmd',
  'cmd.exe',
  'tmux',
  'login',
  'agy',
  'antigravity',
  'codex',
  'claude',
  'claude code',
  'openclaude',
  'trae',
  'trae-cli',
  'opencode',
  'opencode2',
  'cursor',
  'cursor-agent',
  'gemini',
  'qwen',
  'qwen-code',
  'kimi',
  'kimi-code',
  'copilot',
  'aider',
  'droid',
  'grok',
  'devin',
  'pi',
  'kiro',
  'hermes',
  'omp',
  'muse',
  'zcode',
  'qoder',
  'qoder-cn',
  'codebuddy',
  'mimo-code',
  'prime-agent',
  'dsh',
  'jcode',
  'amp'
])

export function sanitizeTitle(raw: string | null | undefined, maxLength = 32): string | null {
  if (!raw || typeof raw !== 'string') return null
  const cleaned = raw
    .replace(ANSI_PATTERN, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) return null
  if (PLACEHOLDER_TITLES.has(cleaned.toLowerCase())) return null

  const limit = Number.isFinite(maxLength) ? Math.max(8, Math.min(120, Math.floor(maxLength))) : 32
  const chars = Array.from(cleaned)
  if (chars.length <= limit) return cleaned
  return `${chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd()}…`
}

export function isDefaultTerminalTitle(title: string | null | undefined): boolean {
  if (!title || !title.trim()) return true
  const normalized = title.trim().toLowerCase()
  if (/^terminal(\s+\d+)?$/.test(normalized)) return true
  if (DEFAULT_SHELL_OR_AGENT_TITLES.has(normalized)) return true
  const base = normalized.split(/[\\/]/).pop() ?? normalized
  const baseNoExt = base.endsWith('.exe') ? base.slice(0, -4) : base
  if (DEFAULT_SHELL_OR_AGENT_TITLES.has(base) || DEFAULT_SHELL_OR_AGENT_TITLES.has(baseNoExt)) return true
  return false
}

export type ShouldUpdateTitleOptions = {
  /** Known agent session titles (e.g. earlier session titles or prompt previews before /rename or /resume). */
  knownSessionTitles?: ReadonlySet<string>
}

/**
 * Extracts the active thread title from Codex's live OSC terminal title format ("<thread title> | <folder>").
 */
export function extractCodexTerminalOscTitle(
  rawTerminalTitle: string | null | undefined,
  maxLength = 32
): string | null {
  if (!rawTerminalTitle || typeof rawTerminalTitle !== 'string') return null
  const trimmed = rawTerminalTitle.trim()
  if (!trimmed || isDefaultTerminalTitle(trimmed)) return null
  const sepIdx = trimmed.lastIndexOf(' | ')
  if (sepIdx <= 0) return null
  const candidate = trimmed.slice(0, sepIdx).trim()
  if (!candidate || isDefaultTerminalTitle(candidate)) return null
  return sanitizeTitle(candidate, maxLength)
}

export function shouldUpdateTitle(
  currentTitle: string | null | undefined,
  lastAutoTitle: string | null | undefined,
  nextTitle: string | null | undefined,
  respectManualTitle: boolean,
  options?: ShouldUpdateTitleOptions
): boolean {
  if (!nextTitle) return false
  const current = currentTitle?.trim() ?? ''
  if (current === nextTitle) return false
  if (!respectManualTitle) return true
  if (isDefaultTerminalTitle(current)) return true
  if (lastAutoTitle && current === lastAutoTitle.trim()) return true
  if (options?.knownSessionTitles && options.knownSessionTitles.has(current)) return true
  return false
}

/**
 * Parses a protobuf text format string field like `title:"Orca Agy 终端名称自定义"`,
 * including escaped quotes, backslashes, and octal UTF-8 sequences (`\345\244\232`).
 */
export function parsePbtxtTitle(content: string): string | null {
  const match = /(?:^|\s)title\s*:\s*"((?:[^"\\]|\\.)*)"/m.exec(content)
  if (!match) return null
  const raw = match[1]
  const bytes: number[] = []
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\' || i + 1 >= raw.length) {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b)
      continue
    }
    const next = raw[i + 1]
    if (/[0-7]/.test(next)) {
      const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] ?? next
      bytes.push(Number.parseInt(oct, 8) & 0xff)
      i += oct.length
      continue
    }
    i += 1
    if (next === 'n') bytes.push(0x0a)
    else if (next === 'r') bytes.push(0x0d)
    else if (next === 't') bytes.push(0x09)
    else if (next === '"' || next === '\'' || next === '\\') bytes.push(next.charCodeAt(0))
    else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 1, i + 5))) {
      const code = Number.parseInt(raw.slice(i + 1, i + 5), 16)
      for (const b of Buffer.from(String.fromCharCode(code), 'utf8')) bytes.push(b)
      i += 4
    } else {
      for (const b of Buffer.from(next, 'utf8')) bytes.push(b)
    }
  }
  const decoded = Buffer.from(bytes).toString('utf8').trim()
  return decoded || null
}

async function defaultSqliteQuery(dbPath: string, sql: string): Promise<string | null> {
  if (!existsSync(dbPath)) return null
  try {
    const { stdout } = await execFileAsync(
      'sqlite3',
      ['-readonly', '-noheader', dbPath, sql],
      { timeout: 2500, maxBuffer: 256 * 1024 }
    )
    const firstLine = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    return firstLine ?? null
  } catch {
    return null
  }
}

function readJsonlSessionTitle(filePath: string, sessionId: string): string | null {
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, 'utf8')
    const lines = raw.split(/\r?\n/)
    let latest: string | null = null
    for (const line of lines) {
      if (!line || !line.includes(sessionId)) continue
      try {
        const entry = JSON.parse(line) as Record<string, unknown>
        if (entry.id !== sessionId) continue
        const candidate =
          (typeof entry.thread_name === 'string' && entry.thread_name) ||
          (typeof entry.title === 'string' && entry.title) ||
          (typeof entry.name === 'string' && entry.name) ||
          null
        if (candidate && candidate.trim()) {
          latest = candidate.trim()
        }
      } catch {
        // Skip partial or malformed line
      }
    }
    return latest
  } catch {
    return null
  }
}

function readClaudeTranscriptTitle(filePath: string): ResolvedSessionTitle | null {
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, 'utf8')
    let customTitle: string | null = null
    let summary: string | null = null
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue
      if (!line.includes('custom-title') && !line.includes('"summary"')) continue
      try {
        const entry = JSON.parse(line) as Record<string, unknown>
        if (entry.type === 'custom-title' && typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
          customTitle = entry.customTitle.trim()
        } else if (entry.type === 'summary' && typeof entry.summary === 'string' && entry.summary.trim()) {
          summary = entry.summary.trim()
        }
      } catch {
        // Ignore malformed JSONL lines
      }
    }
    if (customTitle) return { title: customTitle, authoritative: true, source: 'claude:custom-title' }
    if (summary) return { title: summary, authoritative: true, source: 'claude:summary' }
    return null
  } catch {
    return null
  }
}

async function lookupAntigravityTitle(
  sessionId: string,
  home: string,
  antigravityDir: string | undefined,
  sqliteQuery: (dbPath: string, sql: string) => Promise<string | null>
): Promise<ResolvedSessionTitle | null> {
  const dirs = [
    antigravityDir,
    process.env.ANTIGRAVITY_APP_DATA_DIR,
    join(home, '.gemini', 'antigravity-cli')
  ].filter((value, index, arr): value is string => Boolean(value) && arr.indexOf(value) === index)

  for (const dir of dirs) {
    const pbtxtPath = join(dir, 'annotations', `${sessionId}.pbtxt`)
    if (existsSync(pbtxtPath)) {
      try {
        const parsed = parsePbtxtTitle(readFileSync(pbtxtPath, 'utf8'))
        if (parsed) {
          return { title: parsed, authoritative: true, source: 'antigravity:annotations' }
        }
      } catch {
        // Continue to fallback
      }
    }

    const dbPath = join(dir, 'conversation_summaries.db')
    if (existsSync(dbPath) && SAFE_SESSION_ID.test(sessionId)) {
      const escaped = sessionId.replace(/'/g, "''")
      const title = await sqliteQuery(
        dbPath,
        `SELECT title FROM conversation_summaries WHERE conversation_id = '${escaped}' LIMIT 1;`
      )
      if (title) {
        return { title, authoritative: true, source: 'antigravity:summaries-db' }
      }
    }
  }
  return null
}

async function lookupCodexTitle(
  sessionId: string,
  home: string,
  orcaUserDataDir: string | undefined,
  codexHomeDir: string | undefined,
  sqliteQuery: (dbPath: string, sql: string) => Promise<string | null>
): Promise<ResolvedSessionTitle | null> {
  const indexPaths: string[] = []

  if (codexHomeDir) indexPaths.push(join(codexHomeDir, 'session_index.jsonl'))
  if (process.env.CODEX_HOME) indexPaths.push(join(process.env.CODEX_HOME, 'session_index.jsonl'))

  const userDataCandidates = [
    orcaUserDataDir,
    process.env.ORCA_USER_DATA_PATH,
    process.env.APPDATA ? join(process.env.APPDATA, 'orca') : undefined,
    join(home, 'Library', 'Application Support', 'orca'),
    join(home, '.config', 'orca')
  ].filter((value, index, arr): value is string => Boolean(value) && arr.indexOf(value) === index)

  for (const dataDir of userDataCandidates) {
    const accountsDir = join(dataDir, 'codex-accounts')
    if (!existsSync(accountsDir)) continue
    try {
      for (const account of readdirSync(accountsDir)) {
        indexPaths.push(join(accountsDir, account, 'home', 'session_index.jsonl'))
      }
    } catch {
      // Ignore unreadable directories
    }
  }

  indexPaths.push(join(home, '.codex', 'session_index.jsonl'))

  const seen = new Set<string>()
  for (const indexPath of indexPaths) {
    if (seen.has(indexPath)) continue
    seen.add(indexPath)
    const found = readJsonlSessionTitle(indexPath, sessionId)
    if (found) {
      return { title: found, authoritative: true, source: 'codex:session-index' }
    }
  }

  const stateDb = join(home, '.codex', 'state_5.sqlite')
  if (existsSync(stateDb) && SAFE_SESSION_ID.test(sessionId)) {
    const escaped = sessionId.replace(/'/g, "''")
    const named = await sqliteQuery(
      stateDb,
      `SELECT name FROM threads WHERE id = '${escaped}' AND name IS NOT NULL AND trim(name) <> '' LIMIT 1;`
    )
    if (named) {
      return { title: named, authoritative: true, source: 'codex:sqlite-name' }
    }
    const rawTitle = await sqliteQuery(
      stateDb,
      `SELECT title FROM threads WHERE id = '${escaped}' AND title IS NOT NULL AND trim(title) <> '' LIMIT 1;`
    )
    if (rawTitle) {
      return { title: rawTitle, authoritative: false, source: 'codex:sqlite-title' }
    }
  }

  return null
}

async function lookupTraeTitle(
  sessionId: string,
  home: string,
  sqliteQuery: (dbPath: string, sql: string) => Promise<string | null>
): Promise<ResolvedSessionTitle | null> {
  const indexPath = join(home, '.trae', 'cli', 'session_index.jsonl')
  const found = readJsonlSessionTitle(indexPath, sessionId)
  if (found) {
    return { title: found, authoritative: true, source: 'trae:session-index' }
  }

  const stateDb = join(home, '.trae', 'cli', 'state_5.sqlite')
  if (existsSync(stateDb) && SAFE_SESSION_ID.test(sessionId)) {
    const escaped = sessionId.replace(/'/g, "''")
    const title = await sqliteQuery(
      stateDb,
      `SELECT COALESCE(NULLIF(trim(name), ''), trim(title)) FROM threads WHERE id = '${escaped}' LIMIT 1;`
    )
    if (title) {
      return { title, authoritative: false, source: 'trae:sqlite' }
    }
  }

  return null
}

function lookupClaudeTitle(sessionId: string, home: string): ResolvedSessionTitle | null {
  const projectsDir = join(home, '.claude', 'projects')
  if (!existsSync(projectsDir)) return null

  try {
    for (const dirName of readdirSync(projectsDir)) {
      const projectDir = join(projectsDir, dirName)
      const transcriptPath = join(projectDir, `${sessionId}.jsonl`)
      if (existsSync(transcriptPath)) {
        const fromTranscript = readClaudeTranscriptTitle(transcriptPath)
        if (fromTranscript) return fromTranscript
      }

      const indexPath = join(projectDir, 'sessions-index.json')
      if (existsSync(indexPath)) {
        try {
          const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as {
            entries?: Array<Record<string, unknown>>
          }
          const entries = Array.isArray(parsed.entries) ? parsed.entries : []
          for (const entry of entries) {
            if (entry.sessionId !== sessionId) continue
            if (typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
              return { title: entry.customTitle.trim(), authoritative: true, source: 'claude:index-custom' }
            }
            if (typeof entry.summary === 'string' && entry.summary.trim()) {
              return { title: entry.summary.trim(), authoritative: true, source: 'claude:index-summary' }
            }
            if (typeof entry.firstPrompt === 'string' && entry.firstPrompt.trim()) {
              return { title: entry.firstPrompt.trim(), authoritative: false, source: 'claude:index-prompt' }
            }
          }
        } catch {
          // Ignore malformed sessions-index.json
        }
      }
    }
  } catch {
    return null
  }

  return null
}

export async function lookupLocalSessionTitle(
  agent: string | null | undefined,
  sessionId: string | null | undefined,
  options: LocalLookupOptions = {}
): Promise<ResolvedSessionTitle | null> {
  if (!sessionId || !SAFE_SESSION_ID.test(sessionId)) return null

  const home = options.homeDir ?? homedir()
  const sqliteQuery = options.sqliteQuery ?? defaultSqliteQuery
  const normalized = (agent ?? '').trim().toLowerCase()

  if (normalized === 'antigravity' || normalized === 'agy') {
    return lookupAntigravityTitle(sessionId, home, options.antigravityAppDataDir, sqliteQuery)
  }
  if (normalized === 'codex') {
    return lookupCodexTitle(sessionId, home, options.orcaUserDataDir, options.codexHomeDir, sqliteQuery)
  }
  if (normalized === 'trae' || normalized === 'trae-cli') {
    return lookupTraeTitle(sessionId, home, sqliteQuery)
  }
  if (normalized === 'claude' || normalized === 'openclaude') {
    return lookupClaudeTitle(sessionId, home)
  }

  // Unknown agent identity: probe known local stores in fast order.
  return (
    (await lookupAntigravityTitle(sessionId, home, options.antigravityAppDataDir, sqliteQuery)) ??
    (await lookupCodexTitle(sessionId, home, options.orcaUserDataDir, options.codexHomeDir, sqliteQuery)) ??
    (await lookupTraeTitle(sessionId, home, sqliteQuery)) ??
    lookupClaudeTitle(sessionId, home)
  )
}
