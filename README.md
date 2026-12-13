# Terminal Session Title for Orca

![Terminal Session Title](./assets/cover.png)

Automatically keeps [Orca](https://www.onorca.dev) terminal tab and pane titles synced with the active AI agent session name — replacing generic labels like `Terminal 2` with your real conversation title across **Antigravity (`agy`)**, **Codex**, **Claude Code**, **Trae**, and all other Orca-supported coding agents.

自动将 Orca 终端 Tab / 分屏 Pane 标题与当前 AI Agent 会话名称保持实时同步（支持 `/resume` 切换会话与 `/rename` 改名，自动保护你手动命名的标签页）。

---

## Features

- **Multi-agent coverage**:
  - **Antigravity (`agy`)**: Reads AI-generated & `/rename` titles from `annotations/*.pbtxt` and `conversation_summaries.db`, and tracks live `/resume` switches from each PTY's CLI log stream.
  - **Codex (`codex`)**: Reads `thread_name` from both Orca-managed `codex-accounts/*/home/session_index.jsonl` and `~/.codex/session_index.jsonl` (falling back to `state_5.sqlite`).
  - **Claude Code (`claude`)**: Reads `custom-title` / `summary` from `~/.claude/projects/*/<sessionId>.jsonl` and `sessions-index.json`.
  - **Trae (`trae`)**: Reads `thread_name` from `~/.trae/cli/session_index.jsonl` and `state_5.sqlite`.
  - **All other Orca agents** (OpenCode, Cursor, Gemini, Qwen Code, Kimi, Copilot, Droid, Grok, Devin, Pi, Kiro, etc.): Automatically resolved via Orca's `agent.listSessions` (`history:read`).
- **Real-time `/resume` & `/rename` sync (macOS, Linux & Windows)**:
  - Watches local session & title files (`fs.watch`) and updates tab titles within ~1–2s even without sending a new prompt.
  - On **macOS & Linux**, binds each Orca PTY process directly to its open session handle (native `/proc` inspection on Linux with zero subprocess overhead; `ps` + `lsof` on macOS) and scopes strictly to descendants of Orca's PTY host so detached background daemons (e.g. external `tmux` sessions) never interfere with your Orca tabs.
  - On **Windows**, tracks live `/resume` switches from Antigravity's interactive `cli-*.log` stream history and Codex's live OSC terminal title, alongside Orca's native `agent.status.changed` and `workspace.changed` events.
  - **Remote SSH / headless `orcad` hosts**: Includes a zero-dependency standalone sync daemon (`scripts/remote-sync.sh` + `src/remote-sync.ts`) for paired remote SSH servers where headless `orcad` does not expose a plugin host yet.
- **Preserves manually renamed tabs**:
  - Tracks auto-applied titles across `tabId`, `ptyId`, and terminal handle in plugin storage. Any tab you rename by hand is never overwritten.
- **Split-pane aware**:
  - Single-pane tabs call `orca terminal rename`; split tabs update individual pane titles via `orca terminal set-pane-title` (configurable in Settings).

---

## Install

### Via Orca CLI

```bash
orca plugin install ZL-Liu713/orca-terminal-session-title
```

Because this plugin runs a local `trusted-worker`, Orca will print the exact permission manifest and an approval fingerprint on first install; confirm and re-run with `--approve <fingerprint>`.

### Via Orca Desktop

Open **Settings → Plugins**, install `ZL-Liu713/orca-terminal-session-title`, review permissions, and approve.

### Remote SSH / Headless `orcad` Servers

Current headless `orcad` runtimes on paired SSH servers do not run Orca's plugin worker host (`Plugin service is not available on this runtime`). To enable real-time `/rename` and `/resume` tab title sync on a remote Linux SSH server (requires Node.js `>= 22.6`, zero npm dependencies):

```bash
git clone https://github.com/ZL-Liu713/orca-terminal-session-title.git ~/.orca/terminal-session-title-app
~/.orca/terminal-session-title-app/scripts/remote-sync.sh start
```

Useful commands on the remote server:

```bash
~/.orca/terminal-session-title-app/scripts/remote-sync.sh status   # Check daemon status
~/.orca/terminal-session-title-app/scripts/remote-sync.sh logs     # View recent sync logs
~/.orca/terminal-session-title-app/scripts/remote-sync.sh once     # Run a single sync sweep
~/.orca/terminal-session-title-app/scripts/remote-sync.sh restart  # Restart daemon
~/.orca/terminal-session-title-app/scripts/remote-sync.sh stop     # Stop daemon
```

To auto-start the daemon whenever you open an Orca terminal on that remote host (idempotent, skipped outside Orca):

```bash
if [ -n "${ORCA_TERMINAL_HANDLE:-}" ] && [ -x "$HOME/.orca/terminal-session-title-app/scripts/remote-sync.sh" ]; then
  "$HOME/.orca/terminal-session-title-app/scripts/remote-sync.sh" start >/dev/null 2>&1 || true
fi
```

---

## Settings

Configure under **Settings → Plugins → Terminal Session Title**:

| Setting | Default | Description |
| :--- | :--- | :--- |
| `enabled` | `true` | Enable or pause automatic terminal title sync. |
| `maxLength` | `32` | Maximum characters for synced titles (`8`–`120`, Unicode-safe truncation). |
| `respectManualTitle` | `true` | Never overwrite tabs/panes you renamed manually. |
| `splitPaneMode` | `pane-only` | In split tabs, update only the pane title (`pane-only`) or both pane and tab (`tab-and-pane`). |
| `showStatusBarItem` | `false` | Show an optional status bar button to trigger manual sync (`Sync Terminal Titles from Agent Sessions`). |

You can also trigger a full sync at any time from the Command Palette via **Sync Terminal Titles from Agent Sessions**.

---

## Permissions Explained

This plugin declares `execution: "trusted-worker"` and requests only the minimal capabilities required:

- `agent:read`: Subscribe to `agent.status.changed` and read active agents per workspace.
- `workspace:read`: Subscribe to `workspace.changed` and read workspace/terminal context.
- `history:read`: Fallback session title lookup for all Orca-supported agents (titles/metadata only, never conversation contents).
- `storage:own`: Persist previously auto-applied titles so manually renamed tabs stay protected across restarts.
- `settings:own`: Read and apply your plugin settings.

No network requests are made. All processing stays 100% local on your machine.

---

## Development

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License

[MIT](./LICENSE)
