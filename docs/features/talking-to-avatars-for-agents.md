# Talking to the avatars as an agent

How a coding or test agent says something to Echo, Sage and the others, and reads their answers. The line arrives
exactly as if Kevin had pressed Enter in the app and typed it: the floor picks who answers, the turn is saved in the
transcript, the reply is spoken and the avatars may act on it (`{sit:sofa}` and the like). Use it to trigger a
behaviour, then check what happened in the replies, the switchboard journal and the
[diagnostics tap](./diagnostics-for-agents.md).

## What it needs

- The app running on bija with its window open (`pnpm dev:run`, or the installed app). Satellite rooms do not take
  these lines.
- The switchboard on `127.0.0.1:8196` (`pnpm dev:run` starts it; `SWITCHBOARD_ENABLED=0` turns it off) and the app
  connected to it. It has no authentication and answers on loopback only, so the agent runs on bija too. A cloud
  agent goes through a session on bija (Remote Control); the desktop VM shell cannot reach bija's loopback.
- Python with the switchboard package. After `pnpm dev:run` has started the switchboard once, its venv is
  `services\switchboard\.venv`.

## Say a line

From the repository root on bija:

```powershell
$sb = 'services\switchboard\.venv\Scripts\python.exe'
& $sb -m switchboard say "Sage, what do you think of the rain?" --wait
```

Output: `Said <event id> to scene:home.`, then one line per reply, `<avatar id>: <text>` (a failed turn prints
`<avatar id>: (failed) <error>`).

| Option | Default | |
| --- | --- | --- |
| `--wait` | off | Wait for the replies and print them. Without it the command returns once the line is posted. |
| `--timeout` | `120` | Seconds `--wait` waits. A local model's first turn can be slow; allow for it. |
| `--place` | `home` | The place whose window takes the line (`scene:<place>`). Only bija's own place works today. |
| `--from` | `person:cli` | Who the journal says sent it. The avatars still treat it as Kevin's line. |
| `--url` | `http://127.0.0.1:8196` | The switchboard. |

Exit codes: `0` sent (with `--wait`: at least one reply), `1` the switchboard could not be reached or refused it,
`2` the app never picked the line up (window closed, or not connected to the switchboard), `3` heard but nobody
replied in time.

Address an avatar the way Kevin would, by name in the text ("Sage, ..."), or ask several ("Echo and Sage, talk about
..."); the floor decides as it does for typed lines (`services/switchboard/README.md`, "Who speaks: the floor"). A
reply to everyone prints one line per avatar.

## Things to know

- It is Kevin's turn in every way: it cancels avatar speech, ends a talk-mode conversation, goes into each
  avatar's history and memory, and can make them move or use tools. Don't send anything you would not want Kevin's
  avatars to remember. Tell the person before a long scripted run.
- If listening is off, it stays off: the line is answered out loud with the microphone closed, as a typed line is.
  Only Kevin turns listening on. Avatar-to-avatar talk it starts is not played aloud then (it still runs; follow it
  with `tail`). If listening is on, the line is sent once the conversation has connected (up to 20 s).
- Conversations between avatars that the line starts run after the turn. `--wait` prints only the replies to the
  line itself; follow the rest with `& $sb -m switchboard tail --type "avatar.*"` or `--type "floor.*"`.
- Without `--wait`, the event id is your handle: `& $sb -m switchboard tail --since <event id>` shows everything after
  it.

## Check what happened

- Replies and routing: `& $sb -m switchboard tail --type "floor.*"` shows `floor.decision` (who was picked and why)
  and `floor.grant`/`floor.release`.
- The app's side: the renderer logs `[talk] Remote say` when the line arrives and `[talk] Remote say was not sent`
  if the turn could not start; main logs `person.say dropped: ...` for an empty line or no window. Read them with the
  diagnostics tap (`search=Remote say` or `search=person.say`).
- A whole turn across the app and services: the tap's `voice.turn` activity and its `trace`.

## How it works

`python -m switchboard say` (`services/switchboard/src/switchboard/say.py`) publishes a `person.say` event
(`to: ["scene:<place>"]`, payload `{"text": ...}`). Main (`app/main/src/talk/remote-say.ts`) subscribes to it for
this PC's place and pushes `talk:say` to the main window; the renderer (`app/renderer/src/talk/use-remote-say.ts`)
hands the text to the same `sendPromptLine` the typed prompt uses. `--wait` follows the journal for the
`speech.heard` events with that text (one `turn:<requestId>` txn per avatar that answers) and prints each
`avatar.utterance` in them, until every such txn has closed and 3 s have passed quietly.
