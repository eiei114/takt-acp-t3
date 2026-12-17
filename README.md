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
