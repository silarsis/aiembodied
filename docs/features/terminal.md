# Terminal

Status: In Progress (phase 3: GitHub, a read-only Google Drive, the agent's Gmail mailbox and its Discord bot, all through a 1Password vault).

An avatar can use a virtual terminal: a bash shell where it reads and writes its own files, reads parts of this
repository, runs small Python scripts and, for characters Kevin allows, uses GitHub, Google Drive, the agent's Gmail or its Discord bot. It is [Mirage](https://github.com/strukto-ai/mirage) (`mirage-ai`, a virtual
bash for agents), which runs in a container on bija and serves HTTP on `127.0.0.1:8765`. There are no real host
programs: every command is Mirage's own. There is no network except GitHub, Google Drive, Gmail and Discord for characters given those systems (see Systems).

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
- Settings live in `preferences.json` under `terminal` (`enabled`, `places`, `vault`, `systems`, `characters`, each character with a
  `preset` and its `systems`); types are in `shared/terminal/types.ts`. The Terminal page edits them (see below). `ConfigManager.getTerminal()` reads them, and seeds them on the first run.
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
`/scratch`), places it does not have are hidden, `MIRAGE_*` and `OP_*` variables read as unset and at most 8 processes run. The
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
- **No network** unless a system is in play: `network: false`, and `curl` and `wget` are always denied. **No real host programs**: `git` does not run at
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
- **Systems**: the vault name, whether the 1Password token was found, and per system its item, field and
  repositories (see Systems below). Saving restarts the terminal.
- **Characters**: one card per avatar with its preset, the places it can see and the systems it uses. Off to a preset on an avatar with no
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

## Systems and the vault

A system is an outside service a character can use: `github`, `gdrive`, `gmail` or `discord` (see Google Drive, Gmail and Discord below). Its credential lives in a 1Password
vault (`terminal.vault`, default `bot`: Kevin's vault of credentials set up for agent use) as the field `field` (default `credential`) of the item `item`. Only the items named in the terminal config are ever fetched. Access
is a per-character toggle, like places (`TerminalCharacter.systems`).

- **The token.** Mirage reads the vault with a read-only 1Password service account. Its token is
  `OP_SERVICE_ACCOUNT_TOKEN` in the repo's `.env` (loaded into `process.env`). `start.ps1` copies it into the
  container's env file when set, so only the daemon has it; the app never passes it on a command line or logs it.
  `TerminalService` knows only whether it is set (`TerminalView.vaultToken`, shown on the page). Setting it
  relaunches the container: `places.sig` holds the fact `vault token set: yes/no`, never a hash of the token.
- **Pointers only.** The workspace config holds `op://` pointers, `{ from: 'op', ref: 'op://<vault>/<item>', key: <field> }`
  (with `secrets: { op: { source: '1password' } }`), in the `token` of each github mount and of `clis.gh`. The daemon
  resolves them when the workspace is created and uses the value for the avatar. No profile has an `env` (a test
  checks this), and `OP_*` is hidden in every profile. If a pointer can't be resolved (bad token, missing item),
  the create fails and the terminal is `unavailable` with Mirage's masked message (`... cannot fetch from op`).
- **Output backstop.** Mirage's `gh auth status` masks only the tail of a fine-grained token, so its `github_pat_<id>`
  prefix reached Echo on bija. The tool replaces anything shaped like a GitHub, 1Password service account, Google
  OAuth or Discord bot token with `[credential hidden]` before the output reaches the model or the log.
- **What is mounted.** Only while the token is set and some character has the system: each repo is a read-only
  `vfs: github` mount at its `mountPath` (`/repos/<repo>`), and `gh` is installed in-process (`clis.gh`, `machine:
  in_process`). With two github systems the first one's token drives `gh` (one `gh` for now); repos of both
  are mounted. There is no `git` command.
- **Network.** `network: { allowed_domains: ['api.github.com', 'github.com'] }` (`github.com` is for `gh repo
  clone`; raw and codeload hosts are only used without a token). A profile's network only narrows the workspace's,
  so a character without GitHub gets `network: false`. The 1Password SDK is a native library and its calls do not
  go through Mirage's network rule, so no 1Password host is listed.
- **Writes ask.** Mirage's command tree can't address "writes", so the profile allows the read leaves of `gh` and
  everything else gets the `*` rule: `ask` ("GitHub changes need Kevin's OK", approved on the card only) or, for
  a `look` character, `deny`. `gh api` reads only with a plain GET: `-X`/`--method` other than `GET`, and `-f`,
  `-F` and `--input` (which make gh POST), ask. A character without the system has `gh` denied and its repo
  mounts hidden.
- **Logging.** A command line's log record gets `systems` (names of the character's granted systems the line
  touched: `gh` as a word, or a path under a repo mount) when there are any; it shows in Recent commands.
