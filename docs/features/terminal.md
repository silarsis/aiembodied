# Terminal

Status: In Progress (phase 1: Echo, no settings page).

An avatar can use a virtual terminal: a bash shell where it reads and writes its own files, reads parts of this
repository, and runs small Python scripts. It is [Mirage](https://github.com/strukto-ai/mirage) (`mirage-ai`, a virtual
bash for agents), which runs in a container on bija and serves HTTP on `127.0.0.1:8765`. There are no real host
programs and no network: every command is Mirage's own.

## How it fits

```
voice model ─ terminal tool ─► TerminalService ─► Mirage daemon (wslc container, :8765)
 (notify)     tool.ts           terminal-service.ts   one workspace "aiembodied"
     │                                                  disk mounts of the places, /scratch in RAM
     └─ ask? ─► ApprovalBroker (card only) ─ approve ─► answer the ask, run the line again
```

- `services/mirage/` holds the start script (`scripts/start.ps1`), the README and a test that runs the workspace
  config against a real daemon.
- `app/main/src/terminal/` is the feature: `config.ts` (settings and first-run seed), `workspace.ts` (the Mirage
  config), `client.ts` (HTTP), `terminal-service.ts` (token, container, workspace), `tool.ts` (the tool and its
  approvals), `setup.ts` (what `main.ts` calls).
- Settings live in `preferences.json` under `terminal` (`enabled`, `places`, `characters`); types are in
  `shared/terminal/types.ts`. `ConfigManager.getTerminal()` reads them, and seeds them on the first run.
  `TERMINAL_ENABLED=0` forces the terminal off.
- The daemon token is the secret `MIRAGE_AUTH_TOKEN` (made on first use, 32 random bytes). `MIRAGE_URL` moves the
  daemon (default `http://127.0.0.1:8765`). Off Windows the app only uses a daemon that is already running, with the
  token from `MIRAGE_TOKEN` or the secret.
- On Windows `TerminalService` runs `start.ps1` hidden (like the vision server) when nothing answers, or when the
  places differ from the ones the running container was started with (`<userData>/mirage/places.sig`). It writes
  `<userData>/logs/mirage.pid`, so `ServerManager` stops the container when the app quits. Then it creates the
  workspace: an identical one is kept, a different one is deleted and made again, a stopped one is started.
  Failing to start is logged and the tool says the terminal is not available.
- Tool calls are recorded like any other tool call (`onToolResult` to the memory engine and the switchboard mirror),
  so nothing terminal-specific is logged.

## What an avatar sees

| Place | Where | Access |
| --- | --- | --- |
| `home-echo` | `/home/echo` | read and write; the session starts here |
| `shared` | `/shared` | read and write; every character can write it |
| `repo-docs` | `/repo/docs` | read-only |
| `repo-main-src` | `/repo/app-main-src` | read-only |
| (scratch) | `/scratch` | in memory, lost on a restart |

Each character has a profile `avatar-<id>`: its start folder is the first writable place named `home-*` it has (else
`/scratch`), places it does not have are hidden, `MIRAGE_*` variables read as unset and at most 8 processes run. The
workspace's default profile `nobody` allows no command, so a session with no character profile can run nothing. Output
is cut at about 200 lines or 16 KB a command, a line may run 60 s, and the tool cuts what it returns at 16,000
characters.

## Decisions

- **Deletes and pushes are approved on the card only, never by voice.** `rm`, `rmdir`, `unlink`, `git push` and `gh`
  are `ask` in the profile. Mirage judges the whole line before running any of it and answers with an ask. The tool
  stores `{ask id, avatar, command}` under a random key, asks the `ApprovalBroker` for a card-only approval, and tells the
  model to wait. On approval the broker runs the tool with that key (and no avatar context): the tool answers the ask
  `allow` and runs the line again, once. An unknown key is an error, so a model cannot approve its own delete. A
  declined or expired approval answers the ask `deny`.
- **No network**: `network: false`, and `curl` and `wget` are denied. **No real host programs**: `git` does not run at
  all today; its `push` rule is there for when Mirage gains it.
- **Python** runs in Mirage's in-process Monty runtime (`machines.py`), and only from a mount in `exec` mode, so
  writable places are mounted `exec` and read-only ones `read`.
- **Desktop only**: satellites and phones never get the terminal; there is no IPC and no bridge channel.
- **Mirage runs in a wslc container** (Docker as fallback), as SearXNG does.
- The tool is `notify` level with `offeredTo`, so only configured characters are offered it (local voice and agent
  time check `RegisteredTool.offeredTo`); the tool also refuses any other avatar itself.

## Limits

- Mirage's file layer is about 20 times slower than raw files, and a walk (`find`, `grep -r`) stops at 10,000 files, so
  mount narrow folders only.
- A file's BOM and CRLF line endings come back as they are.
- The delete ask covers the `rm`, `rmdir` and `unlink` commands only. A character can still lose a file in its writable
  places another way (`> file`, `mv`, `sed -i`, a Python script). Read-only places can't be changed at all: they are
  mounted `:ro` in the container as well as `read` in Mirage.
- The first container start takes about 15 s (it installs Mirage), a restart about 3 s.

## Not in phase 1

A Terminal settings page, per-character presets, service mounts and a room station. Until then the places are edited in
`preferences.json`.
