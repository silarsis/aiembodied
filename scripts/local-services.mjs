/**
 * Make sure the local model servers the app talks to are running before the dev app starts:
 * the LLM (llama-server, Qwen Flash-Next), speech-to-text (llama-server, Qwen3-ASR), the speech
 * service (Kokoro TTS), the motion service (ARDY), the memory engine (with PostgreSQL in a container), the coding
 * runner (services/coder), the quick-decision model (Laya, services/laya; switch off with LAYA_ENABLED=0 or LAYA_AUTOSTART=0), the
 * Temporal dev server (temporal.exe with a SQLite file, services/temporal) and the workflows service that runs the agents' time on it
 * (services/workflows); both are switched off by WORKFLOWS_ENABLED=0, or one by one with TEMPORAL_AUTOSTART=0 / WORKFLOWS_AUTOSTART=0,
 * and, when web search uses it, SearXNG (a container). The coder's own
 * llama-server (Qwen3-Coder-Next) and the vision model's (Qwen3-VL) are not started here: the app starts them when a job needs them. A server that already
 * answers is left alone, so one slopcore or another terminal started is reused. A missing one is started with
 * its own start script in a hidden console of its own, logging to .dev-home/logs/<id>.log
 * (and <id>.err.log), and keeps running after the app and the terminal close. Nothing waits for models to finish loading: the app polls each service and
 * picks it up once it reports ready.
 *
 * Settings come from the environment or .env: the same URLs the app uses (LOCAL_LLM_BASE_URL,
 * STT_URL, SPEECH_SERVICE_URL, MOTION_SERVICE_URL, MEMORY_SERVICE_URL, SEARXNG_URL, CODING_RUNNER_URL, LAYA_URL, WORKFLOWS_URL, TEMPORAL_ADDRESS) plus the paths the start scripts need
 * (KOKORO_DIR, MOTION_VENV, TEXT_ENCODERS_DIR, LOCAL_LLM_SLOTS, LOCAL_LLM_CONTEXT (per slot), ...). What the user saved on the
 * app's Settings page wins over the environment, as it does in the app: a part switched to OpenAI
 * needs no local server, and the motion model picked there is the one services/motion starts with.
 * Skip it all with --no-services or DEV_START_SERVICES=0.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isOn(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase());
}

function trimSlash(url) {
  return url.replace(/\/+$/, '');
}

/**
 * Where the dev app (run by run-dev.mjs with HOME in .dev-home) keeps its preferences.json. On
 * bija Electron names the userData folder "Electron"; the package name is the fallback.
 */
export function savedPreferencesPaths(repoRoot) {
  const roaming = join(repoRoot, '.dev-home', 'AppData', 'Roaming');
  return [
    join(roaming, 'Electron', 'preferences.json'),
    join(roaming, '@aiembodied', 'main', 'preferences.json'),
  ];
}

/** The app's saved preferences ({} when there are none yet or the file is unreadable). */
export function readSavedPreferences(repoRoot) {
  for (const file of savedPreferencesPaths(repoRoot)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {
      // Missing or unreadable; try the next one.
    }
  }
  return {};
}

/**
 * The thinking model picked in the app (Models and servers → Thinking → Download a thinking model),
 * from local-llm.json beside preferences.json, or null for the start script's default.
 */
/** The slots (1..8) and per-slot context (4096 or more) saved in local-llm.json, when valid. Mirrors local-llm/llm-settings.ts. */
function readSlotSettings(library) {
  const slots = Number.parseInt(library?.slots, 10);
  const contextPerSlot = Number.parseInt(library?.contextPerSlot, 10);
  return {
    ...(Number.isFinite(slots) ? { slots: Math.min(8, Math.max(1, slots)) } : {}),
    ...(Number.isFinite(contextPerSlot) ? { contextPerSlot: Math.max(4096, contextPerSlot) } : {}),
  };
}