- **Setting up.** Use the vault `bot`, add an API Credential item `GitHub` whose `credential` field is a GitHub
  token, and a read-only service account on that vault; put its token in `.env` as `OP_SERVICE_ACCOUNT_TOKEN`,
  restart the app, then Add GitHub and its repos on the Terminal page and tick it on a character.
  `services/mirage/tests/test_github.py` runs the config against a real daemon with a stub for 1Password and
  checks that neither the fake GitHub token nor the fake service token reaches any command or file.

### Google Drive

A `gdrive` system is `{ name, kind: 'gdrive', item, mountPath, folderId? }`: a read-only mount of a Google Drive
(`mountPath` defaults to `/drive`; `folderId` makes a Drive folder the root instead of My Drive, `[A-Za-z0-9_-]`).
`TerminalSystem` is a union on `kind`, so the github fields (`field`, `repos`) and these stay apart. The mount path
may not clash with a place, a repository or another system.

- **Credentials.** The 1Password item `item` (default "Google Drive Pippina") holds the fields `client_id`,
  `client_secret` and `refresh_token`. The mount is `{ vfs: 'gdrive', mode: 'read', config: { client_id,
  client_secret, refresh_token, folder_id? } }`, each credential a pointer `{ from: 'op', ref: 'op://<vault>/<item>',
  key: <field> }`. Mirage resolves pointers over the whole raw mount config before it builds `GoogleConfig`, so even
  the plain-`str` `client_id` takes one; no value is in the config, a profile or a log.
- **Network.** The mount reads through `oauth2.googleapis.com` (token refresh), `www.googleapis.com` (Drive) and
  `docs.googleapis.com`, `sheets.googleapis.com` and `slides.googleapis.com` (a Google Doc, Sheet or Slide is
  rendered to JSON through its own API). Mirage applies the allow list to the mount's own requests, so all five are
  needed; there is no upload host. The workspace's list is the union over the systems in use, and a profile's is the
  union over the systems that character has (`false` with none). A character without the system has the path in
  `paths.hide`.
- **No writes.** The mount is `mode: 'read'` and no profile adds a writable mount at it, so `cp`, `mv`, `mkdir`,
  `touch`, `>` and `tee` under it fail with "Read-only file system" and `rm` is held as an ask that still fails once
  approved. `gh` is installed only when a github system is in use.
- **Getting the refresh token.** Run `uv run --with onepassword-sdk python services/mirage/scripts/google_consent.py --service drive`
  on bija (it needs `OP_SERVICE_ACCOUNT_TOKEN` and a service account that may write to the vault, see its docstring).
  It opens Google's consent page for the read-only Drive scope, catches the answer on the OAuth client's localhost
  redirect and saves the item. Nothing is printed or written to disk. If the OAuth app is in Testing, Google expires
  the refresh token after 7 days: run the script again (it makes a new item) or publish the app.
- **Tests.** `services/mirage/tests/test_gdrive.py` runs `workspace-gdrive.json` against a real daemon, with the fake
  1Password and a small HTTP stub for Google reached through the mount's `api_base` (the test adds `127.0.0.1` to the
  allow lists). It reads a folder and a file, checks the stub got the three fake credentials in the token refresh,
  and that none of the five fake values (these and the GitHub and service tokens) reaches any command output, error
  (including a refused token refresh) or MIRAGE_HOME file, that every write fails without reaching the stub, and that
  Bob, without the system, cannot see `/drive`.

### Gmail

A `gmail` system is `{ name, kind: 'gmail', item, mountPath }`: the agent account's mailbox
(pippina@littlejohn.id.au), read through a read-only mount and the `gws` command (`mountPath` defaults to `/mail`).
The mount path may not clash with a place, a repository or another system.

