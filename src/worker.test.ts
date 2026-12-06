import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  extractSessionFromOpenFile,
  isOrcaManagedTerminalProcess,
  parseAgyActiveConversationFromLog,
  parseAgyConversationHistoryFromLog,
  parseLsofFilesByPid,
  parseOrcaEnvFromPsOutput,
  parseProcessTable,
  resolveAgySessionFromLogs,
  resolveUnclaimedAgySessionFromLogs,
  type AgyCliLogSnapshot,
  type LiveSessionBinding
} from './live-sessions'
import { inspectTabLayout, type OrcaCliClient, type TerminalSnapshot } from './orca-cli'
import {
  extractCodexTerminalOscTitle,
  isDefaultTerminalTitle,
  lookupLocalSessionTitle,
  parsePbtxtTitle,
  sanitizeTitle,
  shouldUpdateTitle
} from './title-resolver'
import * as worker from './worker'

describe('title-resolver utilities', () => {
  test('sanitizes ANSI, whitespace, placeholders, and truncates safely on Unicode boundaries', () => {
    assert.equal(sanitizeTitle('  \u001b[32mRefactor Auth Middleware\u001b[0m \n ', 32), 'Refactor Auth Middleware')
    assert.equal(sanitizeTitle('New Chat', 32), null)
    assert.equal(sanitizeTitle('   ', 32), null)
    assert.equal(sanitizeTitle('一二三四五六七八九十', 8), '一二三四五六七…')
  })

  test('detects default terminal titles vs user manual titles', () => {
    assert.equal(isDefaultTerminalTitle(null), true)
    assert.equal(isDefaultTerminalTitle('Terminal'), true)
    assert.equal(isDefaultTerminalTitle('Terminal 2'), true)
    assert.equal(isDefaultTerminalTitle('zsh'), true)
    assert.equal(isDefaultTerminalTitle('/bin/zsh'), true)
    assert.equal(isDefaultTerminalTitle('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), true)
    assert.equal(isDefaultTerminalTitle('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), true)
    assert.equal(isDefaultTerminalTitle('C:\\Windows\\System32\\cmd.exe'), true)
    assert.equal(isDefaultTerminalTitle('antigravity'), true)
    assert.equal(isDefaultTerminalTitle('codex'), true)
    assert.equal(isDefaultTerminalTitle('Backend API'), false)
    assert.equal(isDefaultTerminalTitle('Release Notes'), false)
  })

  test('protects manually renamed titles while allowing updates to default or previously auto-set titles', () => {
    assert.equal(shouldUpdateTitle('Terminal 2', null, 'Refactor Auth Middleware', true), true)
    assert.equal(shouldUpdateTitle('Custom Tab', null, 'Auto Generated Title', true), false)
    assert.equal(shouldUpdateTitle('Custom Tab', null, 'Auto Generated Title', false), true)
    assert.equal(shouldUpdateTitle('Old Session', 'Old Session', 'New Session', true), true)
    assert.equal(shouldUpdateTitle('Same Title', 'Same Title', 'Same Title', true), false)
  })

  test('parses protobuf text title with literal UTF-8 and octal UTF-8 escapes', () => {
    assert.equal(parsePbtxtTitle('title:"Fix Terminal Auto Title"'), 'Fix Terminal Auto Title')
    assert.equal(parsePbtxtTitle('title:"Fix \\"quote\\" bug"'), 'Fix "quote" bug')
    assert.equal(parsePbtxtTitle('title:"\\344\\270\\255\\346\\226\\207"'), '中文')
  })

  test('reads Antigravity, Codex, Trae, and Claude local session titles', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orca-title-test-'))
    try {
      const agyDir = join(root, '.gemini', 'antigravity-cli', 'annotations')
      mkdirSync(agyDir, { recursive: true })
      writeFileSync(join(agyDir, '11111111-2222-3333-4444-555555555555.pbtxt'), 'title:"Sync Orca Terminal Title"\n')

      const codexAcct = join(root, 'orca-data', 'codex-accounts', 'acct-1', 'home')
      mkdirSync(codexAcct, { recursive: true })
      writeFileSync(
        join(codexAcct, 'session_index.jsonl'),
        [
          JSON.stringify({ id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', thread_name: 'Initial Draft Title' }),
          JSON.stringify({ id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', thread_name: 'Optimize SQL Query Plan' })
        ].join('\n')
      )

      const traeDir = join(root, '.trae', 'cli')
      mkdirSync(traeDir, { recursive: true })
      writeFileSync(
        join(traeDir, 'session_index.jsonl'),
        JSON.stringify({ id: '22222222-3333-4444-5555-666666666666', thread_name: 'Setup CI Pipeline' })
      )

      const claudeDir = join(root, '.claude', 'projects', '-Users-demo')
      mkdirSync(claudeDir, { recursive: true })
      writeFileSync(
        join(claudeDir, 'claude-sess-123456.jsonl'),
        [
          JSON.stringify({ type: 'summary', summary: 'Auto summary' }),
          JSON.stringify({ type: 'custom-title', customTitle: 'Refactor auth middleware' })
        ].join('\n')
      )

      const opts = {
        homeDir: root,
        orcaUserDataDir: join(root, 'orca-data'),
        sqliteQuery: async () => null
      }

      const agyRes = await lookupLocalSessionTitle('antigravity', '11111111-2222-3333-4444-555555555555', opts)
      assert.equal(agyRes?.title, 'Sync Orca Terminal Title')
      assert.equal(agyRes?.authoritative, true)

      const codexRes = await lookupLocalSessionTitle('codex', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', opts)
      assert.equal(codexRes?.title, 'Optimize SQL Query Plan')
      assert.equal(codexRes?.authoritative, true)

      const traeRes = await lookupLocalSessionTitle('trae', '22222222-3333-4444-5555-666666666666', opts)
      assert.equal(traeRes?.title, 'Setup CI Pipeline')

      const claudeRes = await lookupLocalSessionTitle('claude', 'claude-sess-123456', opts)
      assert.equal(claudeRes?.title, 'Refactor auth middleware')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('detects single-pane vs split-pane tab layouts', () => {
    const single = inspectTabLayout(
      [
        {
          worktreeId: 'wt1',
          root: {
            type: 'group',
            tabs: [
              {
                tabId: 'tab-1',
                title: 'Terminal 2',
                panes: { type: 'terminal', tabId: 'tab-1', leafId: 'leaf-1', title: 'Terminal 2' }
              }
            ]
          }
        }
      ],
      'tab-1',
      'leaf-1'
    )
    assert.equal(single?.paneCount, 1)
    assert.equal(single?.tabTitle, 'Terminal 2')

    const split = inspectTabLayout(
      [
        {
          worktreeId: 'wt1',
          root: {
            type: 'group',
            tabs: [
              {
                tabId: 'tab-2',
                title: 'Terminal 3',
                panes: {
                  type: 'split',
                  first: { type: 'terminal', tabId: 'tab-2', leafId: 'leaf-a', title: 'Terminal 3' },
                  second: { type: 'terminal', tabId: 'tab-2', leafId: 'leaf-b', title: 'Terminal 3' }
                }
              }
            ]
          }
        }
      ],
      'tab-2',
      'leaf-b'
    )
    assert.equal(split?.paneCount, 2)
  })
})

describe('live-sessions parsers', () => {
  test('extracts AGY, Codex, Trae, and Claude session IDs from open file paths', () => {
    assert.equal(
      extractSessionFromOpenFile(
        'antigravity',
        '/Users/demo/.gemini/antigravity-cli/presence/11111111-2222-3333-4444-555555555555.lock'
      )?.sessionId,
      '11111111-2222-3333-4444-555555555555'
    )
    assert.equal(
      extractSessionFromOpenFile(
        'antigravity',
        '/Users/demo/.gemini/antigravity-cli/conversations/22222222-3333-4444-5555-666666666666.db'
      )?.sessionId,
      '22222222-3333-4444-5555-666666666666'
    )
    assert.equal(
      extractSessionFromOpenFile(
        'codex',
        '/Users/demo/.codex/thread-writer-locks/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.lock'
      )?.sessionId,
      'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    )
    assert.equal(
      extractSessionFromOpenFile(
        'codex',
        '/Users/demo/.codex/sessions/2026/11/16/rollout-2026-11-16T11-19-54-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'
      )?.sessionId,
      'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    )
    assert.equal(
      extractSessionFromOpenFile(
        'claude',
        '/Users/demo/.claude/projects/-Users-demo/33333333-4444-5555-6666-777777777777.jsonl'
      )?.sessionId,
      '33333333-4444-5555-6666-777777777777'
    )
  })

  test('parses ps eww, lsof -F pfan, and AGY CLI log stream switches cleanly', () => {
    const envMap = parseOrcaEnvFromPsOutput(
      '20796 agy --flag ORCA_TAB_ID=tab-2 ORCA_TERMINAL_HANDLE=term_abc ORCA_PANE_KEY=tab-2:leaf-2 ORCA_WORKTREE_ID=repo::/ws\n'
    )
    assert.deepEqual(envMap.get(20796), {
      terminalHandle: 'term_abc',
      paneKey: 'tab-2:leaf-2',
      tabId: 'tab-2',
      worktreeId: 'repo::/ws'
    })

    const lsofMap = parseLsofFilesByPid(
      'p20796\nf1\naw\nn/Users/demo/.gemini/antigravity-cli/log/cli-20261202_195921.log\nf30\nau\nn/Users/demo/.gemini/antigravity-cli/presence/11111111-2222-3333-4444-555555555555.lock\n'
    )
    assert.equal(lsofMap.get(20796)?.length, 2)
    assert.equal(lsofMap.get(20796)?.[0].access, 'w')

    const switched = parseAgyActiveConversationFromLog(
      [
        'I1202 22:55:14.711 conversation_manager.go:1220] Stopping conversation stream',
        'I1202 22:55:14.721 conversation_manager.go:1283] Streaming conversation 44444444-5555-6666-7777-888888888888'
      ].join('\n')
    )
    assert.deepEqual(switched, {
      sessionId: '44444444-5555-6666-7777-888888888888',
      stopped: false
    })

    const stoppedOnly = parseAgyActiveConversationFromLog(
      [
        'I1202 22:55:14.721 conversation_manager.go:1283] Streaming conversation 44444444-5555-6666-7777-888888888888',
        'I1202 22:56:00.000 conversation_manager.go:1220] Stopping conversation stream'
      ].join('\n')
    )
    assert.deepEqual(stoppedOnly, { sessionId: null, stopped: true })
  })

  test('filters out detached daemon/tmux child agents and keeps only Orca PTY descendants', () => {
    const table = parseProcessTable(
      [
        '31321     1 ??       /Applications/Orca.app/Contents/MacOS/Orca Agents',
        '48702 31321 ttys008  login',
        '48710 48702 ttys008  bash',
        '48912 48710 ttys008  agy',
        '12354     1 ??       tmux',
        '12355 12354 ttys000  /Users/demo/.local/bin/agy',
        ' 9117     1 ??       codex'
      ].join('\n')
    )
    assert.equal(isOrcaManagedTerminalProcess(48912, table), true)
    assert.equal(isOrcaManagedTerminalProcess(12355, table), false)
    assert.equal(isOrcaManagedTerminalProcess(9117, table), false)
  })
})

describe('worker runtime behavior', () => {
  test('handles initial sync, /resume switch, /rename update, tabId reattach, and manual title protection', async () => {
    const renamedTabs: Array<{ handle: string; title: string }> = []
    const renamedPanes: Array<{ handle: string; title: string }> = []

    const titlesBySession = new Map<string, string>([
      ['sess-manual', 'Generated Service Name'],
      ['sess-a', 'Session Alpha'],
      ['sess-b', 'Session Beta']
    ])

    let tab2Title = 'Terminal 2'
    let tab2Id = 'pty:repo::/ws@@tab2'
    let liveBindings: LiveSessionBinding[] = [
      {
        pid: 20796,
        agent: 'antigravity',
        sessionId: 'sess-a',
        terminalHandle: 'term_default',
        paneKey: 'tab-2:leaf-2',
        tabId: tab2Id,
        worktreeId: 'repo::/ws',
        source: 'lsof:agy-presence'
      }
    ]

    const makeSnapshot = (): TerminalSnapshot => ({
      terminals: [
        {
          handle: 'term_manual',
          ptyId: 'repo::/ws@@tab1',
          worktreeId: 'repo::/ws',
          tabId: 'tab-1',
          leafId: 'leaf-1',
          title: 'Custom API Tab',
          agentIdentity: 'antigravity'
        },
        {
          handle: 'term_default',
          ptyId: 'repo::/ws@@tab2',
          worktreeId: 'repo::/ws',
          tabId: tab2Id,
          leafId: 'leaf-2',
          title: tab2Title,
          agentIdentity: 'antigravity'
        },
        {
          handle: 'term_split',
          ptyId: 'repo::/ws@@tab3',
          worktreeId: 'repo::/ws',
          tabId: 'tab-3',
          leafId: 'leaf-3b',
          title: 'Terminal 3',
          agentIdentity: 'opencode'
        }
      ],
      visualLayouts: [
        {
          worktreeId: 'repo::/ws',
          root: {
            type: 'group',
            tabs: [
              {
                tabId: 'tab-1',
                title: 'Custom API Tab',
                panes: {
                  type: 'terminal',
                  handle: 'term_manual',
                  tabId: 'tab-1',
                  leafId: 'leaf-1',
                  title: 'Custom API Tab'
                }
              },
              {
                tabId: tab2Id,
                title: tab2Title,
                panes: {
                  type: 'terminal',
                  handle: 'term_default',
                  tabId: tab2Id,
                  leafId: 'leaf-2',
                  title: tab2Title
                }
              },
              {
                tabId: 'tab-3',
                title: 'Terminal 3',
                panes: {
                  type: 'split',
                  first: { type: 'terminal', handle: 'term_other', tabId: 'tab-3', leafId: 'leaf-3a', title: 'Shell' },
                  second: {
                    type: 'terminal',
                    handle: 'term_split',
                    tabId: 'tab-3',
                    leafId: 'leaf-3b',
                    title: 'Terminal 3'
                  }
                }
              }
            ]
          }
        }
      ]
    })

    const fakeCli: OrcaCliClient = {
      async listTerminals() {
        return makeSnapshot()
      },
      async renameTab(handle, title) {
        renamedTabs.push({ handle, title })
        if (handle === 'term_default') tab2Title = title
      },
      async setPaneTitle(handle, title) {
        renamedPanes.push({ handle, title })
      },
      invalidateCache() {}
    }

    const host = mockHost({
      capabilities: ['agent:read', 'workspace:read', 'history:read', 'storage:own', 'settings:own'],
      settings: {
        enabled: true,
        maxLength: 32,
        respectManualTitle: true,
        splitPaneMode: 'pane-only',
        showStatusBarItem: false
      },
      results: {
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'opencode-sess-999',
              agent: 'opencode',
              title: 'OpenCode API Debug',
              workspaceId: 'repo::/ws',
              hostId: 'local',
              branch: 'main',
              createdAt: 1,
              updatedAt: 2,
              messageCount: 3,
              totalTokens: 100,
              running: true
            }
          ],
          truncated: false
        }
      }
    })

    let runtime: ReturnType<typeof worker.createWorkerRuntime> | null = null
    const testWorker = await mountWorker(
      {
        default(orca) {
          runtime = worker.createWorkerRuntime(orca, {
            cli: fakeCli,
            liveDiscoverer: { async discover() { return liveBindings } },
            startupDelayMs: -1,
            pollIntervalMs: 0,
            enableFileWatchers: false,
            retryDelaysMs: [],
            lookupLocal: async (_agent, sessionId) => {
              const title = sessionId ? titlesBySession.get(sessionId) : undefined
              return title ? { title, authoritative: true, source: 'test' } : null
            }
          })
        },
        deactivate() {
          runtime?.cleanup()
        }
      },
      {
        host,
        events: ['agent.status.changed', 'workspace.changed'],
        commands: ['syncNow']
      }
    )

    assert.ok(runtime)
    const r = runtime!

    // 1. Manual tab stays untouched
    const manualRes = await r.syncSingleTarget({
      workspaceId: 'repo::/ws',
      paneKey: 'tab-1:leaf-1',
      terminalId: 'term_manual',
      agent: 'antigravity',
      sessionId: 'sess-manual'
    })
    assert.equal(manualRes.status, 'unchanged')

    // 2. Initial live sync renames Terminal 2 -> Session Alpha
    const firstLive = await r.syncLiveBindings(false)
    assert.equal(firstLive.updated, 1)
    assert.equal(tab2Title, 'Session Alpha')

    // 3. Reattach changes tabId from pty:... to real UUID, then user /resume switches to sess-b
    tab2Id = 'real-uuid-tab-2'
    liveBindings = [
      { ...liveBindings[0], sessionId: 'sess-b', tabId: tab2Id, paneKey: `${tab2Id}:leaf-2` }
    ]
    const resumeRes = await r.syncLiveBindings(false)
    assert.equal(resumeRes.updated, 1)
    assert.equal(tab2Title, 'Session Beta')

    // 4. User runs /rename in sess-b -> Session Beta Renamed
    titlesBySession.set('sess-b', 'Session Beta Renamed')
    const renameRes = await r.syncLiveBindings(false)
    assert.equal(renameRes.updated, 1)
    assert.equal(tab2Title, 'Session Beta Renamed')

    // 5. Split pane with another agent (OpenCode via universal history:read fallback)
    const splitRes = await r.syncSingleTarget({
      workspaceId: 'repo::/ws',
      paneKey: 'tab-3:leaf-3b',
      terminalId: 'term_split',
      agent: 'opencode',
      sessionId: 'opencode-sess-999'
    })
    assert.equal(splitRes.status, 'updated')
    assert.deepEqual(renamedPanes, [{ handle: 'term_split', title: 'OpenCode API Debug' }])

    assert.equal(testWorker.refusals.length, 0)
    await testWorker.deactivate()
  })

  test('supports Windows live /resume and /rename via AGY cli log history, Codex OSC title, and known session titles', async () => {
    // 1. Unit assertions for Windows helpers
    const history = parseAgyConversationHistoryFromLog(
      [
        'I1206 14:38:56 server.go] Streaming conversation 11111111-2222-3333-4444-555555555555',
        'I1206 15:10:00 server.go] Stopping conversation stream',
        'I1206 15:10:01 server.go] Starting conversation update stream for aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      ].join('\n')
    )
    assert.deepEqual(history.allSessionIds, [
      '11111111-2222-3333-4444-555555555555',
      'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    ])
    assert.equal(history.latestSessionId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    assert.equal(history.isPrintMode, false)

    assert.equal(extractCodexTerminalOscTitle('创建用户画像 | 27762', 32), '创建用户画像')
    assert.equal(extractCodexTerminalOscTitle('powershell.exe | 27762', 32), null)
    assert.equal(extractCodexTerminalOscTitle('Custom Tab', 32), null)

    const known = new Set(['根据你对我的了解，为我创建一版用户画像'])
    assert.equal(
      shouldUpdateTitle('根据你对我的了解，为我创建一版用户画像', null, '用户画像', true, {
        knownSessionTitles: known
      }),
      true
    )
    assert.equal(
      shouldUpdateTitle('My Truly Manual Tab', null, '用户画像', true, {
        knownSessionTitles: known
      }),
      false
    )

    // 2. End-to-end Windows worker simulation (liveDiscoverer returns [] like win32)
    let agyTabTitle = '根据你对我的了解，为我创建一版用户画像'
    let codexTabTitle = '创建用户画像 | 27762'
    let codexOscTitle = '创建用户画像 | 27762'
    let agyLogs: AgyCliLogSnapshot[] = [
      {
        logPath: 'D:\\OrcaData\\antigravity-cli\\log\\cli-20261206_154605.log',
        mtimeMs: Date.now(),
        allSessionIds: ['e1a78d53-b40e-475b-bbb0-048e54480795'],
        latestSessionId: 'e1a78d53-b40e-475b-bbb0-048e54480795',
        stopped: false
      }
    ]
    const titlesBySession = new Map<string, string>([
      ['e1a78d53-b40e-475b-bbb0-048e54480795', '用户画像'],
      ['579bf265-3dce-4337-bf5d-1162eb5409dd', 'Agent项目环境初始化配置']
    ])

    const fakeCli: OrcaCliClient = {
      async listTerminals(): Promise<TerminalSnapshot> {
        return {
          terminals: [
            {
              handle: 'term_agy_win',
              ptyId: 'pty_agy_win',
              worktreeId: 'ws::C:\\Users\\demo',
              tabId: 'tab-agy-win',
              leafId: 'leaf-agy-win',
              title: agyTabTitle,
              agentIdentity: 'antigravity'
            },
            {
              handle: 'term_codex_win',
              ptyId: 'pty_codex_win',
              worktreeId: 'ws::C:\\Users\\demo',
              tabId: 'tab-codex-win',
              leafId: 'leaf-codex-win',
              title: codexOscTitle,
              agentIdentity: 'codex'
            }
          ],
          visualLayouts: [
            {
              worktreeId: 'ws::C:\\Users\\demo',
              root: {
                type: 'group',
                tabs: [
                  {
                    tabId: 'tab-agy-win',
                    title: agyTabTitle,
                    panes: {
                      type: 'terminal',
                      handle: 'term_agy_win',
                      tabId: 'tab-agy-win',
                      leafId: 'leaf-agy-win',
                      title: agyTabTitle
                    }
                  },
                  {
                    tabId: 'tab-codex-win',
                    title: codexTabTitle,
                    panes: {
                      type: 'terminal',
                      handle: 'term_codex_win',
                      tabId: 'tab-codex-win',
                      leafId: 'leaf-codex-win',
                      title: codexOscTitle
                    }
                  }
                ]
              }
            }
          ]
        }
      },
      async renameTab(handle, title) {
        if (handle === 'term_agy_win') agyTabTitle = title
        if (handle === 'term_codex_win') codexTabTitle = title
      },
      async setPaneTitle() {},
      invalidateCache() {}
    }

    const host = mockHost({
      capabilities: ['agent:read', 'workspace:read', 'history:read', 'storage:own', 'settings:own'],
      settings: {
        enabled: true,
        maxLength: 32,
        respectManualTitle: true,
        splitPaneMode: 'pane-only',
        showStatusBarItem: false
      },
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'ws::C:\\Users\\demo',
              kind: 'folder',
              name: 'demo',
              path: 'C:\\Users\\demo',
              branch: null,
              hostId: 'local',
              status: {
                state: 'active',
                unread: false,
                terminalCount: 2,
                lastActivityAt: 1
              }
            }
          ],
          truncated: false
        },
        'agents.list': {
          agents: [
            {
              terminalId: 'term_agy_win',
              title: null,
              agent: 'antigravity',
              state: 'waiting',
              stateStartedAt: 1,
              sessionId: 'e1a78d53-b40e-475b-bbb0-048e54480795'
            },
            {
              terminalId: 'term_codex_win',
              title: null,
              agent: 'codex',
              state: 'waiting',
              stateStartedAt: 1,
              sessionId: '01a24a30-27b3-7783-a6b5-684bf11d9350'
            }
          ]
        },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'e1a78d53-b40e-475b-bbb0-048e54480795',
              agent: 'antigravity',
              title: '根据你对我的了解，为我创建一版用户画像',
              workspaceId: 'ws::C:\\Users\\demo',
              hostId: 'local',
              branch: '',
              createdAt: 1,
              updatedAt: 2,
              messageCount: 2,
              totalTokens: 100,
              running: true
            }
          ],
          truncated: false
        }
      }
    })

    let runtime: ReturnType<typeof worker.createWorkerRuntime> | null = null
    const testWorker = await mountWorker(
      {
        default(orca) {
          runtime = worker.createWorkerRuntime(orca, {
            cli: fakeCli,
            platform: 'win32',
            liveDiscoverer: { async discover() { return [] } },
            scanAgyLogs: () => agyLogs,
            startupDelayMs: -1,
            pollIntervalMs: 0,
            enableFileWatchers: false,
            retryDelaysMs: [],
            lookupLocal: async (_agent, sessionId) => {
              const title = sessionId ? titlesBySession.get(sessionId) : undefined
              return title ? { title, authoritative: true, source: 'test' } : null
            }
          })
        },
        deactivate() {
          runtime?.cleanup()
        }
      },
      {
        host,
        events: ['agent.status.changed', 'workspace.changed'],
        commands: ['syncNow']
      }
    )

    assert.ok(runtime)
    const r = runtime!

    // Step 1: /rename updates Orca native initial title -> 用户画像; Codex OSC title -> 创建用户画像
    const step1 = await r.syncAllWorkspaces()
    assert.equal(step1.updated, 2)
    assert.equal(agyTabTitle, '用户画像')
    assert.equal(codexTabTitle, '创建用户画像')

    // Step 2: /resume in AGY switches log stream to 579bf265-... without host agents.list changing yet
    agyLogs = [
      {
        logPath: 'D:\\OrcaData\\antigravity-cli\\log\\cli-20261206_154605.log',
        mtimeMs: Date.now() + 1000,
        allSessionIds: [
          'e1a78d53-b40e-475b-bbb0-048e54480795',
          '579bf265-3dce-4337-bf5d-1162eb5409dd'
        ],
        latestSessionId: '579bf265-3dce-4337-bf5d-1162eb5409dd',
        stopped: false
      }
    ]
    // And /resume in Codex updates Codex's live OSC terminal title
    codexOscTitle = '排查代理速度 | 27762'

    const step2 = await r.syncAllWorkspaces()
    assert.equal(step2.updated, 2)
    assert.equal(agyTabTitle, 'Agent项目环境初始化配置')
    assert.equal(codexTabTitle, '排查代理速度')

    // Verify resolveAgySessionFromLogs helper deduplicates claimed logs cleanly
    const claimed = new Set<string>()
    assert.equal(
      resolveAgySessionFromLogs('e1a78d53-b40e-475b-bbb0-048e54480795', agyLogs, claimed),
      '579bf265-3dce-4337-bf5d-1162eb5409dd'
    )
    assert.equal(resolveAgySessionFromLogs('e1a78d53-b40e-475b-bbb0-048e54480795', agyLogs, claimed), null)

    assert.equal(testWorker.refusals.length, 0)
    await testWorker.deactivate()
  })

  test('never hijacks another terminal running session for a newly opened tab, and binds unclaimed /resume immediately', async () => {
    let tab1Title = '用户画像'
    let tab2Title = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

    // Newest log is Tab 2's fresh empty AGY instance (no conversation streamed yet),
    // followed by an older closed log and Tab 1's active log.
    let agyLogs: AgyCliLogSnapshot[] = [
      {
        logPath: 'D:\\OrcaData\\antigravity-cli\\log\\cli-20261206_164714.log',
        mtimeMs: 3000,
        allSessionIds: [],
        latestSessionId: null,
        stopped: false
      },
      {
        logPath: 'D:\\OrcaData\\antigravity-cli\\log\\cli-20261206_162933.log',
        mtimeMs: 2000,
        allSessionIds: ['579bf265-3dce-4337-bf5d-1162eb5409dd'],
        latestSessionId: '579bf265-3dce-4337-bf5d-1162eb5409dd',
        stopped: false
      },
      {
        logPath: 'D:\\OrcaData\\antigravity-cli\\log\\cli-20261206_154605.log',
        mtimeMs: 1000,
        allSessionIds: ['e1a78d53-b40e-475b-bbb0-048e54480795'],
        latestSessionId: 'e1a78d53-b40e-475b-bbb0-048e54480795',
        stopped: false
      }
    ]

    const titlesBySession = new Map<string, string>([
      ['e1a78d53-b40e-475b-bbb0-048e54480795', '用户画像'],
      ['579bf265-3dce-4337-bf5d-1162eb5409dd', 'orca cli 相关应用']
    ])

    const fakeCli: OrcaCliClient = {
      async listTerminals(): Promise<TerminalSnapshot> {
        return {
          terminals: [
            {
              handle: 'term_existing',
              ptyId: 'pty_existing',
              worktreeId: 'ws::C:\\Users\\demo',
              tabId: 'tab-existing',
              leafId: 'leaf-existing',
              title: tab1Title,
              agentIdentity: 'antigravity'
            },
            {
              handle: 'term_fresh',
              ptyId: 'pty_fresh',
              worktreeId: 'ws::C:\\Users\\demo',
              tabId: 'tab-fresh',
              leafId: 'leaf-fresh',
              title: tab2Title,
              agentIdentity: 'antigravity'
            }
          ],
          visualLayouts: [
            {
              worktreeId: 'ws::C:\\Users\\demo',
              root: {
                type: 'group',
                tabs: [
                  {
                    tabId: 'tab-existing',
                    title: tab1Title,
                    panes: {
                      type: 'terminal',
                      handle: 'term_existing',
                      tabId: 'tab-existing',
                      leafId: 'leaf-existing',
                      title: tab1Title
                    }
                  },
                  {
                    tabId: 'tab-fresh',
                    title: tab2Title,
                    panes: {
                      type: 'terminal',
                      handle: 'term_fresh',
                      tabId: 'tab-fresh',
                      leafId: 'leaf-fresh',
                      title: tab2Title
                    }
                  }
                ]
              }
            }
          ]
        }
      },
      async renameTab(handle, title) {
        if (handle === 'term_existing') tab1Title = title
        if (handle === 'term_fresh') tab2Title = title
      },
      async setPaneTitle() {},
      invalidateCache() {}
    }

    const host = mockHost({
      capabilities: ['agent:read', 'workspace:read', 'history:read', 'storage:own', 'settings:own'],
      settings: {
        enabled: true,
        maxLength: 32,
        respectManualTitle: true,
        splitPaneMode: 'pane-only',
        showStatusBarItem: false
      },
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'ws::C:\\Users\\demo',
              kind: 'folder',
              name: 'demo',
              path: 'C:\\Users\\demo',
              branch: null,
              hostId: 'local',
              status: { state: 'active', unread: false, terminalCount: 2, lastActivityAt: 1 }
            }
          ],
          truncated: false
        },
        'agents.list': {
          agents: [
            {
              terminalId: 'term_existing',
              title: null,
              agent: 'antigravity',
              state: 'waiting',
              stateStartedAt: 1,
              sessionId: 'e1a78d53-b40e-475b-bbb0-048e54480795'
            },
            {
              terminalId: 'term_fresh',
              title: null,
              agent: 'antigravity',
              state: 'waiting',
              stateStartedAt: 2,
              sessionId: null
            }
          ]
        },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'e1a78d53-b40e-475b-bbb0-048e54480795',
              agent: 'antigravity',
              title: '根据你对我的了解，为我创建一版用户画像',
              workspaceId: 'ws::C:\\Users\\demo',
              hostId: 'local',
              branch: '',
              createdAt: 1,
              updatedAt: 2,
              messageCount: 2,
              totalTokens: 100,
              running: true
            }
          ],
          truncated: false
        }
      }
    })

    let runtime: ReturnType<typeof worker.createWorkerRuntime> | null = null
    const testWorker = await mountWorker(
      {
        default(orca) {
          runtime = worker.createWorkerRuntime(orca, {
            cli: fakeCli,
            platform: 'win32',
            liveDiscoverer: { async discover() { return [] } },
            scanAgyLogs: () => agyLogs,
            startupDelayMs: -1,
            pollIntervalMs: 0,
            enableFileWatchers: false,
            retryDelaysMs: [],
            lookupLocal: async (_agent, sessionId) => {
              const title = sessionId ? titlesBySession.get(sessionId) : undefined
              return title ? { title, authoritative: true, source: 'test' } : null
            }
          })
        },
        deactivate() {
          runtime?.cleanup()
        }
      },
      {
        host,
        events: ['agent.status.changed', 'workspace.changed'],
        commands: ['syncNow']
      }
    )

    assert.ok(runtime)
    const r = runtime!

    // 1. Fresh tab has no session yet -> must NOT steal Tab 1's running session title or older closed log
    const beforeResume = await r.syncAllWorkspaces()
    assert.equal(beforeResume.updated, 0)
    assert.equal(tab1Title, '用户画像')
    assert.equal(tab2Title, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')

    // Direct helper check: empty newest unclaimed log returns null rather than older closed log
    assert.equal(
      resolveUnclaimedAgySessionFromLogs(
        agyLogs,
        new Set(['D:\\OrcaData\\antigravity-cli\\log\\cli-20261206_154605.log']),
        new Set(['e1a78d53-b40e-475b-bbb0-048e54480795']),
        1
      ),
      null
    )

    // 2. User runs /resume in fresh tab (without sending any prompt, so host sessionId is still null)
    agyLogs = [
      {
        logPath: 'D:\\OrcaData\\antigravity-cli\\log\\cli-20261206_164714.log',
        mtimeMs: 4000,
        allSessionIds: ['579bf265-3dce-4337-bf5d-1162eb5409dd'],
        latestSessionId: '579bf265-3dce-4337-bf5d-1162eb5409dd',
        stopped: false
      },
      agyLogs[1],
      agyLogs[2]
    ]

    const afterResume = await r.syncAllWorkspaces()
    assert.equal(afterResume.updated, 1)
    assert.equal(tab1Title, '用户画像')
    assert.equal(tab2Title, 'orca cli 相关应用')

    assert.equal(testWorker.refusals.length, 0)
    await testWorker.deactivate()
  })
})
