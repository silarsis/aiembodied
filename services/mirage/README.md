# Mirage (the avatars' terminal)

[Mirage](https://github.com/strukto-ai/mirage) (`mirage-ai` 0.1.0) is a virtual bash for agents: mounts, per-session
profiles with allow, ask and deny rules, an asks ledger and an HTTP daemon. The avatars' `terminal` tool runs lines in
it. See [docs/features/terminal.md](../../docs/features/terminal.md) for how the app uses it. This folder has the
container start script and the tests of the workspace config the app builds.

- Port: **8765** (bound to `127.0.0.1`), API `/v1/...`, bearer token.
- Runs in a container: `ghcr.io/astral-sh/uv:python3.12-bookworm-slim` with `uv run --with "mirage-ai[monty,1password]==0.1.0"
  uvicorn mirage.server.daemon:app --host 0.0.0.0 --port 8765`. wslc is used when installed, else Docker.
- The app starts it itself on Windows. By hand:

```powershell
$env:MIRAGE_AUTH_TOKEN = '<token>'
.\services\mirage\scripts\start.ps1 -PlacesFile "$env:APPDATA\aiembodied\mirage\places.json"
```

## start.ps1

| Parameter | Default | Meaning |
| --- | --- | --- |
| `-PlacesFile` | (required) | JSON array `[{"name": "home-echo", "hostPath": "C:\\...", "containerPath": "/places/home-echo/echo", "readOnly": false}]`; each place is mounted at its `containerPath` (`:ro` when read-only), which ends in the same name as the place's mount path because Mirage 0.1.0 shows a disk root's folder name in `ls` of the mount's parent. Names are `^[a-z0-9-]+$`. A missing writable folder is created; a missing read-only one is an error. |
| `-Port` | `8765` | Host port, published on `127.0.0.1` only |
| `-Name` | `aiembodied-mirage` | Container name (the old one is removed first) |
| `-Image` | `ghcr.io/astral-sh/uv:python3.12-bookworm-slim` | |
| `-MirageVersion` | `0.1.0` | The `mirage-ai` version `uv run` installs |
| `-Runtime` | `auto` (env `MIRAGE_RUNTIME`) | `auto`, `wslc` or `docker` |

Environment: `MIRAGE_AUTH_TOKEN` (required, the daemon token; passed in through a temporary env file that is deleted
afterwards), `MIRAGE_RUNTIME`, and `OP_SERVICE_ACCOUNT_TOKEN` (optional, a read-only 1Password service account; goes in
the same env file, and lets the daemon resolve the `op://` pointers of GitHub, Drive, Gmail and Discord systems; the `1password` extra installs
its SDK). Inside the container `MIRAGE_AUTH_MODE=token`, `MIRAGE_HOME=/mirage` and
`UV_CACHE_DIR=/uvcache`; the volumes `aiembodied-mirage-home` (workspaces, which survive a restart) and
`aiembodied-mirage-uv` (package cache) keep state. After a container restart the workspace comes back `stopped`;
`POST /v1/workspaces/{id}/start` starts it (the app does this).

The app side reads `MIRAGE_URL` (default `http://127.0.0.1:8765`) and keeps the token as the secret `MIRAGE_AUTH_TOKEN`;
`TERMINAL_ENABLED=0` switches the terminal off.

## google_consent.py

`scripts/google_consent.py` is run once by a person to give one of the terminal's Google systems a refresh token:
`uv run --with onepassword-sdk python services/mirage/scripts/google_consent.py --service drive` (or `--service gmail`).
It reads the OAuth client from the vault, opens Google's consent page (`drive.readonly`, or `gmail.readonly` and
`gmail.send`), catches the answer on the client's localhost redirect, checks the grant is for the agent account and
saves the item "Google Drive Pippina" or "Gmail Pippina" (`client_id`, `client_secret`, `refresh_token`) back to the
vault. It needs `OP_SERVICE_ACCOUNT_TOKEN` and write access to the vault (`OP_RW_TOKEN`, or `--rw-item`); see its
docstring for the options. A refresh token of an OAuth app in Testing expires after 7 days; run it again then.

## Limits

- Mirage's file layer is about 20 times slower than raw files, and walks stop at 10,000 files: mount narrow folders.
- BOM and CRLF in files come back as they are.
- `python3` needs the `py` machine (`in_process`, `monty`) and a mount in `exec` mode.
- First start about 15 s, restart about 3 s.

## Tests

`tests/test_gdrive.py` runs `tests/fixtures/workspace-gdrive.json` (GitHub and a read-only Drive) with a
small HTTP stub for Google, `tests/test_gmail.py` runs `tests/fixtures/workspace-gmail.json` (a read-only mailbox and
`gws`) the same way, `tests/test_discord.py` runs `tests/fixtures/workspace-discord.json` (a read-only Discord mount and
`discord`, with a Discord stub reached through `base_url`) the same way, and `tests/test_stale_session.py` checks that a session kept across a daemon restart holds
the old profile rules and that delete and create replaces it. `tests/daemon_support.py` starts the daemons.
`tests/test_github.py` runs `tests/fixtures/workspace-github.json` through `tests/fake_op_daemon.py`, a
launcher that replaces the 1Password client with a stub, and checks that no secret reaches an avatar or a file. It
needs the `1password` extra. `tests/test_workspace.py` starts a real daemon with uvicorn on a free port and checks the workspace in
`tests/fixtures/workspace.json` through the HTTP API. That fixture is the TypeScript builder's output for a fixed config;
`app/main/tests/terminal/workspace.test.ts` fails when the builder and the fixtures differ. To refresh it, build the
workspace for `app/main/tests/terminal/fixed-config.ts` and write it as JSON.

```powershell
cd services\mirage
pip install ".[test]"
python -m pytest -q
```

Python 3.12 or later is needed.