- **Credentials.** The 1Password item `item` (default "Gmail Pippina") holds `client_id`, `client_secret` and
  `refresh_token`, as the consent script saves them. The mount is `{ vfs: 'gmail', mode: 'read', config: { client_id,
  client_secret, refresh_token } }` and `clis.gws` (`machine: in_process`) takes the same three; each is a pointer
  `{ from: 'op', ref: 'op://<vault>/<item>', key: <field> }` that the daemon resolves, as for Drive. `gws` is
  installed only while some character has a Gmail system; with two, the first one's item drives it.
- **What an avatar sees.** `<label>/<yyyy-mm-dd>/<subject>__<id>.gmail.json` under the mount, plus a folder of
  attachments beside a message that has them; `cat` shows the message as JSON. `gws gmail triage [--query --max]` lists
  summaries, `gws gmail read --id` fetches one message, and `gws gmail users <group> <method> --params '{...}'` reaches
  the raw API.
- **Network.** `oauth2.googleapis.com` (token refresh) and `gmail.googleapis.com`, unioned with the other systems'
  hosts like all the others: the workspace's list is the union over the systems in use, a profile's the union over that
  character's systems (`false` with none). A character without the system has the path hidden and `gws` denied.
- **Reads run, mail leaving the house asks.** In the profile of a character with Gmail, `gws gmail read`, `gws gmail
  triage` and the GET leaves of Mirage 0.1.0 (`users messages list`, `get` and `attachments get`, `users labels list`,
  `users drafts list` and `get`) are allowed. Every other `gws gmail` leaf (`send`, `reply`, `reply-all`, `forward`,
  `users messages send` and `trash`, `users drafts create`, `update`, `delete` and `send`, and any leaf a later Mirage
  adds) is `ask` ("Email from pippina needs Kevin's OK") in every preset that has the system, `trusted` included; for
  `look` they are `deny`. The `gws` rules are built with the same helper as the `gh` ones (`readNode`). All other
  `gws` services (drive, docs, sheets, slides, calendar, forms) are denied to everyone, and `gws` can only be pointed
  at the one mailbox.
- **The approval card.** An ask goes through the same card-only approval as a delete or a `gh` change. The card shows
  the command line, which for a `gws` line is cut at 2,000 characters instead of 80, so Kevin reads the recipient,
  subject and body he is approving. Approving answers the ask once and runs that one line again; an email to a
  different address or with a different body is a different ask.
- **No writes to the mount.** It is `mode: 'read'`, so `cp`, `mv`, `mkdir`, `touch`, `>` and `tee` under it fail.
- **Logging.** `systems` on a log record names the Gmail system when the line has `gws` as a word or a path under its
  mount. Output is scrubbed of Google access and refresh token shapes (`ya29.`, `1//`) like all output.
- **Setting up.** Enable the Gmail API in the Google Cloud project of the OAuth client (project 697048008531). On
  bija run `uv run --with onepassword-sdk python services/mirage/scripts/google_consent.py --service gmail`: it asks for
  `gmail.readonly` and `gmail.send`, checks both were granted and that the grant is for the agent account (Gmail
  `users/me/profile`), and saves the item "Gmail Pippina". Then Add Gmail on the Terminal page and tick it on a
  character. As for Drive, a refresh token of an OAuth app in Testing expires after 7 days.
- **Tests.** `services/mirage/tests/test_gmail.py` runs `workspace-gmail.json` against a real daemon, with the fake
  1Password and a Google stub reached through the `api_base` of the mount and of `gws`. It lists and reads a message
  through the mount and through `gws gmail triage` and `read`, checks the stub got the three fake credentials in the
  token refresh and that none reaches any output, error or MIRAGE_HOME file, that writes under the mount fail without
  reaching the stub, that `gws gmail send` and the other changing leaves are held (helper, trusted) or denied (look)
  and never reach the stub, that approving one email does not approve another, that the other `gws` services are
  denied, and that a character without the system sees neither `/mail` nor `gws`.

### Discord

A `discord` system is `{ name, kind: 'discord', item, field, mountPath }`: the Discord bot account (pippina-bot),
seen through a read-only mount and used with the `discord` command (`mountPath` defaults to `/discord`). The mount path
may not clash with a place, a repository or another system.

