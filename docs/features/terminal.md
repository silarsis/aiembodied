# Terminal

Status: In Progress (phase 2: presets and the Terminal page).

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
  approvals), `ipc.ts` (the Terminal page's channels), `setup.ts` (what `main.ts` calls). The page is
  `app/renderer/src/settings/terminal-settings.tsx`.
- Settings live in `preferences.json` under `terminal` (`enabled`, `places`, `characters`, each character with a
  `preset`); types are in `shared/terminal/types.ts`. The Terminal page edits them (see below). `ConfigManager.getTerminal()` reads them, and seeds them on the first run.
  `TERMINAL_ENABLED=0` forces the terminal off.
- The daemon token is the secret `MIRAGE_AUTH_TOKEN` (made on first use, 32 random bytes). `MIRAGE_URL` moves the
  daemon (default `http://127.0.0.1:8765`). Off Windows the app only uses a daemon that is already running, with the
  token from `MIRAGE_TOKEN` or the secret.
- On Windows `TerminalService` runs `start.ps1` hidden (like the vision server) when nothing answers, or when the
  places differ from the ones the running container was started with (`<userData>/mirage/places.sig`), or when a
  reused container refuses the token with 401 (a dev run keeps the token in memory only, so each run makes a new
  one). After a relaunch it waits for the old container to stop answering before waiting for the new one. Each place is bound at
  `/places/<name>/<last part of its mount path>`, because Mirage 0.1.0 lists a disk root's folder name beside the
  mount in `ls` of the parent (`ls /home` showed `echo home-echo`). It writes
  `<userData>/logs/mirage.pid`, so `ServerManager` stops the container when the app quits. Then it creates the
  workspace: one that already exists is deleted and made again with the current settings, and a stopped one is started.
  Failing to start is logged and the tool says the terminal is not available.
- Tool calls are recorded like any other tool call (`onToolResult` to the memory engine and the switchboard mirror),
  and the terminal also logs its own lines (see Debugging).

## What an avatar sees

| Place           | Where                | Access                                       |
| --------------- | -------------------- | -------------------------------------------- |
| `home-echo`     | `/home/echo`         | read and write; the session starts here      |
| `shared`        | `/shared`            | read and write; every character can write it |
| `repo-docs`     | `/repo/docs`         | read-only                                    |
| `repo-main-src` | `/repo/app-main-src` | read-only                                    |
| (scratch)       | `/scratch`           | in memory, lost on a restart                 |

Each character has a profile `avatar-<id>` built from its preset (below): its start folder is the first writable place named `home-*` it has (else
`/scratch`), places it does not have are hidden, `MIRAGE_*` variables read as unset and at most 8 processes run. The
workspace's default profile `nobody` allows no command, so a session with no character profile can run nothing. Output
is cut at about 200 lines or 16 KB a command, a line may run 60 s, and the tool cuts what it returns at 16,000
characters.

## Decisions

- **Deletes and pushes are approved on the card only, never by voice.** `rm`, `rmdir`, `unlink`, `find -delete`,
  `git push` and `gh` are `ask` in the profile (a command run by `find -exec`, `xargs`, `sh -c` or `eval` is judged as
  itself, so `find -exec rm` asks too). Mirage judges the whole line before running any of it and answers with an ask. The tool
  stores `{ask id, avatar, command}` under a random key, asks the `ApprovalBroker` for a card-only approval, and tells the
  model to wait. On approval the broker runs the tool with that key (and no avatar context): the tool answers the ask
  `allow` and runs the line again, once. An unknown key is an error, so a model cannot approve its own delete. A
  declined or expired approval answers the ask `deny`.
- **No network**: `network: false`, and `curl` and `wget` are denied. **No real host programs**: `git` does not run at
  all today; its `push` rule is there for when Mirage gains it.
- **Python** runs in Mirage's in-process Monty runtime (`machines.py`), and only from a mount in `exec` mode, so
  writable places are mounted `exec` and read-only ones `read`.
- **Desktop only**: satellites and phones never get the terminal; its IPC channels are on the never-on-a-satellite list.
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

## Debugging

Every terminal log line has `component: terminal` and a message starting `Terminal: `, so the central diagnostics store
has the whole story ([diagnostics-for-agents.md](diagnostics-for-agents.md)):

- `snapshot?component=terminal` for everything recent; `snapshot?problems=true&component=terminal` for warnings and
  errors only. Through the MCP adapter, `diagnostics_snapshot` with `component: "terminal"`.
- Each command is one line (`avatarId`, `command` cut at 200 characters, `durationMs`, `isError`, `outputChars`,
  `commandOutcome`, and `outcome` in the store's words: `succeeded`, `failed` or `waiting`; the store drops a record
  whose `outcome` is any other word). **What the command printed is under `output`** (the first 2000 characters), which is content: it is
  stored only while content capture is on in the Recording panel.

| Message                                                   | Level | Meaning                                                                                                                                                        |
| --------------------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Terminal: start requested`                               | info  | A start began (`url`, `platform`, `places`).                                                                                                                   |
| `Terminal: container reused`                              | info  | A daemon with the same places was already running.                                                                                                             |
| `Terminal: launching the container`                       | info  | `start.ps1` was started; `reason` is `not running`, `places changed`, `restart requested` or `token refused`, with its `script`, `logFile` and `errorLogFile`. |
| `Terminal: daemon answered`                               | info  | The daemon came up; `waitedMs` is how long it took.                                                                                                            |
| `Terminal: workspace ready`                               | info  | The workspace exists; `replaced` (an old one was deleted first) and `started` (a stopped one was started).                                                     |
| `Terminal: ready`                                         | info  | Start finished (`places`, `durationMs`).                                                                                                                       |
| `Terminal: could not start`                               | error | Start failed: `error`, and `status` and `code` when Mirage answered with an error. The tool says the terminal is not available.                                |
| `Terminal: restarting after the daemon stopped answering` | warn  | A call found the daemon gone (or an earlier start had failed); `cause` says why.                                                                               |
| `Terminal: command ran`                                   | info  | Mirage ran the line. `commandOutcome: ran`.                                                                                                                    |
| `Terminal: command returned an error`                     | warn  | Mirage ran it and reported an error (`commandOutcome: error`).                                                                                                 |
| `Terminal: command held for approval`                     | info  | Mirage held a delete or push (`commandOutcome: ask`, with `askId` and `reason`); a card is waiting.                                                            |
| `Terminal: command failed`                                | warn  | The call threw (`commandOutcome: failed`, `error`, and `status`/`code` from Mirage).                                                                           |
| `Terminal: command not run, the terminal is unavailable`  | warn  | `commandOutcome: unavailable`; `error` has the reason.                                                                                                         |
| `Terminal: command refused, the avatar has no terminal`   | warn  | `commandOutcome: refused`.                                                                                                                                     |
| `Terminal: ask not approved`                              | info  | The card was declined or timed out (`askId`, `avatarId`, `decision`).                                                                                          |
| `Terminal: unknown approval key refused`                  | warn  | An approval key nobody issued; a model tried to approve by itself.                                                                                             |

A command run again after Kevin approved it logs the same line as any run, with `approved: true` and the `askId`.

The container has its own log: `wslc logs aiembodied-mirage` (Docker: `docker logs aiembodied-mirage`). The start script's
output is `<userData>/logs/mirage.log` and `mirage.err.log`; the `launching the container` line gives their paths. The
token is never logged.

**Restart.** `ServerManager` stops the container when the app hibernates, suspends or quits, and the daemon can die. A
call that fails because nothing answers at the daemon's address (not an HTTP error from Mirage), or finds the terminal
not ready because an earlier start failed, runs the start again once, then retries the command once. Concurrent calls
share that one restart. If it still fails the tool answers that the terminal is not available. An HTTP error from Mirage
(a 404, a 500) never restarts anything. A start still running from app launch is not interrupted: calls meanwhile say
the terminal is still starting.

## Presets

Each character with a terminal has a preset; a character with no entry has no terminal ("Off"). A saved config with no
preset reads as `helper`.

| Preset    | Commands                                                                                                                               |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `look`    | Only `ls cat head tail grep find wc jq sort uniq cut tree stat file diff pwd echo date`; the rest denied.                              |
| `helper`  | Every built-in command; asks before deleting (`rm`, `rmdir`, `unlink`, `find -delete`), `git push` and `gh`; `curl` and `wget` denied. |
| `trusted` | Every built-in command; asks only before deleting; `curl` and `wget` denied.                                                           |

The command list does not make `look` read-only on its own: in Mirage 0.1.0 `echo x > file`, `sort -o file` and
`find -delete` write through a writable mount without any command being denied. So a `look` profile also weakens every
writable place the character sees to a read-only mount (`profile.mounts.<path>.mode: read`); then those fail with
"Read-only file system" (tested against the real daemon). `/scratch` stays writable, it is memory only. `touch`, `tee`
and `python3` are denied by the command list.

## The Terminal page

Models and servers, Setup, Terminal (`settings/terminal-settings.tsx`). Every change saves at once.

- **Service**: on/off, the state (off, starting, running, not available and why), Restart, the start script's log path.
- **Places**: mount path, folder, read or write, remove, add. Changing places restarts the terminal when saved
  (`places.sig` differs, so the container is launched again).
- **Characters**: one card per avatar with its preset and the places it can see. Off to a preset on an avatar with no
  terminal gives it a home folder `<Documents>/aiembodied-terminal/home/<id>` at `/home/<id>`, the Helper preset and
  `shared` (`terminal:add-character`).
- **Try it** runs a command as a character through the same tool an avatar calls, so asks still go to the approval
  card. **Recent commands** are the last 30 `Terminal: command ...` lines from the diagnostics store.

IPC (`terminal/ipc.ts`, bridge `terminal`, never run on a satellite): `terminal:get` (config, status, avatars, home
base), `terminal:set`, `terminal:add-character`, `terminal:restart`, `terminal:try`, `terminal:recent`,
`terminal:pick-folder`. A save calls `TerminalService.apply()`: nothing while the terminal is off (the container is
left; the app stops it on quit), otherwise the start runs again (single flight, like `recover`) so new places and
profiles take effect. Restart relaunches the container even when the places are the same (`reason: restart requested`).
The tool is registered even while the terminal is off (it is offered to nobody then), so turning it on needs no restart
of the app.

## Not yet

Service mounts and a room station. `TERMINAL_ENABLED=0` still forces the terminal off, and the page then shows it off.
