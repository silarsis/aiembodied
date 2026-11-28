# Local speech service

Speech-to-text and text-to-speech for the app's local conversation backend
(`CONVERSATION_BACKEND=local`, the default). The app records each utterance, sends it here for
transcription, gets a reply from the local LLM (llama-server, see `scripts/start-local-llm.ps1` at
the repo root), and sends the reply back here one sentence at a time to be spoken.

- **STT** (`--stt`, `STT_ENGINE`), one of:
  - `server` (default): any OpenAI-compatible chat endpoint that takes `input_audio`, set with
    `STT_URL` / `STT_MODEL` (default `http://127.0.0.1:1235/v1`, `qwen3-asr`), separate from the
    LLM's server. `scripts\start-local-asr.ps1` at the repo root runs
    [Qwen3-ASR-0.6B](https://huggingface.co/unslothai/Qwen3-ASR-0.6B-GGUF) on llama-server there:
    about 0.08–0.27 s per utterance on the Radeon 8060S, about 1 GB, and no measurable slowdown to
    Qwen Flash-Next running alongside it.
  - `whisper`: [faster-whisper](https://github.com/SYSTRAN/faster-whisper) in this process,
    `small.en` by default: about 1 s per 4 s utterance on the Ryzen AI Max CPU. `large-v3-turbo`
    is more accurate but took about 4 s.
- **TTS:** [Kokoro](https://github.com/thewh1teagle/kokoro-onnx) 82M through ONNX Runtime on the
  CPU, about 0.6 s per sentence. Default voice `bf_lily`; any Kokoro preset works
  (`bf_emma`, `bf_isabella`, `bm_george`, …). Every sentence uses one fixed style row
  (`--style-row 120`): Kokoro otherwise picks a style per text length, and speaking a reply one
  sentence at a time made the voice change part-way through. `bf_isabella`, `bf_emma`,
  `bm_fable` and `bm_george` hold their sound best on short text; `af_heart` and `af_bella` worst.
  The model files (`kokoro-v1.0.onnx`, 325 MB, and `voices-v1.0.bin`, 28 MB, from the kokoro-onnx
  GitHub release `model-files-v1.0`) live in `KOKORO_DIR`, by default
  `<TTS_MODELS_DIR or %USERPROFILE%\.cache\aiembodied\tts-models>\kokoro`. `scripts\start.ps1` runs
  `scripts\ensure-kokoro.ps1` first, which downloads any file that is missing or the wrong size (to
  `<name>.partial`, checked, then moved into place), so a deleted folder comes back on the next start.
  Under `pnpm dev:run` the default uses the real home, not `.dev-home`.

- **More TTS engines**, picked in the app (Models and servers → Speaking) and downloaded from there:
  - [Kitten TTS](https://github.com/KittenML/KittenTTS) 0.8 (mini 80 MB, nano 57 MB): the
    steadiest pitch from sentence to sentence in our tests (about 1.2 semitones, against Kokoro's
    3.2), RTF 0.06–0.12 on the CPU, American voices only. Run here straight on ONNX Runtime and
    espeak (both come with kokoro-onnx), not through the kittenml package, which needs torch.
  - [Piper](https://github.com/OHF-Voice/piper1-gpl) (`piper-tts`): very fast (RTF about 0.02)
    with British voices such as `en_GB-alba-medium`; a little more robotic.
  Both trim the trailing silence they leave. Models go in `TTS_MODELS_DIR` (default
  `~/.cache/aiembodied/tts-models`, or `--tts-models-dir`).

The HTTP contract is in [API.md](API.md).

## Setup

```powershell
cd services\speech
uv venv .venv --python 3.13
uv pip install --python .venv\Scripts\python.exe -e ..\diagnostics -e ".[engines,test]"
```

`scripts\start.ps1` reinstalls the engines whenever `pyproject.toml` has changed since the last
install, so a pull that adds one (Piper) needs nothing by hand.

With `-Stt whisper`, the first start downloads the Whisper model to the Hugging Face cache. The
default Qwen3-ASR server needs `unslothai/Qwen3-ASR-0.6B-GGUF` in the cache (model and `mmproj`).

## Run

```powershell
.\scripts\start.ps1                 # Kokoro from the cache folder, downloaded if missing
.\scripts\start.ps1 -KokoroDir D:\models\kokoro
..\..\scripts\start-local-asr.ps1     # Qwen3-ASR on :1235 (separate window)
.\scripts\start.ps1 -KokoroDir <dir> -Stt whisper -WhisperModel large-v3-turbo -Voice bf_emma
.\scripts\start.ps1 -Fake     # no models: a canned transcript and a tone, for wiring
```

The app finds the service through `SPEECH_SERVICE_URL` (default `http://127.0.0.1:8192`).

## Test

```powershell
.venv\Scripts\python -m pytest -q
```