export function readSelectedLocalLlm(repoRoot, exists = existsSync) {
  for (const preferences of savedPreferencesPaths(repoRoot)) {
    try {
      const library = JSON.parse(
        readFileSync(join(dirname(preferences), 'local-llm.json'), 'utf8'),
      );
      const model = Array.isArray(library?.models)
        ? library.models.find((entry) => entry?.id === library.selected)
        : undefined;
      if (
        model &&
        typeof model.path === 'string' &&
        typeof model.alias === 'string' &&
        exists(model.path)
      ) {
        return {
          path: model.path,
          alias: model.alias,
          ...(Number(model.contextLength) > 0
            ? { contextLength: Number(model.contextLength) }
            : {}),
          ...readSlotSettings(library),
        };
      }
      // No model picked (the start script's own default): the slots can still be set.
      const settings = readSlotSettings(library);
      if (Object.keys(settings).length) return { ...settings };
    } catch {
      // Missing or unreadable; try the next one.
    }
  }
  return null;
}

function lower(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : undefined;
}

/** The services to ensure, with how to tell each is up and how to start it. */
export function describeLocalServices(
  repoRoot,
  env,
  saved = readSavedPreferences(repoRoot),
  localLlm = readSelectedLocalLlm(repoRoot),
) {
  const providers = saved.providers ?? {};
  const pipeline =
    (lower(saved.conversationBackend) ?? lower(env.CONVERSATION_BACKEND) ?? 'local') !== 'openai';
  const llmLocal =
    (lower(providers.llm?.provider) ?? lower(env.LLM_PROVIDER) ?? 'local') !== 'openai';
  const sttLocal =
    (lower(providers.stt?.provider) ?? lower(env.STT_PROVIDER) ?? 'local') !== 'openai';
  const ttsLocal =
    (lower(providers.tts?.provider) ?? lower(env.TTS_PROVIDER) ?? 'kokoro') !== 'openai';
  const motionLocal =
    (lower(providers.motion?.provider) ?? lower(env.MOTION_PROVIDER) ?? 'local') !== 'openai';
  const sttServer = (env.STT_ENGINE ?? 'server').trim().toLowerCase() === 'server';
  const searchProviders = (env.WEB_SEARCH_PROVIDER?.trim() || 'searxng')
    .split(',')
    .map((name) => name.trim().toLowerCase());

  // Models and servers (saved.models) says which server each use runs on; a use it doesn't
  // mention keeps the default the provider settings give. Mirrors app/main/src/shared/config/model-routing.ts.
  const routes = saved.models?.routes ?? {};
  const defaults = {
    llm: [llmLocal ? 'local-llm' : 'openai'],
    stt: [sttLocal ? 'local-speech' : 'openai'],
    tts: [ttsLocal ? 'local-speech' : 'openai'],
    motion: [motionLocal ? 'local-motion' : 'openai'],
    search: searchProviders.map((name) => (name === 'searxng' ? 'local-searxng' : name)),
    // The vision model (local-vision) is started by the app when a job needs it, never here.
    describe: ['local-vision'],
    posegen: ['openai'],
    posecheck: ['local-vision'],
    // Animation clips follow Thinking too, but only as Moving's fallback, so they don't start anything.
    clips: ['openai'],
    // Deep thought follows Conversation, and Idle thoughts follow Deep thought, until routed elsewhere; with
    // the OpenAI Realtime engine they do not keep this PC's model running by themselves.
    // local-deep-llm is never started here: the model controller runs it (docs/features/models-and-servers.md).
    deep: pipeline ? [llmLocal ? 'local-llm' : 'openai'] : [],
    idle: pipeline ? [llmLocal ? 'local-llm' : 'openai'] : [],
    // Quick decisions run on Laya (services/laya) unless pointed elsewhere or turned off.
    decide: ['local-laya'],
  };
  const serversFor = (use) => {
    const route = routes[use];
    if (route && typeof route.server === 'string') {
      return [
        route.server,
        ...(Array.isArray(route.backups) ? route.backups.map((backup) => backup?.server) : []),
      ];
    }
    // Deep thought follows a saved Conversation route, and Idle thoughts a saved Deep thought one.
    if (pipeline && use === 'deep' && routes.llm) return serversFor('llm');
    if (pipeline && use === 'idle' && (routes.deep || routes.llm)) return serversFor('deep');
    return defaults[use];
  };
  const usedBy = (id, uses) => uses.some((use) => serversFor(use).includes(id));
  const voiceUses = pipeline ? ['llm', 'stt', 'tts'] : [];
  const builtInUrl = (id) => {
    const entry = (saved.models?.servers ?? []).find((server) => server?.id === id);
    return typeof entry?.url === 'string' && entry.url.trim() ? entry.url.trim() : undefined;
  };
  const motionRoute = routes.motion;
  const motionBackend =
    (motionRoute?.server === 'local-motion' ? lower(motionRoute.model) : undefined) ??
    lower(providers.motion?.localBackend) ??
    lower(env.MOTION_BACKEND) ??
    'ardy';
  const llmUrl = trimSlash(
    builtInUrl('local-llm') ||
      providers.llm?.localBaseUrl ||
      env.LOCAL_LLM_BASE_URL ||
      'http://127.0.0.1:1234/v1',
  );
  const sttUrl = trimSlash(env.STT_URL || 'http://127.0.0.1:1235/v1');
  const speechUrl = trimSlash(
    builtInUrl('local-speech') ||
      providers.speechServiceUrl ||
      env.SPEECH_SERVICE_URL ||
      'http://127.0.0.1:8192',
  );
  const motionUrl = trimSlash(
    builtInUrl('local-motion') ||
      providers.motion?.localServiceUrl ||
      env.MOTION_SERVICE_URL ||
      'http://127.0.0.1:8190',
  );
  const searxngUrl = trimSlash(
    builtInUrl('local-searxng') || env.SEARXNG_URL || 'http://127.0.0.1:8888',
  );
  const switchboardUrl = trimSlash(env.SWITCHBOARD_URL || 'http://127.0.0.1:8196');
  const layaUrl = trimSlash(builtInUrl('local-laya') || env.LAYA_URL || 'http://127.0.0.1:8197');
  const memoryUrl = trimSlash(env.MEMORY_SERVICE_URL || 'http://127.0.0.1:8194');
  const workflowsUrl = trimSlash(env.WORKFLOWS_URL || 'http://127.0.0.1:8198');
  // Temporal: the gRPC port the workers use, and the built-in web UI, which also tells us the server is up.
  const temporalPort = /:(\d+)\s*$/.exec(env.TEMPORAL_ADDRESS ?? '')?.[1] ?? '7233';
  const temporalUiUrl = trimSlash(env.TEMPORAL_UI_URL || 'http://127.0.0.1:8233');
  const workflowsOn = isOn(env.WORKFLOWS_ENABLED, true);
  // The coding runner: the built-in server, unless the app points coding at a runner on another machine.
  const coderServer =
    typeof saved.coding?.runner === 'string' && saved.coding.runner
      ? saved.coding.runner
      : 'local-coder-runner';
  const coderUrl = trimSlash(
    builtInUrl('local-coder-runner') || env.CODING_RUNNER_URL || 'http://127.0.0.1:8195',
  );
  const speechForStt = pipeline && usedBy('local-speech', ['stt']);
  // A model downloaded in the app runs with its own name, and no more context than it was made for.
  // Slots and context per slot: what the app saved, else LOCAL_LLM_SLOTS / LOCAL_LLM_CONTEXT, else 2 x 64K.
  const envSlots = Number.parseInt(env.LOCAL_LLM_SLOTS ?? '', 10);
  const llmSlots =
    localLlm?.slots ?? (Number.isFinite(envSlots) ? Math.min(8, Math.max(1, envSlots)) : 2);
  const envContext = Number.parseInt(env.LOCAL_LLM_CONTEXT ?? '', 10);
  const contextCap = localLlm?.contextPerSlot ?? (envContext > 0 ? envContext : 65536);
  const llmContext = String(
    localLlm?.contextLength ? Math.min(localLlm.contextLength, contextCap) : contextCap,
  );

  const services = [
    {
      id: 'llm',
      label: localLlm ? `${localLlm.alias} (llama-server)` : 'Qwen LLM (llama-server)',
      enabled: usedBy('local-llm', [
        ...voiceUses,
        'describe',
        'posegen',
        'posecheck',
        'clips',
        'deep',
        'idle',
      ]),
      url: llmUrl,
      probe: `${llmUrl}/models`,
      script: 'scripts/start-local-llm.ps1',
      args: [
        ...portArgs(llmUrl),
        ...(localLlm ? ['-Model', localLlm.path, '-Alias', localLlm.alias] : []),
        '-Slots',
        String(llmSlots),
        '-Context',
        llmContext,
      ],
    },
    {
      id: 'asr',
      label: 'Qwen3-ASR speech-to-text (llama-server)',
      enabled: speechForStt && sttServer,
      url: sttUrl,
      probe: `${sttUrl}/models`,
      script: 'scripts/start-local-asr.ps1',
      args: portArgs(sttUrl),
    },
    {
      id: 'speech',
      label: 'speech service (Kokoro TTS)',
      enabled: pipeline && usedBy('local-speech', ['stt', 'tts']),
      url: speechUrl,
      probe: `${speechUrl}/health`,
      script: 'services/speech/scripts/start.ps1',
      // Without KOKORO_DIR the start script uses (and downloads into) <TTS_MODELS_DIR>\kokoro in the real home.
      args: [...portArgs(speechUrl), ...(env.KOKORO_DIR ? ['-KokoroDir', env.KOKORO_DIR] : [])],
      // A speech service that answers but failed to load (e.g. its Kokoro files went missing) is restarted, and the
      // restart downloads the files again.
      restartIfFailed: true,
    },
    {
      id: 'motion',
      label: `motion service (${motionBackend === 'kimodo' ? 'Kimodo' : 'ARDY'})`,
      enabled: usedBy('local-motion', ['motion']) && isOn(env.DEV_START_MOTION, true),
      url: motionUrl,
      probe: `${motionUrl}/health`,
      script: 'services/motion/scripts/start.ps1',
      // It keeps answering /health after its model failed to load (status "error"), for example
      // when the text encoder was missing; a restart is the only way out, so dev:run does one.
      restartIfFailed: true,
      // The text encoder (~16.5 GB) runs on the GPU by default. MOTION_TEXT_ENCODER_DEVICE=cpu
      // saves that GPU memory but needs the same in system RAM, which a unified-memory machine
      // with most of its RAM carved out for the GPU (bija: 31.6 GB visible) may not have.
      args: [
        ...portArgs(motionUrl),
        ...(motionBackend === 'kimodo' ? ['-Backend', 'kimodo'] : []),
        ...(env.MOTION_TEXT_ENCODER_DEVICE
          ? ['-TextEncoderDevice', env.MOTION_TEXT_ENCODER_DEVICE]
          : []),
        ...(env.TEXT_ENCODERS_DIR ? ['-TextEncodersDir', env.TEXT_ENCODERS_DIR] : []),
        ...(env.MOTION_VENV ? ['-Venv', env.MOTION_VENV] : []),
      ],
    },
    {
      id: 'memory',
      label: 'memory engine (PostgreSQL in a wslc or Docker container)',
      enabled: isOn(env.MEMORY_ENABLED, true) && isOn(env.MEMORY_AUTOSTART, true),
      url: memoryUrl,
      probe: `${memoryUrl}/health`,
      script: 'services/memory/scripts/start.ps1',
      args: portArgs(memoryUrl),
    },
    {
      id: 'searxng',
      label: 'SearXNG web search (wslc or Docker container)',
      enabled: usedBy('local-searxng', ['search']),
      url: searxngUrl,
      probe: `${searxngUrl}/healthz`,
      script: 'services/searxng/scripts/start.ps1',
      args: portArgs(searxngUrl),
    },
    {
      id: 'coder',
      label: 'Coding runner (services/coder)',
      enabled:
        isOn(env.CODER_ENABLED, true) &&
        isOn(env.CODER_AUTOSTART, true) &&
        coderServer === 'local-coder-runner',
      url: coderUrl,
      probe: `${coderUrl}/v1/health`,
      script: 'services/coder/scripts/start.ps1',
      args: portArgs(coderUrl),
    },
    {
      id: 'switchboard',
      label: 'Switchboard event bus (services/switchboard)',
      enabled: isOn(env.SWITCHBOARD_ENABLED, true) && isOn(env.SWITCHBOARD_AUTOSTART, true),
      url: switchboardUrl,
      probe: `${switchboardUrl}/health`,
      script: 'services/switchboard/scripts/start.ps1',
      args: portArgs(switchboardUrl),
    },
    {
      id: 'temporal',
      label: 'Temporal workflow server (temporal.exe, SQLite)',
      enabled: workflowsOn && isOn(env.TEMPORAL_AUTOSTART, true),
      url: temporalUiUrl,
      probe: `${temporalUiUrl}/`,
      script: 'services/temporal/scripts/start.ps1',
      args: [
        '-Port',
        temporalPort,
        ...(new URL(temporalUiUrl).port ? ['-UiPort', new URL(temporalUiUrl).port] : []),
      ],
    },
    {
      id: 'workflows',
      label: 'Agent workflows service (services/workflows)',
      enabled: workflowsOn && isOn(env.WORKFLOWS_AUTOSTART, true),
      url: workflowsUrl,
      probe: `${workflowsUrl}/health`,
      script: 'services/workflows/scripts/start.ps1',
      args: portArgs(workflowsUrl),
    },
    {
      id: 'laya',
      label: 'Laya quick-decision model (services/laya)',
      enabled:
        isOn(env.LAYA_ENABLED, true) &&
        isOn(env.LAYA_AUTOSTART, true) &&
        usedBy('local-laya', ['decide']),
      url: layaUrl,
      // GET /health answers {"status": "ok", ...} once the server is up, even while a checkpoint loads.
      probe: `${layaUrl}/health`,
      script: 'services/laya/scripts/start.ps1',
      args: portArgs(layaUrl),
    },
  ];

  return services.map((service) => ({ ...service, script: resolve(repoRoot, service.script) }));
}

