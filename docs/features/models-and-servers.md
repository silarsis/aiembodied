# Models and servers

**Status:** Shipped (untested on bija at merge time)

Controls → Voice & engine → **Open models and servers** opens one pop-up that covers every job a model does in the app. Each job says which server runs it, which model it asks for, and which servers to try if that one is busy or down. Changes apply straight away; there is no Save button.

See also [Quick decisions](quick-decisions.md) for what the `decide` use is for and when to use it.

## Jobs

| Group | Job | Server kinds | Backups | Notes |
|---|---|---|---|---|
| Talking | Hearing (`stt`) | Speech service, transcription server, OpenAI | Yes | The speech service uses the recogniser it was started with. |
| Talking | Conversation (`llm`, called Thinking before) | Chat model server, OpenAI | Yes | No retry once a reply has started streaming, or after the user stops it. |
| Talking | Deep thought (`deep`) | Chat model server, OpenAI | Yes | Slow, careful thinking an avatar does on its own: agent-time `think` acts (life decisions, the morning plan, reflection, flows' think steps), reading pursuits and Idle thoughts (which follow it). Never a conversation turn. Starts out on the same server and model as Conversation, backups included, and follows it until you pick something else here, so nothing changes until you do. Pick this PC's **Deep thought model** server (`local-deep-llm`, :1238) to run a bigger model such as Inkling beside Conversation's (see below). |
| Talking | Speaking (`tts`) | Speech service (Kokoro voices), OpenAI (Realtime voices, speaking style) | Yes | |
| Talking | Moving (`motion`) | Motion service, OpenAI | No | OpenAI here means keyframe clips from the Animation clips job. `pnpm dev:run` starts this PC's motion service with the picked model (ardy or kimodo), and restarts one that answers but reports its model failed to load (`/health` status `error`). |
| Talking | Web search (`search`) | SearXNG, Brave Search | Yes | "Off" removes the `web_search` tool. |
| Creating an avatar | Concept image (`image`) | ComfyUI | Yes, plus spread | Also texture repaints and backgrounds, and the pictures of room objects made for 3D rooms (see [3D rooms](3d-rooms.md)). Model is the image model picker from the studio. |
| Creating an avatar | 3D model (`mesh`) | ComfyUI | Yes, plus spread | Hunyuan3D 2mv (default) or TRELLIS.2 picker. Painting and rigging always run in Blender on this PC. Room objects made for 3D rooms use this job too, from a single picture: TRELLIS.2 when it is installed, else Hunyuan3D 2mv from the front image alone; no Blender step. |
| Helpers | Describe the avatar (`describe`) | Chat model server, OpenAI | No | Needs a model that reads images. Starts out on the built-in **Vision model on this PC** (`local-vision`, Qwen3-VL 8B), which the app starts only while a description is made (see [Vision model](#vision-model-on-this-pc)). The request asks for at most 300 tokens at temperature 0.3, so any chat model replies with a short description. |
| Helpers | Make poses (`posegen`) | Chat model server, OpenAI | No | Not listed in the dialog: nothing in the app makes poses since the sidebar pose controls went. The route stays in the config. |
| Helpers | Check poses (`posecheck`) | Chat model server, OpenAI | No | Needs a model that reads images. Not listed in the dialog, as for Make poses. Its default route is the same local vision model as Describe the avatar, started the same way. |
| Helpers | Animation clips (`clips`) | Chat model server, OpenAI | No | Only Moving's fallback: animation requests use the motion service (ARDY) whenever it is ready. Starts out on the same server and model as Thinking and follows it until you pick something else here. |
| Rooms | Idle thoughts (`idle`) | Chat model server, OpenAI | Yes | Picks what the avatar does next on its own in a 3D room (see [3D rooms](3d-rooms.md)). Starts out on the same server and model as Conversation, backups included, and follows Conversation until you pick something else here (not Deep thought: its slow model can't meet the 15 s limit). A small, fast model is enough: it gets one short prompt, no history, memory or tools, and answers in under 80 tokens. A failure or a 15 s timeout falls back to a random pick, so a slow or missing model never freezes the avatar. |
| Rooms | Room layout (`scenelayout`) | Chat model server, OpenAI | Yes | Writes the furniture list and layout when you describe a 3D room (see [3D rooms](3d-rooms.md)). Starts out on the same server and model as Thinking, backups included, and follows Thinking until you pick something else here. One request (temperature 0.4, about 2500 tokens) that asks for a JSON object; a bigger model gives better rooms. An unusable reply is retried once with the problem, then the build fails with a message. |

The Conversation engine item (step by step or OpenAI Realtime, and the Realtime voice) sits at the top of the rail. The wake word stays under Devices & wake word.

## Servers

Built in: Language model on this PC (`local-llm`), Speech service on this PC (`local-speech`), Motion service on this PC (`local-motion`), ComfyUI on this PC (`local-comfy`), SearXNG on this PC (`local-searxng`), Vision model on this PC (`local-vision`, http://127.0.0.1:1237/v1), OpenAI (`openai`), Brave Search (`brave`) and Civitai (`civitai`, only a key for model downloads). A built-in server's name and address can be changed; one pointed away from 127.0.0.1/localhost is no longer started by the app or `pnpm dev:run`.

Setup → Servers → **Add a server** adds a machine of your own: a chat model server (any OpenAI-compatible `/v1`: llama-server, LM Studio, vLLM, Ollama), a transcription server, a speech service or motion service from this repo, ComfyUI, or SearXNG. **Test** (and **Refresh list** on the server or job page) reads the server's model list (`/v1/models`, ComfyUI's `/models/{folder}`, the speech service's `/health`) so the model fields can suggest names. Adding from a job's "Runs on" list picks the new server for that job. A job's Model list only shows what its picked server reports (image and 3D lists come from the step's first ComfyUI), with "Type a name…" for anything else. A chat or transcription address with no path gets /v1 added.

## Conversation and Deep thought

Two uses, so the two kinds of work can run on different models (and be switched around):

- **Conversation (`llm`)** answers live: voice turns, the inbox decision step (6 s limit), announcements and reminders, Test Response, and the station lookup the conversation model calls for Kevin's question (`stations/station-lookup.ts` runs on the turn's own chat client). The saved id stays `llm`; only its label changed.
- **Deep thought (`deep`)** is everything an avatar does on its own time and that nobody waits for: `think` acts (`agent-time/act-handler.ts`), and reading pursuits (`pursuits/`). Idle thoughts (`rooms/idle-thoughts.ts`) has its own use and follows Conversation, because its 15 s limit is too short for a slow deep model. The chat client is `VoiceEngines.deep` (`local-voice/voice-engines.ts`), built beside Conversation's with the same request path (`chat_template_kwargs` per model, timeouts).
- The quick decisions that fall back to a chat model (who a line is aimed at, which avatar replies, the inbox decision step) are time-sensitive, so they use Conversation's route, not Idle thoughts' (`idleClients({ use: 'llm' })`). Their old "Idle thoughts model" is now Conversation's.

The agent LLM gate (`LlmGate`, one call at a time across pursuits and think acts) is per server (keyed by the chat client's base URL): background work on the Deep thought server never waits for another server, and when Deep thought and Conversation share a server, background work still runs one call at a time so a slot stays free for conversation.

### The deep-llm backend (model controller only)

The built-in **Deep thought model on this PC** server (`local-deep-llm`, `http://127.0.0.1:1238/v1`) is the model controller's `deep-llm` backend (a second llama-server, `--parallel 1`, `class: batch` so Echo's conversation model wins memory). With the controller in use and Deep thought on this server, the app leases `deep-llm` with the model file picked for Deep thought (the dropdown lists the controller's LLM files; the file name, id or alias is matched against its catalog), asks again when the pick changes, and gives the lease back, like Echo's, while a coding task or a ComfyUI or vision job needs the GPU. The app starts no llama-server for it: `scripts/local-services.mjs` and `local-llm.json` only manage Conversation's server, so Deep thought on `local-deep-llm` needs the controller.

When there is no lease (no controller, no `deep-llm` backend in its config, the lease failed or is still loading), Deep thought runs on the Conversation model instead, with a log warning, and the controller status line says why (`deep-llm not on the controller; Deep thought runs on the Conversation model meanwhile.`). This is deliberate and visible, not silent.

## Thinking slots on this PC

This PC's llama-server serves several conversations at once, one slot per avatar, so each keeps its own prompt cache. Models and servers → Thinking shows **Conversations at once** (1 to 4, default 2) and **Context per conversation** (8K to 128K, default 64K, never above the model's own limit) while Thinking runs on it. The choice is saved as `slots` and `contextPerSlot` in `<userData>/local-llm.json` and restarts llama-server. llama-server's own `-c` is the total, so `scripts/start-local-llm.ps1` is given `Context x Slots` (two slots of 64K reserve 128K tokens). Without a saved choice, `LOCAL_LLM_SLOTS` (default 2, 1 to 8) and `LOCAL_LLM_CONTEXT` (the context **per slot**, default 65536) apply, for `pnpm dev:run` and for the script's `-Slots` / `-Context`. The coder's llama-server always uses one slot.

## Thinking models that reason first

Many local chat models think out loud before they answer, and how that is switched off depends on each model's chat template. The app sends `chat_template_kwargs: {"enable_thinking": false}` with every request to a local server (`local-voice/local-llm-client.ts`, `openai/chat-completions-responses.ts`). Models that ignore it reason on every call, which makes agent-time think acts (170 s limit) and the inbox decision step (6 s) time out, and voice replies slow. Measured on bija on 2026-11-26 through aicontroller (Vulkan, 128K context):

| Model | Size | Speed | Thinking off with |
|---|---|---|---|
| Qwen3.8-Flash-Next IQ3_M | 83 GB (MoE, a small part per token) | not measured that day | `enable_thinking: false` (what the app sends) |
| Gemma 4 E4B OBLITERATED Q8_0 | 7.5 GB | ~30 tokens/s | `enable_thinking: false`: a short answer in ~1 s, think act 0.8 s, inbox decision 1.5 s |
| Inkling-2-Mini UD-Q8_K_XL | 21 GB (dense 26B) | ~12 tokens/s | **not** `enable_thinking`; see below |

**Inkling-2-Mini** ignores `enable_thinking`. Its template reads `reasoning_effort` instead: a name from `{"none": 0.0, "minimal": 0.1, "low": 0.2, "medium": 0.7, "high": 0.9, "xhigh": 0.99, "max": 0.99}` or a number from 0.0 to 0.99 (anything else raises an error). It defaults to 0.9 when unset and writes it as a system message, "Thinking effort level: N", before the first non-system message. With the app's request as it is, a "say hi in three words" test spent all 200 tokens reasoning and gave no answer, every think act timed out, and so did every inbox decision. The app now sends `"reasoning_effort": "none"` in `chat_template_kwargs` to any model whose id contains `inkling` (the per-model table in `app/main/src/local-llm/chat-template-kwargs.ts`, mirrored by `chat_template_kwargs` in `services/memory/src/memory_engine/llm.py`); every other model still gets only `enable_thinking: false`. It is keyed to the model rather than sent to everyone because other templates give `reasoning_effort` other meanings (gpt-oss expects low/medium/high). Add a row there for the next model whose template needs a different switch. Measured on bija on 2026-11-29, "none" only shortens the reasoning: the template turns it into a "Thinking effort level: 0" system line, and Inkling still writes 100 to 300 characters of reasoning before every answer (about 10 to 15 s at its ~12 tokens/s). With Sage reading at the same time, think acts and life decisions still hit the 170 s limit, the inbox decision still timed out at 6 s, and a reminder took 113 s to its first sentence (Gemma: 1.6 s think act, a 1.1 s inbox answer, first sentence in 18.6 s behind a life decision). llama-server's per-request `thinking_budget_tokens: 0` gives broken output (raw template tokens), so don't use it. Other ways, if that is not enough:

1. **Per server:** start llama-server with `--chat-template-kwargs '{"reasoning_effort":"none"}'` (env `LLAMA_ARG_CHAT_TEMPLATE_KWARGS`). With aicontroller that goes in the `echo-llm` start args in its config.yaml, which apply to every model that backend loads.
2. **Bluntly:** `--reasoning-budget 0` ends thinking at once for any model whose thoughts llama-server can parse. Check that the answer is still good.

To check by hand: load Inkling, send `{"messages":[{"role":"user","content":"Say hi in three words."}],"max_tokens":200,"chat_template_kwargs":{"reasoning_effort":"none"}}` to `http://127.0.0.1:1234/v1/chat/completions`, and look for an empty `reasoning_content`, a short `content` and the `timings`. Then repeat the agent-time checks: a test flow with a `think` step, and a normal-priority `say` that goes through the inbox decision (see [Agent time](agent-time.md)).

## Vision model on this PC

Describe the avatar sends an avatar screenshot to a model that reads images. By default that is **Qwen3-VL-8B-Instruct** (Q4_K_M, with its F16 vision projector), about 6 GB on disk and a little more in memory. The main language model already holds around 86 GB of bija's unified memory, so a small model that only runs when needed was chosen over keeping a second one loaded. The built-in server `local-vision` (type chat, `http://127.0.0.1:1237/v1`, model alias `qwen3-vl`) is the default route for `describe` and `posecheck`; a route you saved wins, and a route to OpenAI or a server on another PC never starts anything.

- **Download.** On the Describe the avatar page, while it runs on this PC's vision model, a status line reads Not downloaded, Downloading 43% or Ready with the file names and size. **Download vision model (~6 GB)** fetches the model GGUF and the mmproj GGUF from `ggml-org/Qwen3-VL-8B-Instruct-GGUF` (falling back to `unsloth/Qwen3-VL-8B-Instruct-GGUF`) with the same resumable, SHA-256 checked downloader as Thinking models, into `<LOCAL_LLM_MODELS_DIR or ~/.cache/aiembodied/llm-models>/vision/<owner>--<repo>/`. File names are read from the repo listing: the `Q4_K_M` model (never an mmproj file) and the mmproj, preferring F16, then BF16, then Q8_0. The Hugging Face account's token (Servers → Hugging Face) is used if set. Cancelling keeps the partial file, and downloading again resumes.
- **Another model.** **Use another model…** takes a link, `owner/repo` or `owner/repo:QUANT`, as on the Thinking page. A repo without an mmproj file is rejected ("has no mmproj file, so it can't read images"). The pick is saved as `{repo, model, mmproj, alias}` (absolute file paths) in `<userData>/local-vision.json`.
- **Starting.** `app/main/src/local-vision/vision-server.ts` starts it when a job needs it: if `127.0.0.1:1237` already answers it is used as is, otherwise `scripts/start-local-vision.ps1` runs in a hidden console (`-Model`, `-Mmproj`, `--alias qwen3-vl`, context 8192, `--parallel 1`, `-ngl -1`, `--jinja`, device `Vulkan0`; llama-server from `LLAMA_SERVER_EXE` or the Unsloth build folder). Output goes to `vision.log` and `vision.err.log`, and the process id to `vision.pid`, in the app's logs folder, so the app stops it when it quits. The app waits up to 180 s for `/health` (llama-server answers 503 while loading). Jobs that arrive together share one start. Without the downloaded files the job fails with "Download the vision model in Models and servers → Describe the avatar first."
- **Stopping.** Each job releases the server when it ends; ten minutes with no job stops a server the app started (the timer restarts with every job). One that was already running is left alone.
- **`pnpm dev:run`** never starts it (`scripts/local-services.mjs` has no entry for it, and Describe the avatar on `local-vision` does not keep the language model on).

## Backups and spreading

Backups are tried in the order they were picked. A backup of the same kind as the first server asks for the same model; a backup of another kind (for example OpenAI behind a local chat server) uses its own default.

For ComfyUI jobs, each stage picks its server when it starts: the first that answers, or with **Send each job to whichever of these has the shortest queue** the one with the shortest `/queue`. Every ComfyUI server in the list needs the same models and custom nodes installed. This PC's ComfyUI is started on demand as before; remote ones must already be running.

## Downloading models from Civitai

Open a ComfyUI server (Setup → Servers → the server), paste a Civitai link or AIR under **Download a model**, and press **Look up**. The app asks Civitai's API for the model and shows the file, its type, base model, size and the ComfyUI folder it goes in (checkpoints, loras, vae, embeddings, controlnet, upscale_models). Pick a version if there are several, then **Download to <server>**. Progress shows on the page; when it finishes the server's model list is read again.

Accepted: `https://civitai.com/models/4201/name?modelVersionId=130072`, `https://civitai.com/models/4201` (newest version), `https://civitai.com/api/download/models/130072` (with `?fileId=` it takes that file), `urn:air:sdxl:checkpoint:civitai:4201@130072`, or `4201@130072`. civitai.green and civitai.red links work the same. Many models need a Civitai API key: add it on Setup → Servers → Civitai (or set `CIVITAI_API_KEY`).

Files are written as `<name>.part` and renamed once complete and, when Civitai lists one, once the SHA-256 matches, so ComfyUI never lists a half-downloaded file. Only an image checkpoint whose base model the app has a workflow for (SDXL, Pony, Illustrious, NoobAI, SD 1.x) shows up under Concept image; LoRAs and other types still download, with a note saying the image step won't use them.

- **This PC:** the app runs `aiembodied_downloader.py` with ComfyUI's own Python, so files land in the folders ComfyUI reads (including Comfy Desktop's extra model paths).
- **Another machine:** install the aiembodied ComfyUI add-on there once. Copy `app/main/assets/avatar-generation/comfyui-aiembodied` (the server page shows the full path) into that machine's `ComfyUI/custom_nodes/` and restart its ComfyUI. It adds no nodes, only `/aiembodied/*` routes: ping, model descriptions, and start, follow and cancel a download. The Civitai key is sent with each download request and not stored there. Like ComfyUI itself, anyone who can reach that ComfyUI can use the routes, so keep it on your own network or Tailscale; `AIEMBODIED_DOWNLOADS=0` in its environment turns downloads off.
- With the add-on installed, the app also gets that machine's model kinds from the file contents, as it does on this PC, instead of guessing from file names (Pony and Illustrious checkpoints are SDXL but their names often don't say so).

### LoRAs

A download from Civitai also saves what Civitai says about the file beside it, as `<name>.aiembodied.json`: its name, base model ("SD 1.5", "Pony"…), family (`sd1`, `sdxl`, `z-image-turbo`) and trigger words. The add-on and this PC's scan list LoRAs with that family; for a LoRA without the file the family is read from its tensors (the cross-attention width, or kohya's `ss_base_model_version`), and its trigger words are unknown.