- **Credentials.** The 1Password item `item` (default "Pippina Discord Token", an API Credential) holds the bot token
  in `field` (default `credential`). The mount is `{ vfs: 'discord', mode: 'read', config: { token } }` and
  `clis.discord` (`machine: in_process`) takes the same `token`, a pointer `{ from: 'op', ref: 'op://<vault>/<item>',
  key: <field> }` that the daemon resolves. Mirage sends it as `Authorization: Bot <token>`. `discord` is installed only
  while some character has a Discord system; with two, the first one's item drives it.
- **What an avatar sees.** `<guild>__<id>/channels/<channel>__<id>/<yyyy-mm-dd>/chat.jsonl` (one message per line) and
  `files/` for attachments, plus `<guild>__<id>/members/`. `discord read --channel <id> [--limit]` gives the latest
  messages, and `reactions`, `list-pins`, `search --guild --query`, `members --guild` and `server-info --guild` read
  the rest. Ids are in the directory names.
- **Network.** `discord.com` (the REST API), and `cdn.discordapp.com` and `media.discordapp.net`, where the mount
  downloads attachments from (`url` and `proxy_url`). Unioned with the other systems' hosts like all the others; a
  character without the system has the path hidden and `discord` denied.
- **Free, ask, deny.** The mount is `mode: 'read'`, so `cp`, `mv`, `mkdir`, `touch`, `>` and `tee` under it fail. In
  the profile of a character with Discord (helper and trusted): the reads (`read`, `reactions`, `list-pins`, `search`,
  `members`, `server-info`) and, because Kevin chose that avatars post and react freely as pippina-bot, `send`,
  `react`, `thread-create` and `poll` are allowed. Everything else is `ask` ("Editing or deleting a Discord message
  needs Kevin's OK", card only): `edit`, `delete`, `pin-message`, `unpin-message` and any subcommand a later Mirage
  adds. A `look` character gets only the reads; everything else is denied. The rules are built with the same
  `readNode` helper as `gh` and `gws`. `discord send --file` attaches a file from the character's own places.
- **The approval card.** Like `gws`, a `discord` line is shown cut at 2,000 characters instead of 80, so an edit shows
  its new text. Approving answers that ask once and runs the line again.
- **Logging.** `systems` on a log record names the Discord system when the line has `discord` as a word or a path under
  its mount. Output is scrubbed of Discord bot token shapes (three base64url parts split by dots) like all output.
- **Setting up.** The vault item "Pippina Discord Token" holds the bot token. The bot only sees servers it has been
  invited to: pippina-bot is currently in urbanmenagerie, so that is the only guild under `/discord`; invite it to
  another server (and give it the channel permissions) to show that one. Then Add Discord on the Terminal page and tick
  it on a character.
- **Tests.** `services/mirage/tests/test_discord.py` runs `workspace-discord.json` against a real daemon, with the fake
  1Password and a Discord stub reached through the `base_url` of the mount and of `discord`. It lists a channel and
  reads its messages through the mount and `discord read`, checks the stub got the fake token as `Bot <token>` and that
  it reaches no output, error or MIRAGE_HOME file, that writes under the mount fail, that `send`, `react`,
  `thread-create` and `poll` reach the stub for helper and trusted, that `edit`, `delete` and the pins are held and
  never reach the stub (an approved delete reaches it once, for that message only), that a look character can only
  read, and that a character without the system sees neither `/discord` nor `discord`.

### Sessions after a rebuild

Mirage keeps workspaces and their sessions in its state volume. After the container restarted, creating the
workspace again (even after a delete) brought back the old sessions, and a session keeps the profile rules it was
made with, so Echo kept the rules of an older config. `TerminalService.generation()` counts the successful builds
of the workspace; the tool starts each avatar's first line in a generation with `MirageClient.freshSession`
(`DELETE /v1/workspaces/{id}/sessions/{session}`, a 404 is fine, then create) and remembers it, so later lines
reuse the session. Lines that arrive together share one start. `services/mirage/tests/test_stale_session.py`
reproduces the stale case against a real daemon (restart on the same `MIRAGE_HOME`, then create the workspace again)
and checks that delete and create give the new rules. A rebuild therefore resets a character's shell (its
working folder and scratch files).

## Not yet

More than one `gh` identity, and a room station. `TERMINAL_ENABLED=0` still forces the terminal off, and the page then shows it off.