function portArgs(url) {
  const port = new URL(url).port;
  return port ? ['-Port', port] : [];
}

function isLocalUrl(url) {
  return LOCAL_HOSTS.has(new URL(url).hostname);
}

/** True when the server answers at all: llama-server returns 503 while a model loads. */
async function responds(probeUrl, fetchFn, timeoutMs) {
  return (await probe(probeUrl, fetchFn, timeoutMs)).answered;
}

/**
 * Whether the server answers, and the load error its health JSON reports (`status: "error"`,
 * as the motion service does when its model failed to load), if any.
 */
async function probe(probeUrl, fetchFn, timeoutMs) {
  let response;
  try {
    response = await fetchFn(probeUrl, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { answered: false, error: null };
  }
  try {
    const body = await response.json();
    if (body && typeof body === 'object' && body.status === 'error') {
      return {
        answered: true,
        error: typeof body.error === 'string' && body.error ? body.error : 'load failed',
      };
    }
  } catch {
    // Not JSON: answering is all we can tell.
  }
  return { answered: true, error: null };
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * PowerShell that starts `script` in its own hidden console and writes its process id to
 * `pidPath`.
 * Node's `detached` uses DETACHED_PROCESS, which leaves PowerShell (and a venv's python.exe
 * launcher) with no console at all: they exit or hang without output. Without `detached` the
 * service would share this terminal's console and die when it closes. Start-Process gives it
 * a console of its own, as slopcore does with CREATE_NO_WINDOW.
 */
export function buildStartCommand({ script, args, cwd, logPath, errPath, pidPath }) {
  // Windows PowerShell 5.1 joins -ArgumentList without quoting, so quote each item ourselves.
  const argumentList = ['-NoProfile', '-NonInteractive', '-File', script, ...args]
    .map((arg) => psQuote(`"${arg}"`))
    .join(', ');
  return [
    `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @(${argumentList})`,
    `-WorkingDirectory ${psQuote(cwd)} -WindowStyle Hidden`,
    `-RedirectStandardOutput ${psQuote(logPath)} -RedirectStandardError ${psQuote(errPath)} -PassThru;`,
    `Set-Content -LiteralPath ${psQuote(pidPath)} -Value $p.Id`,
  ].join(' ');
}

/**
 * Whether the shared model controller (aicontroller) runs the GPU servers. AICONTROLLER_URL
 * (default http://127.0.0.1:8200); AICONTROLLER_ENABLED: 1 requires it, 0 never uses it, anything
 * else (auto) uses it when GET /health answers {ok: true}. Mirrors app/main/src/aicontroller/bridge.ts.
 */
export async function controllerInUse(env, fetchFn = fetch, timeoutMs = 1500) {
  const mode = String(env.AICONTROLLER_ENABLED ?? '')
    .trim()
    .toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(mode)) return false;
  if (['1', 'true', 'on', 'yes', 'required'].includes(mode)) return true;
  const url = trimSlash(env.AICONTROLLER_URL?.trim() || 'http://127.0.0.1:8200');
  try {
    const response = await fetchFn(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const body = await response.json();
    return Boolean(body && typeof body === 'object' && body.ok === true);
  } catch {
    return false;
  }
}

/**
 * Whether the controller has a backend of that name (GET /v1/status lists them). False when it does
 * not answer or does not list it: the service is then started as before.
 */
export async function controllerHasBackend(env, backend, fetchFn = fetch, timeoutMs = 1500) {
  const url = trimSlash(env.AICONTROLLER_URL?.trim() || 'http://127.0.0.1:8200');
  try {
    const response = await fetchFn(`${url}/v1/status`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const body = await response.json();
    return Array.isArray(body?.backends) && body.backends.some((entry) => entry?.id === backend);
  } catch {
    return false;
  }
}

/**
 * The services whose servers the controller runs when it is in use, and the backend that runs each:
 * Echo's llama-server (the coder's is started by the app), and the motion service when the
 * controller has a `motion` backend. ASR and the rest are still started here.
 */
const CONTROLLER_SERVICE_BACKENDS = { llm: null, motion: 'motion' };

/**
 * Check each service and start the ones that are down. Returns one line per service:
 * running | started | restarted (it answered but its model had failed to load) | skipped | failed.
 */
export async function ensureLocalServices(
  repoRoot,
  env,
  {
    fetchFn = fetch,
    spawnSyncFn = spawnSync,
    platform = process.platform,
    logDir = join(repoRoot, '.dev-home', 'logs'),
    probeTimeoutMs = 1500,
    log = console,
  } = {},
) {
  const results = [];
  const controller = await controllerInUse(env, fetchFn, probeTimeoutMs);
  for (const service of describeLocalServices(repoRoot, env)) {
    const backend = CONTROLLER_SERVICE_BACKENDS[service.id];
    if (
      controller &&
      service.enabled &&
      backend !== undefined &&
      (backend === null || (await controllerHasBackend(env, backend, fetchFn, probeTimeoutMs)))
    ) {
      results.push({ id: service.id, status: 'skipped', reason: 'using aicontroller' });
      log.info?.(`[info] using aicontroller: not starting ${service.label}.`);
      continue;
    }
    if (!service.enabled) {
      results.push({
        id: service.id,
        status: 'skipped',
        reason: 'not needed with this configuration',
      });
      continue;
    }
    const state = await probe(service.probe, fetchFn, probeTimeoutMs);
    let restarting = false;
    if (state.answered) {
      const canRestart = service.restartIfFailed && isLocalUrl(service.url) && platform === 'win32';
      if (!state.error || !canRestart) {
        results.push({
          id: service.id,
          status: 'running',
          url: service.url,
          ...(state.error ? { error: state.error } : {}),
        });
        if (state.error)
          log.warn?.(
            `[warn] ${service.label} is running at ${service.url} but failed to load: ${state.error}`,
          );
        else log.info?.(`[info] ${service.label} is already running at ${service.url}`);
        continue;
      }
      log.warn?.(
        `[warn] ${service.label} at ${service.url} failed to load (${state.error}); restarting it.`,
      );
      const stopped = stopByPort(repoRoot, new URL(service.url).port, spawnSyncFn);
      if (!stopped) {
        results.push({
          id: service.id,
          status: 'failed',
          reason: `could not stop it to restart (it failed to load: ${state.error})`,
        });
        log.warn?.(`[warn] Could not stop ${service.label} to restart it.`);
        continue;
      }
      restarting = true;
    }
    if (!isLocalUrl(service.url)) {
      results.push({
        id: service.id,
        status: 'skipped',
        reason: `${service.url} is not on this machine`,
      });
      log.warn?.(
        `[warn] ${service.label} is not answering at ${service.url}, which is not on this machine; start it there.`,
      );
      continue;
    }
    if (platform !== 'win32') {
      results.push({
        id: service.id,
        status: 'skipped',
        reason: 'start scripts are PowerShell (Windows)',
      });
      log.warn?.(`[warn] ${service.label} is not running; start it with ${service.script}.`);
      continue;
    }
    if (service.missing) {
      results.push({ id: service.id, status: 'skipped', reason: `set ${service.missing}` });
      log.warn?.(
        `[warn] ${service.label} is not running and cannot be started: set ${service.missing} in .env.`,
      );
      continue;
    }

    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, `${service.id}.log`);
    const errPath = join(logDir, `${service.id}.err.log`);
    const pidPath = join(logDir, `${service.id}.pid`);
    rmSync(pidPath, { force: true });
    const command = buildStartCommand({
      script: service.script,
      args: service.args,
      cwd: repoRoot,
      logPath,
      errPath,
      pidPath,
    });
    // No pipes: the started service inherits the launcher's handles, and an inherited stdout
    // pipe would keep spawnSync waiting for as long as the service runs.
    const launched = spawnSyncFn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(command, 'utf16le').toString('base64'),
      ],
      {
        cwd: repoRoot,
        env: {
          ...env,
          AIEMBODIED_DIAGNOSTICS_SPOOL_DIR:
            env.AIEMBODIED_DIAGNOSTICS_SPOOL_DIR ??
            join(repoRoot, '.dev-home', 'diagnostics', 'spool'),
        },
        stdio: 'ignore',
        windowsHide: true,
        timeout: 30_000,
      },
    );
    let pid = Number.NaN;
    try {
      pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
    } catch {
      // No pid file: the launch failed.
    }
    if (launched.status !== 0 || !Number.isFinite(pid)) {
      const reason =
        launched.error?.message ?? `launcher exited with code ${launched.status} (see ${errPath})`;
      results.push({ id: service.id, status: 'failed', reason });
      log.warn?.(`[warn] Could not start ${service.label}: ${reason}`);
      continue;
    }
    results.push({
      id: service.id,
      status: restarting ? 'restarted' : 'started',
      url: service.url,
      logPath,
      pid,
    });
    log.info?.(
      `[info] ${restarting ? 'Restarted' : 'Started'} ${service.label} at ${service.url} (pid ${pid}, log: ${logPath})`,
    );
  }
  return results;
}