In the avatar studio, **LoRAs** under the image model lists them. Only a LoRA of the chosen model's family can be ticked; a ticked LoRA has a strength (0–2, default 0.8) and its trigger words lead the prompt. The choice is kept across restarts (`avatar.imageLoras`), and a ticked LoRA of another family is skipped rather than applied. Checkpoints get `LoraLoader` (model and text encoder); diffusion models get `LoraLoaderModelOnly`.

A LoRA whose family has no model on the image step's server offers **Suggest a model**: the most downloaded Civitai checkpoints for its base model, with the ones that fit the server's GPU (file size under 85% of `vram_total` from ComfyUI's `/system_stats`) first and the rest marked "too big for the GPU". **Download** sends one to that server the same way as the server page. Free disk space isn't reported by ComfyUI, so only the file size is shown.

Without the add-on (version 2 or later) a remote server's LoRAs are listed by name only, with no family, and can't be ticked.

ComfyUI-Manager's install-model call isn't used: it only accepts models already on Manager's own curated list, and it reads the whole file into memory before writing it.

## Keys

- OpenAI: the existing `REALTIME_API_KEY` secret (environment variable first, then the system credential store).
- Brave Search: `BRAVE_SEARCH_API_KEY` from the environment, else the credential store.
- Civitai: `CIVITAI_API_KEY` from the environment, else the credential store. Used only for model lookups and downloads.
- Added servers: credential store entry `MODEL_SERVER_KEY:<server id>`, sent as `Authorization: Bearer`.

Keys never reach the renderer; the pop-up only sees whether one is set and whether it comes from the environment. ComfyUI keys are not supported yet.

## Storage and code

The servers and routes are saved under `models` in the preferences file (`StoredModels`: `servers` and `routes`). Anything not saved is derived from the provider settings and `WEB_SEARCH_PROVIDER`, so an upgrade changes nothing.

- `app/main/src/shared/config/model-routing.ts`: types, built-in servers, default routes, `resolveModelRouting`, `routeTargets`.
- `app/main/src/config/model-server-probe.ts`: Test.
- `app/main/src/local-voice/voice-engines.ts`: Hearing, Thinking and Speaking with failover.
- `app/main/src/rooms/room-layout-llm.ts`: the Room layout request (`generateRoomLayout`), failing over like Thinking.
- `app/main/src/rooms/asset-library/generated-source.ts`: room objects made from the Concept image and 3D model jobs (picks each stage's server through `comfyui-pool.ts`).
- `app/main/src/rooms/idle-thoughts.ts`: the Idle thoughts request (`pickIdleActions`, IPC `rooms:idle-pick`), failing over like Thinking.
- `app/main/src/aicontroller/bridge.ts` (`followDeepRoute`, `deepUrl`) and `shared/config/model-routing.ts` (`resolveDeepServer`): the `deep-llm` lease and what runs without it.
- `app/main/src/openai/chat-completions-responses.ts`: lets the helper jobs (written for OpenAI's Responses API) run on any chat server; `max_output_tokens` and `temperature` are passed on as `max_tokens` and `temperature`.
- `app/main/src/local-vision/vision-model.ts` (download and `local-vision.json`) and `vision-server.ts` (on-demand start, idle stop): the vision model. IPC: `models:vision-status`, `models:vision-download`, `models:vision-cancel`. UI: `app/renderer/src/settings/vision-download.tsx`.
- `app/main/src/avatar/generation/comfyui-pool.ts`: ComfyUI server choice per stage.
- `app/renderer/src/settings/models-dialog.tsx`: the pop-up.
- IPC: `models:get`, `models:probe`, `models:save-server`, `models:remove-server`, `models:set-route`, `models:set-key`.
