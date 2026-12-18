# takt-acp-t3

[TAKT](https://github.com/nrslib/takt) as ACP agents for [T3 Code](https://github.com/pingdotgg/t3code).
TAKT itself is not modified: each agent loads the installed TAKT and uses its own modules.

| Command | What it talks to |
| --- | --- |
| `takt-acp-t3` | TAKT's normal conversation (`takt`): interaction mode, workflow, `/go`, `/tasks`, `/workflow`, `/tell`, `/requeue`, `/retry`, `/issue`, pasted images, resume |
| `takt-manager-acp-t3` | TAKT's manager conversation (`takt manager`), shared with the TUI and Slack through the TAKT daemon |
| `takt-director-acp-t3` | TAKT's director conversation (`takt director`), experimental |

## Model and reasoning effort

The manager and director agents offer three session options:

- **Manager**: which manager to talk to (a repository or a workspace).
- **Model**: `runtime.yaml`'s assistant setting, or a provider's model: Claude Code's aliases, Codex's model cache (`~/.codex/models_cache.json`), and `opencode models`. Only providers TAKT can run the role on are listed (manager: claude / codex / opencode; director: claude / opencode).
- **Reasoning effort**: the values the chosen provider (and, for Codex, the chosen model) takes.

TAKT's conversation overrides carry only a provider and a model, so the effort is saved to TAKT's `runtime.yaml` in a profile of this package's own (`t3-manager` / `t3-director`) that the role's assistant target points at:

- manager: `~/.takt/runtime.yaml` (TAKT has no manager-only setting, so this also applies to `takt`'s conversation mode)
- director: `~/.takt/.takt/runtime.yaml`

Choosing "Default" puts the previous assistant target back.

## Claude account

When the manager or director runs on Claude (claude / claude-sdk) and more than one Claude Code account is signed in, a **Claude account** option appears. TAKT has no account setting of its own: Claude Code takes the account from `CLAUDE_CONFIG_DIR` (or `~/.claude`) in the daemon's environment. Choosing an account:

- copies `lib/claude-launcher.mjs` to `~/.takt-acp-t3/claude-account/claude.mjs` and writes the account to `state.json` beside it;
- points `claude_cli_path` in `~/.takt/config.yaml` at that launcher (comments and layout kept, a `.bak.<time>` copy made). TAKT then starts Claude Code through the launcher, which sets `CLAUDE_CONFIG_DIR` and runs the real Claude Code (the previous `claude_cli_path`, or TAKT's managed `claude-sdk`).

The launcher reads `state.json` on every start, so a later switch applies from the next message without restarting the daemon. (The first switch edits `config.yaml`; managers read it every turn, other parts of TAKT may need a daemon restart.) Claude Code keeps conversations per account, so when TAKT resumes one that the other account holds, the launcher copies its newest copy over first and the conversation keeps its context.

The setting is TAKT-wide: everything TAKT runs on its Claude provider uses the account. "TAKT's default" puts the previous `claude_cli_path` back. TAKT's `claude-headless` / `claude-terminal` providers run `claude_cli_path` directly, which cannot start a `.mjs` file on Windows; do not use them while an account is chosen.

Accounts are found in `~/.takt-acp-t3/claude-accounts.json` (`[{ "name": "Work", "configDir": "C:/path" }]`, `configDir` empty for Claude Code's default), `~/.claude-accounts/<name>/`, T3 Code's Claude instances (their home path), and Claude Code's default. Each must be signed in; the same account in two folders is listed once (the first folder found).

## Status and replies outside a message

The manager and director agents show what is going on as status lines in the thread:

- while the agent starts or connects to the TAKT daemon (the first message, or after the connection dropped);
- while the manager handles your message: waiting behind other work (a patrol, a message from the TUI), then what it is doing (TAKT's own status: thinking, writing the reply, a tool), then how long it took.

The manager also replies with no message from the thread: patrols, task results, messages typed in the TUI or Slack, questions for you. A client that says so in `initialize` (`clientCapabilities._meta.t3code.unpromptedReplies: true`, answered the same in `agentCapabilities._meta`) gets these as they come, with a status line while the manager works; T3 Code builds with that support wake the thread for them. Other clients get them with the next message. Questions and goal proposals that come this way are announced; send `/questions` or `/proposal` to answer them in a form.

## Windows: "Conversation save rejected: storage"

The TAKT daemon saves a conversation by renaming a temporary file over it, and reads it for snapshots without waiting for saves. On Windows the rename fails (EPERM) when a read has the file open at that moment, and the turn ends with `Conversation save rejected: storage`. To make this rarer, the manager and director agents read the snapshot every 5 seconds instead of every second while a turn runs, and a turn that failed this way before it produced anything (nothing saved, no provider run) is sent again, up to twice.

## Requirements

- Node.js 22 or later
- TAKT installed (`takt` and `takt-acp` on `PATH`, or `TAKT_ROOT` set to the package directory)
- The TAKT daemon for the manager and director (they start it when needed)

## Register in T3 Code

Add ACP provider instances in `~/.t3/userdata/settings.json` (`providerInstances`):

```json
"takt": {
  "driver": "acpRegistry",
  "displayName": "TAKT",
  "enabled": true,
  "config": { "source": "local", "commandPath": "node", "commandArgs": ["/path/to/takt-acp-t3/bin/takt-acp-t3"] }
},
"taktManager": {
  "driver": "acpRegistry",
  "displayName": "TAKT Manager",
  "enabled": true,
  "config": { "source": "local", "commandPath": "node", "commandArgs": ["/path/to/takt-acp-t3/bin/takt-manager-acp-t3"] }
}
```

On Windows use the full path of `node.exe` for `commandPath`.

## Environment

| Variable | Meaning |
| --- | --- |
| `TAKT_ROOT` | TAKT package directory (default: found from `takt-acp` / `takt` on `PATH`, including mise shims) |
| `TAKT_ACP_T3_HOME` | Where sessions and settings are saved (default: `~/.takt-acp-t3`) |
| `TAKT_ACP_T3_LANG` | Display language, `ja` or `en` (default: `lang.json` in the home above, then the locale) |
| `TAKT_ACP_T3_TRACE` | File to append every client message to (debugging) |
| `TAKT_CONFIG_DIR` | TAKT's global directory (default: `~/.takt`) |

## Self-check

```sh
takt-acp-t3 --self-check
takt-manager-acp-t3 --self-check
takt-director-acp-t3 --self-check
```

Each prints one JSON line saying whether the TAKT internals it uses loaded, and exits 0 when they did.

## Test

```sh
npm install
npm test
```

## License

MIT