/** Stop whatever listens on `port` with scripts/stop-service.ps1; true when that succeeded. */
function stopByPort(repoRoot, port, spawnSyncFn) {
  const script = join(repoRoot, 'scripts', 'stop-service.ps1');
  const result = spawnSyncFn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-File', script, '-Port', String(port)],
    {
      cwd: repoRoot,
      stdio: 'ignore',
      windowsHide: true,
      timeout: 15_000,
    },
  );
  return result?.status === 0;
}

export function shouldStartServices(argv, env) {
  return !argv.includes('--no-services') && isOn(env.DEV_START_SERVICES, true);
}

/**
 * Check if a server is running by probing its health endpoint
 */
export async function isServerRunning(service, fetchFn = fetch, timeoutMs = 1000) {
  return await responds(service.probe, fetchFn, timeoutMs);
}

/**
 * Stop a server by port using PowerShell
 * Returns true if the server was running and stopped
 */
export async function stopServerByPort(
  port,
  { spawnSyncFn = spawnSync, platform = process.platform, log = console } = {},
) {
  if (platform !== 'win32') {
    log.warn(`[warn] Server stop is Windows-only (port ${port})`);
    return false;
  }

  const script = resolve(process.cwd(), 'scripts', 'stop-service.ps1');
  if (!existsSync(script)) {
    log.warn(`[warn] Stop script not found: ${script}`);
    return false;
  }

  try {
    const result = spawnSyncFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-File', script, '-Port', String(port)],
      { cwd: process.cwd(), stdio: 'pipe', windowsHide: true, timeout: 5000 },
    );

    if (result.status === 0) {
      log.info(`[info] Stopped server on port ${port}`);
      return true;
    } else {
      log.warn(
        `[warn] Failed to stop server on port ${port}: ${result.stderr?.toString().trim() || 'unknown error'}`,
      );
      return false;
    }
  } catch (error) {
    log.warn(`[warn] Error stopping server on port ${port}: ${error.message}`);
    return false;
  }
}

/**
 * Get the PID of a server listening on a port
 */
export async function getServerPid(port, { platform = process.platform } = {}) {
  if (platform !== 'win32') return null;

  try {
    const { spawnSync } = await import('node:child_process');
    const result = spawnSync(
      'powershell.exe',
      [
        `-Command "Get-NetTCPConnection -LocalPort ${port} -State Listen | Select-Object -First 1 -ExpandProperty OwningProcess"`,
      ],
      { cwd: process.cwd(), stdio: 'pipe', windowsHide: true, timeout: 3000 },
    );

    if (result.status === 0) {
      const pid = parseInt(result.stdout?.toString().trim(), 10);
      return Number.isFinite(pid) ? pid : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Get the process name for a PID
 */
export async function getProcessName(pid, { platform = process.platform } = {}) {
  if (platform !== 'win32' || !pid) return null;

  try {
    const { spawnSync } = await import('node:child_process');
    const result = spawnSync(
      'powershell.exe',
      [`-Command "(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).ProcessName"`],
      { cwd: process.cwd(), stdio: 'pipe', windowsHide: true, timeout: 3000 },
    );

    if (result.status === 0) {
      return result.stdout?.toString().trim() || null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Get the port from a service URL
 */
export function getServicePort(service) {
  try {
    return new URL(service.url).port;
  } catch {
    return null;
  }
}

/**
 * Stop all services that are currently running
 */
export async function stopRunningServices(services, options = {}) {
  const stopped = [];
  for (const service of services) {
    if (await isServerRunning(service, options.fetchFn, options.probeTimeoutMs || 1000)) {
      const port = getServicePort(service);
      if (port) {
        const wasRunning = await stopServerByPort(Number(port), options);
        if (wasRunning) {
          stopped.push({ id: service.id, port, label: service.label });
        }
      }
    }
  }
  return stopped;
}
