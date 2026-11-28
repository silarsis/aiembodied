import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent } from 'electron';
import type { ConfigSecretKey } from '../src/shared/config/config-manager-types.js';
import { DEFAULT_PROVIDER_SETTINGS } from '../src/shared/config/provider-settings.js';
import {
  builtInServers,
  defaultRoutes,
  resolveModelRouting,
} from '../src/shared/config/model-routing.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const dotenvConfigMock = vi.fn();

vi.mock('dotenv', () => ({
  default: { config: dotenvConfigMock },
}));

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

const initializeLoggerMock = vi.fn(() => ({ logger: mockLogger }));
vi.mock('../src/logging/logger.js', () => ({ initializeLogger: initializeLoggerMock }));

const diagnosticsTrackWindowMock = vi.fn();
const diagnosticsDisposeMock = vi.fn();
const createAppDiagnosticsMock = vi.fn(() => ({
  trackWindow: diagnosticsTrackWindowMock,
  dispose: diagnosticsDisposeMock,
}));

vi.mock('../src/logging/app-diagnostics.js', () => ({
  createAppDiagnostics: createAppDiagnosticsMock,
}));

// The diagnostics store runs a SQLite worker; bootstrap only needs its lifecycle calls.
vi.mock('../src/diagnostics/runtime.js', () => ({
  DiagnosticsRuntime: class {
    service = {};
    observers = {};
    initialize = vi.fn(async () => undefined);
    observeSwitchboard = vi.fn();
    observe = vi.fn(async () => false);
    close = vi.fn(async () => undefined);
  },
}));

const loadMock = vi.fn();
const getConfigMock = vi.fn();
const getRendererConfigMock = vi.fn();
const getSecretMock = vi.fn();
const setSecretMock = vi.fn();
const testSecretMock = vi.fn();
const setAudioDevicePreferencesMock = vi.fn();
const loadPreferencesMock = vi.fn();
const savePreferencesMock = vi.fn();

const ConfigManagerMock = vi.fn(function () {
  return {
    load: loadMock,
    getConfig: getConfigMock,
    getRendererConfig: getRendererConfigMock,
    getSecret: getSecretMock,
    setSecret: setSecretMock,
    testSecret: testSecretMock,
    setAudioDevicePreferences: setAudioDevicePreferencesMock,
    getServerKey: (id: string) =>
      id === 'openai'
        ? (getConfigMock() as { realtimeApiKey?: string } | undefined)?.realtimeApiKey
        : undefined,
    getModelRoutingView: () => {
      const models = (getConfigMock() as { models: ReturnType<typeof testRouting> }).models;
      return {
        servers: models.servers.map((server) => ({ ...server, hasKey: false })),
        routes: models.routes,
      };
    },
    getCoding: () =>
      (getConfigMock() as { coding?: unknown } | undefined)?.coding ?? { workspaces: [] },
  };
});

function testRouting() {
  return resolveModelRouting(
    builtInServers({
      providers: DEFAULT_PROVIDER_SETTINGS,
      comfyUiBaseUrl: 'http://127.0.0.1:8188',
    }),
    defaultRoutes(DEFAULT_PROVIDER_SETTINGS, 'off'),
  );
}

class ConfigValidationErrorMock extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

vi.mock('../src/config/config-manager.js', () => ({
  ConfigManager: ConfigManagerMock,
  ConfigValidationError: ConfigValidationErrorMock,
}));

vi.mock('../src/config/keytar-secret-store.js', () => ({
  KeytarSecretStore: vi.fn(),
}));

vi.mock('../src/config/secret-store.js', () => ({
  InMemorySecretStore: vi.fn(),
}));

const FilePreferencesStoreMock = vi.fn(function () {
  return {
    load: loadPreferencesMock,
    save: savePreferencesMock,
  };
});

vi.mock('../src/config/preferences-store.js', () => ({
  FilePreferencesStore: FilePreferencesStoreMock,
}));

const createSessionMock = vi.fn();
const appendMessageMock = vi.fn();
const listSessionsMock = vi.fn();
const listMessagesMock = vi.fn();
const getSessionWithMessagesMock = vi.fn();
const deleteSessionMock = vi.fn();
const deleteMessagesMock = vi.fn();
const setValueMock = vi.fn();
const getValueMock = vi.fn();
const deleteValueMock = vi.fn();
const exportDataMock = vi.fn();
const importDataMock = vi.fn();
const memoryStoreDisposeMock = vi.fn();

const MemoryStoreMock = vi.fn(function () {
  return {
    createSession: createSessionMock,
    appendMessage: appendMessageMock,
    listSessions: listSessionsMock,
    listMessages: listMessagesMock,
    getSessionWithMessages: getSessionWithMessagesMock,
    deleteSession: deleteSessionMock,
    deleteMessages: deleteMessagesMock,
    setValue: setValueMock,
    getValue: getValueMock,
    deleteValue: deleteValueMock,
    deleteReadingNotes: vi.fn(),
    exportData: exportDataMock,
    importData: importDataMock,
    listVrmPoses: vi.fn(() => []),
    createVrmPose: vi.fn(),
    getVrmPose: vi.fn(() => null),
    deleteVrmPose: vi.fn(),
    dispose: memoryStoreDisposeMock,
    get database() {
      return {
        prepare: vi.fn(() => ({
          run: vi.fn(),
          get: vi.fn(),
          all: vi.fn(() => []),
        })),
      };
    },
  };
});

vi.mock('../src/memory/index.js', () => ({
  MemoryStore: MemoryStoreMock,
}));

// Long-term memory talks to services/memory over HTTP; the bootstrap tests don't need it.
vi.mock('../src/memory-engine/index.js', () => ({
  memoryEngineSettings: () => ({ enabled: false, url: 'http://127.0.0.1:8194' }),
  setupMemoryEngine: () => null,
  activeAgent: () => ({ name: 'assistant', id: null }),
  createMemoryTools: () => [],
  registerMemoryEngineIpc: () => undefined,
}));

const resolvePreloadScriptPathMock = vi.fn();
const resolveRendererEntryPointMock = vi.fn();

class RuntimeResourceNotFoundErrorDouble extends Error {
  constructor(
    message: string,
    public readonly attempted: string[],
  ) {
    super(message);
    this.name = 'RuntimeResourceNotFoundError';
  }
}

vi.mock('../src/runtime-paths.js', () => ({
  resolvePreloadScriptPath: resolvePreloadScriptPathMock,
  resolveRendererEntryPoint: resolveRendererEntryPointMock,
  webRootFor: () => null,
  RuntimeResourceNotFoundError: RuntimeResourceNotFoundErrorDouble,
}));

class WakeWordServiceDouble extends EventEmitter {
  start = vi.fn();
  dispose = vi.fn().mockResolvedValue(undefined);
  constructor(public readonly options: unknown) {
    super();
  }
}

const wakeWordServiceInstances: WakeWordServiceDouble[] = [];
function createWakeWordServiceInstance(options: unknown) {
  const instance = new WakeWordServiceDouble(options);
  wakeWordServiceInstances.push(instance);
  return instance;
}
const WakeWordServiceMock = vi.fn(createWakeWordServiceInstance);

vi.mock('../src/wake-word/wake-word-service.js', () => ({
  WakeWordService: WakeWordServiceMock,
}));

class CrashGuardDouble {
  watch = vi.fn();
  notifyAppQuitting = vi.fn();
  constructor(public readonly options: unknown) {}
}

const crashGuardInstances: CrashGuardDouble[] = [];
function createCrashGuardInstance(options: unknown) {
  const instance = new CrashGuardDouble(options);
  crashGuardInstances.push(instance);
  return instance;
}
const CrashGuardMock = vi.fn(createCrashGuardInstance);

vi.mock('../src/crash-guard.js', () => ({
  CrashGuard: CrashGuardMock,
}));

interface MockBrowserWindow extends EventEmitter {
  loadFile: ReturnType<typeof vi.fn>;
  isDestroyed: ReturnType<typeof vi.fn>;
  isMinimized: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  webContents: EventEmitter & { send: ReturnType<typeof vi.fn> };
}

const createdWindows: MockBrowserWindow[] = [];
let getAllWindowsResult: MockBrowserWindow[] = createdWindows;

const BrowserWindowMock = vi.fn(function () {
  const windowEmitter = new EventEmitter() as MockBrowserWindow;
  const webContents = new EventEmitter() as MockBrowserWindow['webContents'];
  webContents.send = vi.fn();
  windowEmitter.webContents = webContents;
  windowEmitter.loadFile = vi.fn(() => Promise.resolve());
  windowEmitter.isDestroyed = vi.fn(() => false);
  windowEmitter.isMinimized = vi.fn(() => false);
  windowEmitter.restore = vi.fn();
  windowEmitter.focus = vi.fn();
  windowEmitter.destroy = vi.fn();
  createdWindows.push(windowEmitter);
  return windowEmitter;
});

BrowserWindowMock.getAllWindows = vi.fn(() => getAllWindowsResult);

const dialogMock = { showErrorBox: vi.fn() };
const ipcMainMock = {
  handle: vi.fn(),
  on: vi.fn(),
};

const appEmitter = Object.assign(new EventEmitter(), {
  whenReady: vi.fn<() => Promise<void>>(),
  requestSingleInstanceLock: vi.fn(() => true),
  quit: vi.fn(),
  getPath: vi.fn(() => '/tmp/aiembodied-test'),
  getVersion: vi.fn(() => '0.0.0-test'),
  isPackaged: false,
});

const trayDestroyMock = vi.fn();
const TrayMock = vi.fn(function () {
  return { destroy: trayDestroyMock };
});

const nativeImageMock = {
  createFromDataURL: vi.fn(() => ({ isEmpty: () => false })),
  createEmpty: vi.fn(() => ({ isEmpty: () => true })),
};

const menuBuildFromTemplateMock = vi.fn(() => ({}));

let suspendHandler: (() => void) | null = null;
let resumeHandler: (() => void) | null = null;

const powerMonitorMock = {
  on: vi.fn((event: string, handler: () => void) => {
    if (event === 'suspend') {
      suspendHandler = handler;
    } else if (event === 'resume') {
      resumeHandler = handler;
    }
  }),
  triggerSuspend: async () => {
    if (suspendHandler) {
      await suspendHandler();
    }
  },
  triggerResume: async () => {
    if (resumeHandler) {
      await resumeHandler();
    }
  },
};

vi.mock('electron', () => ({
  app: appEmitter,
  BrowserWindow: BrowserWindowMock,
  dialog: dialogMock,
  ipcMain: ipcMainMock,
  Tray: TrayMock,
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
  Menu: { buildFromTemplate: menuBuildFromTemplateMock },
  nativeImage: nativeImageMock,
  powerMonitor: powerMonitorMock,
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
}));

class AvatarModelServiceDouble {
  listModels = vi.fn().mockResolvedValue([]);
  getActiveModel = vi.fn().mockResolvedValue(null);
  setActiveModel = vi.fn().mockResolvedValue(null);
  uploadModel = vi.fn().mockResolvedValue({ model: { id: 'vrm-uploaded' } });
  deleteModel = vi.fn().mockResolvedValue(undefined);
  loadModelBinary = vi.fn().mockResolvedValue(new ArrayBuffer(0));
  listActiveModelBones = vi.fn().mockResolvedValue([]);
  seedDefaultModelIfMissing = vi.fn().mockResolvedValue(undefined);

  constructor(public readonly options: unknown) {}
}

const avatarModelServiceInstances: AvatarModelServiceDouble[] = [];
function createAvatarModelServiceInstance(options: unknown) {
  const instance = new AvatarModelServiceDouble(options);
  avatarModelServiceInstances.push(instance);
  return instance;
}

const AvatarModelServiceMock = vi.fn(createAvatarModelServiceInstance);

vi.mock('../src/avatar/avatar-model-service.js', () => ({
  AvatarModelService: AvatarModelServiceMock,
}));

class AvatarAnimationServiceDouble {
  listAnimations = vi.fn().mockResolvedValue([]);
  uploadAnimation = vi.fn().mockResolvedValue({ animation: { id: 'vrma-uploaded' } });
  deleteAnimation = vi.fn().mockResolvedValue(undefined);
  loadAnimationBinary = vi.fn().mockResolvedValue(new ArrayBuffer(0));

  constructor(public readonly options: unknown) {}
}

const avatarAnimationServiceInstances: AvatarAnimationServiceDouble[] = [];
function createAvatarAnimationServiceInstance(options: unknown) {
  const instance = new AvatarAnimationServiceDouble(options);
  avatarAnimationServiceInstances.push(instance);
  return instance;
}

const AvatarAnimationServiceMock = vi.fn(createAvatarAnimationServiceInstance);

vi.mock('../src/avatar/avatar-animation-service.js', () => ({
  AvatarAnimationService: AvatarAnimationServiceMock,
}));

class VrmaGenerationServiceDouble {
  generateAnimation = vi.fn().mockResolvedValue({ animation: { id: 'vrma-generated' } });

  constructor(public readonly options: unknown) {}
}

const vrmaGenerationServiceInstances: VrmaGenerationServiceDouble[] = [];
function createVrmaGenerationServiceInstance(options: unknown) {
  const instance = new VrmaGenerationServiceDouble(options);
  vrmaGenerationServiceInstances.push(instance);
  return instance;
}

const VrmaGenerationServiceMock = vi.fn(createVrmaGenerationServiceInstance);

vi.mock('../src/avatar/vrma-generation-service.js', () => ({
  VrmaGenerationService: VrmaGenerationServiceMock,
}));

// Keep the bootstrap tests off the network: a real motion service on MOTION_SERVICE_URL would
// otherwise answer /health and route animation generation through it.
vi.mock('../src/avatar/motion/local-motion-client.js', () => ({
  LocalMotionClient: vi.fn(function () {
    return {
      health: vi.fn().mockResolvedValue(null),
      generateClip: vi.fn().mockRejectedValue(new Error('motion service unavailable in tests')),
      stream: vi.fn(),
    };
  }),
}));

const autoLaunchSyncMock = vi.fn<() => Promise<boolean>>();
const autoLaunchIsEnabledMock = vi.fn<() => Promise<boolean>>();

const AutoLaunchManagerMock = vi.fn(function () {
  return {
    sync: autoLaunchSyncMock,
    isEnabled: autoLaunchIsEnabledMock,
  };
});

const createDevTrayDestroyMock = vi.fn();
const createDevTrayMock = vi.fn(() =>
  Promise.resolve({ destroy: createDevTrayDestroyMock } as unknown as ReturnType<typeof TrayMock>),
);

vi.mock('../src/lifecycle/auto-launch.js', () => ({
  AutoLaunchManager: AutoLaunchManagerMock,
}));

vi.mock('../src/lifecycle/dev-tray.js', () => ({
  createDevTray: createDevTrayMock,
}));

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

async function waitForExpect(assertion: () => void, timeoutMs = 250): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() <= deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  throw lastError ?? new Error('waitForExpect timed out');
}

describe('main process bootstrap', () => {
  let whenReadyDeferred: Deferred<void>;

  beforeEach(() => {
    vi.resetModules();
    process.env.NODE_ENV = 'test';
    // Agent time (the workflows service) is tested apart; here it stays off so prompts and the network are as before.
    process.env.WORKFLOWS_ENABLED = '0';

    dotenvConfigMock.mockClear();
    initializeLoggerMock.mockClear();
    createAppDiagnosticsMock.mockClear();
    diagnosticsTrackWindowMock.mockReset();
    diagnosticsDisposeMock.mockReset();
    createAppDiagnosticsMock.mockImplementation(() => ({
      trackWindow: diagnosticsTrackWindowMock,
      dispose: diagnosticsDisposeMock,
    }));

    loadMock.mockReset();
    getConfigMock.mockReset();
    getRendererConfigMock.mockReset();
    getSecretMock.mockReset();
    setSecretMock.mockReset();
    testSecretMock.mockReset();
    setAudioDevicePreferencesMock.mockReset();
    loadPreferencesMock.mockReset();
    savePreferencesMock.mockReset();
    FilePreferencesStoreMock.mockReset();
    ConfigManagerMock.mockClear();

    WakeWordServiceMock.mockReset();
    WakeWordServiceMock.mockImplementation(createWakeWordServiceInstance);
    wakeWordServiceInstances.length = 0;

    AvatarModelServiceMock.mockReset();
    AvatarModelServiceMock.mockImplementation(createAvatarModelServiceInstance);
    avatarModelServiceInstances.length = 0;

    AvatarAnimationServiceMock.mockReset();
    AvatarAnimationServiceMock.mockImplementation(createAvatarAnimationServiceInstance);
    avatarAnimationServiceInstances.length = 0;

    VrmaGenerationServiceMock.mockReset();
    VrmaGenerationServiceMock.mockImplementation(createVrmaGenerationServiceInstance);
    vrmaGenerationServiceInstances.length = 0;

    CrashGuardMock.mockReset();
    CrashGuardMock.mockImplementation(createCrashGuardInstance);
    crashGuardInstances.length = 0;

    resolvePreloadScriptPathMock.mockReset();
    resolveRendererEntryPointMock.mockReset();
    resolvePreloadScriptPathMock.mockReturnValue({
      path: '/tmp/aiembodied-test/preload.js',
      attempted: ['/tmp/aiembodied-test/preload.js'],
      usedIndex: 0,
    });
    resolveRendererEntryPointMock.mockReturnValue({
      path: '/tmp/aiembodied-test/renderer/index.html',
      attempted: ['/tmp/aiembodied-test/renderer/index.html'],
      usedIndex: 0,
    });

    createdWindows.length = 0;
    getAllWindowsResult = createdWindows;
    BrowserWindowMock.mockClear();
    (BrowserWindowMock.getAllWindows as ReturnType<typeof vi.fn>).mockClear();

    dialogMock.showErrorBox.mockReset();
    ipcMainMock.handle.mockReset();
    ipcMainMock.on.mockReset();

    appEmitter.removeAllListeners();
    appEmitter.whenReady.mockReset();
    appEmitter.requestSingleInstanceLock.mockReset();
    appEmitter.quit.mockReset();
    appEmitter.getPath.mockReset();
    appEmitter.getPath.mockImplementation((name: string) =>
      name === 'exe' ? '/tmp/aiembodied-test/app.exe' : '/tmp/aiembodied-test',
    );
    appEmitter.isPackaged = false;

    whenReadyDeferred = createDeferred<void>();
    appEmitter.whenReady.mockImplementation(() => whenReadyDeferred.promise);
    appEmitter.requestSingleInstanceLock.mockReturnValue(true);

    mockLogger.info.mockReset();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockLogger.debug.mockReset();

    MemoryStoreMock.mockClear();
    createSessionMock.mockReset();
    appendMessageMock.mockReset();
    listSessionsMock.mockReset();
    listMessagesMock.mockReset();
    getSessionWithMessagesMock.mockReset();
    deleteSessionMock.mockReset();
    deleteMessagesMock.mockReset();
    setValueMock.mockReset();
    getValueMock.mockReset();
    deleteValueMock.mockReset();
    exportDataMock.mockReset();
    importDataMock.mockReset();
    memoryStoreDisposeMock.mockReset();
    listSessionsMock.mockReturnValue([]);
    listMessagesMock.mockReturnValue([]);
    getSessionWithMessagesMock.mockReturnValue(null);
    getValueMock.mockReturnValue(null);

    AutoLaunchManagerMock.mockClear();
    autoLaunchSyncMock.mockReset();
    autoLaunchIsEnabledMock.mockReset();
    autoLaunchSyncMock.mockResolvedValue(false);
    autoLaunchIsEnabledMock.mockResolvedValue(false);

    createDevTrayMock.mockClear();
    createDevTrayDestroyMock.mockReset();
    createDevTrayMock.mockImplementation(() =>
      Promise.resolve({ destroy: createDevTrayDestroyMock } as unknown as ReturnType<
        typeof TrayMock
      >),
    );

    TrayMock.mockClear();
    trayDestroyMock.mockReset();
    nativeImageMock.createFromDataURL.mockClear();
    nativeImageMock.createEmpty.mockClear();
    menuBuildFromTemplateMock.mockClear();
  });

  it('quits when another instance already holds the lock', async () => {
    appEmitter.requestSingleInstanceLock.mockReturnValue(false);

    const config = {
      realtimeApiKey: 'rt-key',
      comfyUiBaseUrl: 'http://127.0.0.1:8188',
      conversationBackend: 'local',
      providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
      webSearch: { provider: 'off' },
      models: testRouting(),
      featureFlags: {},
      wakeWord: {
        model: 'hey_jarvis',
        keywordLabel: 'Hey Jarvis',
        threshold: 0.6,
        cooldownMs: 750,
      },
      metrics: {
        enabled: false,
        host: '127.0.0.1',
        port: 9477,
        path: '/metrics',
      },
    } as const;

    loadMock.mockResolvedValue(config);
    getConfigMock.mockReturnValue(config);

    await import('../src/main.js');

    expect(appEmitter.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Another instance of aiembodied is already running. Quitting.',
    );
    expect(appEmitter.quit).toHaveBeenCalledTimes(1);

    whenReadyDeferred.resolve();
    await whenReadyDeferred.promise;
    await flushPromises();
  });

  it('initializes wake word service, ipc handlers, and window lifecycle on ready', async () => {
    const baseConfig = {
      realtimeApiKey: 'rt-key',
      comfyUiBaseUrl: 'http://127.0.0.1:8188',
      conversationBackend: 'local',
      providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
      webSearch: { provider: 'off' },
      models: testRouting(),
      audioInputDeviceId: undefined,
      audioOutputDeviceId: undefined,
      featureFlags: {},
      wakeWord: {
        model: 'hey_jarvis',
        keywordLabel: 'Hey Jarvis',
        threshold: 0.5,
        cooldownMs: 900,
        deviceIndex: 1,
      },
      metrics: {
        enabled: false,
        host: '127.0.0.1',
        port: 9477,
        path: '/metrics',
      },
    } as const;

    let currentConfig = { ...baseConfig };

    loadMock.mockResolvedValue(baseConfig);
    getConfigMock.mockImplementation(() => currentConfig);
    getRendererConfigMock.mockReturnValue({ hasRealtimeApiKey: true });
    setAudioDevicePreferencesMock.mockImplementation(async () => ({ hasRealtimeApiKey: true }));
    setSecretMock.mockImplementation(async (_key: string, value: string) => {
      currentConfig = { ...currentConfig, realtimeApiKey: value };
      return { hasRealtimeApiKey: true };
    });
    testSecretMock.mockResolvedValue({ ok: true });

    const serviceReady = createDeferred<void>();
    WakeWordServiceMock.mockImplementation(function (options: unknown) {
      const instance = createWakeWordServiceInstance(options);
      serviceReady.resolve();
      return instance;
    });

    await import('../src/main.js');

    expect(dotenvConfigMock).toHaveBeenCalledTimes(1);
    const envConfigCall = dotenvConfigMock.mock.calls[0]?.[0];
    expect(typeof envConfigCall?.path).toBe('string');
    const normalizedEnvPath = (envConfigCall?.path as string).replace(/\\/g, '/');
    expect(/^(?:\/[\s\S]*|[A-Za-z]:\/)/.test(normalizedEnvPath)).toBe(true);
    expect(normalizedEnvPath).toMatch(/\/\.env$/);

    whenReadyDeferred.resolve();
    await whenReadyDeferred.promise;
    await flushPromises();
    await waitForExpect(() => expect(createdWindows).toHaveLength(1));
    expect(WakeWordServiceMock).not.toHaveBeenCalled();
    const listeningHandler = new Map(ipcMainMock.handle.mock.calls).get('wake-word:set-listening');
    expect(typeof listeningHandler).toBe('function');
    expect(() => listeningHandler?.({}, 'false')).toThrow('enabled or disabled');
    await listeningHandler?.({}, true);
    await serviceReady.promise;

    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(AutoLaunchManagerMock).toHaveBeenCalledWith({
      logger: mockLogger,
      appName: 'AI Embodied Assistant',
      appPath: '/tmp/aiembodied-test/app.exe',
    });
    expect(autoLaunchSyncMock).toHaveBeenCalledWith(false);
    expect(createDevTrayMock).toHaveBeenCalledTimes(1);
    expect(WakeWordServiceMock).toHaveBeenCalledTimes(1);
    expect(WakeWordServiceMock.mock.calls[0][0]).toMatchObject({
      logger: mockLogger,
      cooldownMs: baseConfig.wakeWord.cooldownMs,
      minConfidence: baseConfig.wakeWord.threshold,
    });

    const wakeWordService = wakeWordServiceInstances[0];
    expect(wakeWordService.start).toHaveBeenCalledWith({
      modelPaths: {
        melspectrogram: expect.stringMatching(/assets[\\/]wake-word[\\/]melspectrogram\.onnx$/),
        embedding: expect.stringMatching(/assets[\\/]wake-word[\\/]embedding_model\.onnx$/),
        wakeWord: expect.stringMatching(/assets[\\/]wake-word[\\/]hey_jarvis_v0\.1\.onnx$/),
      },
      keywordLabel: baseConfig.wakeWord.keywordLabel,
      threshold: baseConfig.wakeWord.threshold,
      deviceIndex: baseConfig.wakeWord.deviceIndex,
    });

    expect(BrowserWindowMock).toHaveBeenCalledTimes(1);
    expect(BrowserWindowMock.mock.calls[0]?.[0]).toMatchObject({
      webPreferences: expect.objectContaining({
        preload: '/tmp/aiembodied-test/preload.js',
      }),
    });
    const mainWindow = createdWindows[0];
    expect(diagnosticsTrackWindowMock).toHaveBeenCalledWith(mainWindow);
    expect(mainWindow.loadFile).toHaveBeenCalledWith('/tmp/aiembodied-test/renderer/index.html');

    expect(crashGuardInstances).toHaveLength(1);
    expect(crashGuardInstances[0].watch).toHaveBeenCalledWith(mainWindow);

    expect(ipcMainMock.on).toHaveBeenCalledWith('diagnostics:preload-log', expect.any(Function));
    const diagnosticsHandler = ipcMainMock.on.mock.calls.find(
      (call) => call[0] === 'diagnostics:preload-log',
    )?.[1];
    expect(typeof diagnosticsHandler).toBe('function');
    diagnosticsHandler?.(
      {},
      { level: 'warn', message: 'preload warning', meta: { context: 'preload' }, ts: 1700000000 },
    );
    expect(mockLogger.warn).toHaveBeenCalledWith('preload warning', {
      from: 'preload',
      context: 'preload',
      ts: 1700000000,
    });

    const handleEntries = new Map(
      ipcMainMock.handle.mock.calls.map(([channel, handler]) => [channel, handler]),
    );
    // Animation clips follow Thinking (the local model) unless pointed elsewhere.
    expect(mockLogger.info).toHaveBeenCalledWith('Animation clip generation ready.', {
      model: 'qwen-next-flash',
    });

    const expectedConfigChannels = [
      'config:get',
      'config:get-secret',
      'config:set-secret',
      'config:test-secret',
      'config:set-audio-devices',
      'config:clear-secret',
      'config:set-providers',
    ];
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Initializing configuration bridge IPC handlers.',
      expect.objectContaining({ channels: expectedConfigChannels }),
    );
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Configuration bridge IPC handlers registered.',
      expect.objectContaining({ channels: expectedConfigChannels }),
    );

    const configHandler = handleEntries.get('config:get');
    expect(typeof configHandler).toBe('function');
    await expect(configHandler?.({} as unknown as IpcMainInvokeEvent)).resolves.toEqual({
      hasRealtimeApiKey: true,
    });

    const secretHandler = handleEntries.get('config:get-secret');
    expect(typeof secretHandler).toBe('function');
    getSecretMock.mockResolvedValueOnce('secret');
    await expect(secretHandler?.({}, 'realtimeApiKey')).resolves.toBe('secret');
    expect(getSecretMock).toHaveBeenCalledWith('realtimeApiKey');

    const setSecretHandler = handleEntries.get('config:set-secret');
    expect(typeof setSecretHandler).toBe('function');
    await expect(
      setSecretHandler?.({}, { key: 'realtimeApiKey', value: 'next-key' }),
    ).resolves.toEqual({
      hasRealtimeApiKey: true,
    });
    expect(setSecretMock).toHaveBeenCalledWith('realtimeApiKey', 'next-key');

    // A new key rebuilds the helpers that use it (Pose generation is on OpenAI by default); Animation
    // clips run on the local Thinking model, so the key leaves them alone.
    expect(
      mockLogger.info.mock.calls.filter(([message]) => message === 'Pose generation ready.'),
    ).toHaveLength(2);
    expect(
      mockLogger.info.mock.calls.filter(
        ([message]) => message === 'Animation clip generation ready.',
      ),
    ).toHaveLength(1);

    expect(vrmaGenerationServiceInstances).toHaveLength(1);

    const testSecretHandler = handleEntries.get('config:test-secret');
    expect(typeof testSecretHandler).toBe('function');
    await expect(testSecretHandler?.({}, 'realtimeApiKey')).resolves.toEqual({ ok: true });
    expect(testSecretMock).toHaveBeenCalledWith('realtimeApiKey');

    const deviceHandler = handleEntries.get('config:set-audio-devices');
    expect(typeof deviceHandler).toBe('function');
    await deviceHandler?.({}, { audioInputDeviceId: 'mic', audioOutputDeviceId: 'spk' });
    expect(setAudioDevicePreferencesMock).toHaveBeenCalledWith({
      audioInputDeviceId: 'mic',
      audioOutputDeviceId: 'spk',
    });

    expect(typeof handleEntries.get('realtime:mint-ephemeral-token')).toBe('function');

    expect(typeof handleEntries.get('conversation:get-history')).toBe('function');
    expect(typeof handleEntries.get('conversation:append-message')).toBe('function');
    const metricsHandler = handleEntries.get('metrics:observe-latency');
    expect(typeof metricsHandler).toBe('function');
    const metricsResult = metricsHandler?.({}, { metric: 'wake_to_capture_ms', valueMs: 100 });
    expect(metricsResult).toBe(false);

    const avatarModelService = avatarModelServiceInstances[avatarModelServiceInstances.length - 1];
    expect(avatarModelService).toBeDefined();
    expect(avatarModelService?.options).toMatchObject({
      logger: mockLogger,
      modelsDirectory: expect.stringContaining('vrm-models'),
    });

    const listModelsHandler = handleEntries.get('avatar-model:list');
    expect(typeof listModelsHandler).toBe('function');
    await expect(listModelsHandler?.({})).resolves.toEqual([]);
    expect(avatarModelService?.listModels).toHaveBeenCalledTimes(1);

    const getActiveModelHandler = handleEntries.get('avatar-model:get-active');
    expect(typeof getActiveModelHandler).toBe('function');
    // The avatar registry reads the active model too (every time something asks who is where), so count this call only.
    const activeModelCallsBefore = vi.mocked(avatarModelService?.getActiveModel as () => unknown)
      .mock.calls.length;
    await expect(getActiveModelHandler?.({})).resolves.toBeNull();
    expect(
      vi.mocked(avatarModelService?.getActiveModel as () => unknown).mock.calls.length -
        activeModelCallsBefore,
    ).toBe(1);

    const setActiveModelHandler = handleEntries.get('avatar-model:set-active');
    expect(typeof setActiveModelHandler).toBe('function');
    await expect(setActiveModelHandler?.({}, 'vrm-2')).resolves.toBeNull();
    expect(avatarModelService?.setActiveModel).toHaveBeenCalledWith('vrm-2');

    const uploadModelHandler = handleEntries.get('avatar-model:upload');
    expect(typeof uploadModelHandler).toBe('function');
    await expect(
      uploadModelHandler?.({}, { fileName: 'model.vrm', data: 'AAAA' }),
    ).resolves.toEqual({ model: { id: 'vrm-uploaded' } });
    expect(avatarModelService?.uploadModel).toHaveBeenCalledWith({
      fileName: 'model.vrm',
      data: 'AAAA',
    });

    const deleteModelHandler = handleEntries.get('avatar-model:delete');
    expect(typeof deleteModelHandler).toBe('function');
    await expect(deleteModelHandler?.({}, 'vrm-3')).resolves.toBe(true);
    expect(avatarModelService?.deleteModel).toHaveBeenCalledWith('vrm-3');

    const loadModelBinaryHandler = handleEntries.get('avatar-model:load');
    expect(typeof loadModelBinaryHandler).toBe('function');
    await expect(loadModelBinaryHandler?.({}, 'vrm-4')).resolves.toBeInstanceOf(ArrayBuffer);
    expect(avatarModelService?.loadModelBinary).toHaveBeenCalledWith('vrm-4');

    const avatarAnimationService =
      avatarAnimationServiceInstances[avatarAnimationServiceInstances.length - 1];
    expect(avatarAnimationService).toBeDefined();
    expect(avatarAnimationService?.options).toMatchObject({
      logger: mockLogger,
      animationsDirectory: expect.stringContaining('vrma-animations'),
    });

    const vrmaGenerationService =
      vrmaGenerationServiceInstances[vrmaGenerationServiceInstances.length - 1];
    expect(vrmaGenerationService).toBeDefined();
    expect(vrmaGenerationService?.options).toMatchObject({
      logger: mockLogger,
      animationService: expect.anything(),
      client: expect.objectContaining({
        responses: expect.objectContaining({
          create: expect.any(Function),
        }),
      }),
    });

    const listAnimationsHandler = handleEntries.get('avatar-animation:list');
    expect(typeof listAnimationsHandler).toBe('function');
    await expect(listAnimationsHandler?.({})).resolves.toEqual([]);
    expect(avatarAnimationService?.listAnimations).toHaveBeenCalledTimes(1);

    const uploadAnimationHandler = handleEntries.get('avatar-animation:upload');
    expect(typeof uploadAnimationHandler).toBe('function');
    await expect(
      uploadAnimationHandler?.({}, { fileName: 'idle.vrma', data: 'AAAA' }),
    ).resolves.toEqual({ animation: { id: 'vrma-uploaded' } });
    expect(avatarAnimationService?.uploadAnimation).toHaveBeenCalledWith({
      fileName: 'idle.vrma',
      data: 'AAAA',
    });

    const generateAnimationHandler = handleEntries.get('avatar-animation:generate');
    expect(typeof generateAnimationHandler).toBe('function');
    await expect(generateAnimationHandler?.({}, { prompt: 'Wave hello' })).resolves.toEqual({
      animation: { id: 'vrma-generated' },
    });
    expect(avatarModelService?.listActiveModelBones).toHaveBeenCalledTimes(1);
    expect(
      vrmaGenerationServiceInstances[vrmaGenerationServiceInstances.length - 1]?.generateAnimation,
    ).toHaveBeenCalledWith({
      prompt: 'Wave hello',
      bones: [],
    });

    const deleteAnimationHandler = handleEntries.get('avatar-animation:delete');
    expect(typeof deleteAnimationHandler).toBe('function');
    await expect(deleteAnimationHandler?.({}, 'vrma-1')).resolves.toBe(true);
    expect(avatarAnimationService?.deleteAnimation).toHaveBeenCalledWith('vrma-1');

    const loadAnimationBinaryHandler = handleEntries.get('avatar-animation:load');
    expect(typeof loadAnimationBinaryHandler).toBe('function');
    await expect(loadAnimationBinaryHandler?.({}, 'vrma-2')).resolves.toBeInstanceOf(ArrayBuffer);
    expect(avatarAnimationService?.loadAnimationBinary).toHaveBeenCalledWith('vrma-2');

    const listPosesHandler = handleEntries.get('avatar-pose:list');
    expect(typeof listPosesHandler).toBe('function');
    await expect(listPosesHandler?.({})).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'builtin:relaxed-neutral', builtIn: true }),
      ]),
    );

    const generatePoseHandler = handleEntries.get('avatar-pose:generate');
    expect(typeof generatePoseHandler).toBe('function');

    const deletePoseHandler = handleEntries.get('avatar-pose:delete');
    expect(typeof deletePoseHandler).toBe('function');

    const loadPoseHandler = handleEntries.get('avatar-pose:load');
    expect(typeof loadPoseHandler).toBe('function');

    const triggerBehaviorHandler = handleEntries.get('avatar:trigger-behavior');
    expect(typeof triggerBehaviorHandler).toBe('function');
    await expect(triggerBehaviorHandler?.({}, 'greet_face')).resolves.toBe(true);
    expect(
      mockLogger.info.mock.calls.some(
        ([message, meta]) =>
          message === 'Avatar behavior cue requested.' &&
          (meta as { cue?: string })?.cue === 'greet_face',
      ),
    ).toBe(true);
    expect(
      mainWindow.webContents.send.mock.calls.some(
        ([channel, payload]) =>
          channel === 'camera:detection' && (payload as { cue?: string })?.cue === 'greet_face',
      ),
    ).toBe(true);

    const cameraEmitHandler = handleEntries.get('camera:emit-detection');
    expect(typeof cameraEmitHandler).toBe('function');
    await expect(cameraEmitHandler?.({}, { cue: 'greet_face', confidence: 0.5 })).resolves.toBe(
      true,
    );
    expect(
      mainWindow.webContents.send.mock.calls.filter((call) => call[0] === 'camera:detection')
        .length,
    ).toBeGreaterThanOrEqual(2);

    const wakePayload = { keywordLabel: 'Porcupine', confidence: 0.92, timestamp: Date.now() };
    wakeWordService.emit('wake', wakePayload);
    const createdSessionId = createSessionMock.mock.calls[0]?.[0]?.id;
    expect(createdSessionId).toBeDefined();
    expect(setValueMock).toHaveBeenCalledWith('conversation:currentSessionId', createdSessionId);
    expect(setValueMock).toHaveBeenCalledWith('conversation:lastSessionId', createdSessionId);
    expect(mainWindow.webContents.send).toHaveBeenCalledWith(
      'conversation:session-started',
      expect.objectContaining({ id: createdSessionId }),
    );
    expect(mainWindow.webContents.send).toHaveBeenCalledWith(
      'wake-word:event',
      expect.objectContaining({
        keywordLabel: wakePayload.keywordLabel,
        confidence: wakePayload.confidence,
        sessionId: createdSessionId,
      }),
    );

    const wakeError = new Error('worker failed');
    wakeWordService.emit('error', wakeError);
    expect(mockLogger.error).toHaveBeenCalledWith('Wake word service error', {
      message: wakeError.message,
      stack: wakeError.stack,
    });

    wakeWordService.emit('ready', {
      keywordLabel: 'Porcupine',
      frameLength: 512,
      sampleRate: 16000,
    });
    expect(mockLogger.info).toHaveBeenCalledWith('Wake word service ready', {
      keywordLabel: 'Porcupine',
      frameLength: 512,
      sampleRate: 16000,
    });

    mainWindow.emit('ready-to-show');
    expect(mockLogger.info).toHaveBeenCalledWith('Main window ready to show.');

    await listeningHandler?.({}, false);
    const sessionCount = createSessionMock.mock.calls.length;
    wakeWordService.emit('wake', wakePayload);
    expect(createSessionMock).toHaveBeenCalledTimes(sessionCount);

    mainWindow.emit('closed');
    expect(createdWindows[0].isDestroyed()).toBe(false);

    appEmitter.emit('second-instance');
    expect(mockLogger.warn).toHaveBeenLastCalledWith(
      'Main window missing on second-instance event. Relaunching.',
    );
    expect(BrowserWindowMock).toHaveBeenCalledTimes(2);

    const replacementWindow = createdWindows[1];
    expect(diagnosticsTrackWindowMock).toHaveBeenCalledWith(replacementWindow);
    replacementWindow.isDestroyed.mockReturnValue(false);
    replacementWindow.isMinimized.mockReturnValue(true);
    appEmitter.emit('second-instance');
    expect(replacementWindow.restore).toHaveBeenCalledTimes(1);
    expect(replacementWindow.focus).toHaveBeenCalledTimes(1);

    replacementWindow.isMinimized.mockReturnValue(false);
    appEmitter.emit('second-instance');
    expect(replacementWindow.restore).toHaveBeenCalledTimes(1);
    expect(replacementWindow.focus).toHaveBeenCalledTimes(2);

    // Avatar-aware routing: no avatarId is Echo, an avatarId picks that avatar's own service.
    const avatarsListHandler = handleEntries.get('avatars:list');
    expect(typeof avatarsListHandler).toBe('function');
    expect(avatarsListHandler?.({})).toEqual([
      expect.objectContaining({ id: 'echo', name: 'Echo' }),
    ]);
    const { LocalVoiceService } = await import('../src/local-voice/local-voice-service.js');
    const seenAvatars: string[] = [];
    const statusSpy = vi
      .spyOn(LocalVoiceService.prototype, 'systemStatus')
      .mockImplementation(function (this: { avatarId: string }) {
        seenAvatars.push(this.avatarId);
        return { pending: 0, ready: false, texts: [], urgent: false };
      });
    const resetSpy = vi
      .spyOn(LocalVoiceService.prototype, 'resetHistory')
      .mockImplementation(function (this: { avatarId: string }) {
        seenAvatars.push(`reset:${this.avatarId}`);
      });
    const cancelSpy = vi
      .spyOn(LocalVoiceService.prototype, 'cancel')
      .mockImplementation(function (this: { avatarId: string }) {
        seenAvatars.push(`cancel:${this.avatarId}`);
      });
    await handleEntries.get('local-voice:system-status')?.({});
    await handleEntries.get('local-voice:system-status')?.({}, 'sage');
    await handleEntries.get('local-voice:reset')?.({});
    await handleEntries.get('local-voice:reset')?.({}, 'sage');
    await handleEntries.get('local-voice:cancel')?.({}, 'r1');
    await handleEntries.get('local-voice:cancel')?.({}, 'r2', 'sage');
    expect(seenAvatars).toEqual([
      'echo',
      'sage',
      'reset:echo',
      'reset:sage',
      'cancel:echo',
      'cancel:sage',
    ]);
    statusSpy.mockRestore();
    resetSpy.mockRestore();
    cancelSpy.mockRestore();

    getAllWindowsResult = [];
    appEmitter.emit('activate');
    expect(BrowserWindowMock).toHaveBeenCalledTimes(3);

    const activationWindow = createdWindows[2];
    expect(diagnosticsTrackWindowMock).toHaveBeenCalledWith(activationWindow);

    appEmitter.emit('before-quit', { preventDefault: vi.fn() });
    expect(crashGuardInstances[0].notifyAppQuitting).toHaveBeenCalledTimes(1);
    expect(diagnosticsDisposeMock).toHaveBeenCalledTimes(1);
    expect(wakeWordService.dispose).toHaveBeenCalledTimes(1);
    await expect(wakeWordService.dispose.mock.results[0].value).resolves.toBeUndefined();
    await waitForExpect(() => expect(memoryStoreDisposeMock).toHaveBeenCalledTimes(1));
    expect(createDevTrayDestroyMock).toHaveBeenCalledTimes(1);

    appEmitter.emit('window-all-closed');
    await waitForExpect(() => expect(appEmitter.quit).toHaveBeenCalledTimes(1));
  });

  it('surfaces configuration validation failures to the user', async () => {
    const { ConfigValidationError } = await import('../src/config/config-manager.js');
    const error = new ConfigValidationError('invalid config');
    loadMock.mockRejectedValue(error);

    await import('../src/main.js');

    whenReadyDeferred.resolve();
    await flushPromises();

    await waitForExpect(() => {
      expect(mockLogger.error).toHaveBeenCalledWith('Configuration validation failed', {
        message: error.message,
      });
    });
    await waitForExpect(() => {
      expect(dialogMock.showErrorBox).toHaveBeenCalledWith('Configuration Error', error.message);
    });
    await waitForExpect(() => {
      expect(appEmitter.quit).toHaveBeenCalledTimes(1);
    });
  });

  it('surfaces preload resolution failures and aborts window creation', async () => {
    const attempted = ['/missing/preload.js'];
    resolvePreloadScriptPathMock.mockImplementationOnce(() => {
      throw new RuntimeResourceNotFoundErrorDouble('Unable to locate preload bundle.', attempted);
    });

    const baseConfig = {
      realtimeApiKey: 'rt-key',
      comfyUiBaseUrl: 'http://127.0.0.1:8188',
      conversationBackend: 'local',
      providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
      webSearch: { provider: 'off' },
      models: testRouting(),
      audioInputDeviceId: undefined,
      audioOutputDeviceId: undefined,
      featureFlags: {},
      wakeWord: {
        model: 'hey_jarvis',
        keywordLabel: 'Hey Jarvis',
        threshold: 0.5,
        cooldownMs: 900,
      },
      metrics: {
        enabled: false,
        host: '127.0.0.1',
        port: 9477,
        path: '/metrics',
      },
    } as const;

    loadMock.mockResolvedValue(baseConfig);
    getConfigMock.mockReturnValue(baseConfig);
    getRendererConfigMock.mockReturnValue({ hasRealtimeApiKey: true });
    setAudioDevicePreferencesMock.mockResolvedValue({ hasRealtimeApiKey: true });
    setSecretMock.mockResolvedValue({ hasRealtimeApiKey: true });
    testSecretMock.mockResolvedValue({ ok: true });

    await import('../src/main.js');

    whenReadyDeferred.resolve();
    await whenReadyDeferred.promise;
    await flushPromises();

    await waitForExpect(() => {
      expect(mockLogger.error).toHaveBeenCalledWith('Failed to resolve renderer resources.', {
        message: 'Unable to locate preload bundle.',
        attempted,
      });
    });

    await waitForExpect(() => {
      expect(mockLogger.error).toHaveBeenCalledWith('Failed to create main window.', {
        message: 'Unable to locate preload bundle.',
      });
    });
    await waitForExpect(() => {
      expect(dialogMock.showErrorBox).toHaveBeenCalledWith(
        'Window Creation Error',
        'Unable to locate preload bundle.',
      );
    });
    expect(BrowserWindowMock).not.toHaveBeenCalled();
    expect(appEmitter.quit).toHaveBeenCalledTimes(1);
  });

  it('logs and surfaces configuration bridge registration failures', async () => {
    const registrationError = new Error('Duplicate handler registration');
    ipcMainMock.handle.mockImplementationOnce(() => {
      throw registrationError;
    });

    const config = {
      realtimeApiKey: 'rt-key',
      comfyUiBaseUrl: 'http://127.0.0.1:8188',
      conversationBackend: 'local',
      providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
      webSearch: { provider: 'off' },
      models: testRouting(),
      audioInputDeviceId: undefined,
      audioOutputDeviceId: undefined,
      featureFlags: {},
      wakeWord: {
        model: 'hey_jarvis',
        keywordLabel: 'Hey Jarvis',
        threshold: 0.5,
        cooldownMs: 900,
        deviceIndex: 1,
      },
      metrics: {
        enabled: false,
        host: '127.0.0.1',
        port: 9477,
        path: '/metrics',
      },
    } as const;

    loadMock.mockResolvedValue(config);
    getConfigMock.mockReturnValue(config);
    getRendererConfigMock.mockReturnValue({ hasRealtimeApiKey: true });

    await import('../src/main.js');

    whenReadyDeferred.resolve();
    await whenReadyDeferred.promise;
    await flushPromises();

    const expectedConfigChannels = [
      'config:get',
      'config:get-secret',
      'config:set-secret',
      'config:test-secret',
      'config:set-audio-devices',
      'config:clear-secret',
      'config:set-providers',
    ];

    await waitForExpect(() => {
      expect(mockLogger.info).toHaveBeenCalledWith(
        'Initializing configuration bridge IPC handlers.',
        expect.objectContaining({ channels: expectedConfigChannels }),
      );
    });

    await waitForExpect(() => {
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to register configuration IPC handler.',
        expect.objectContaining({
          channel: 'config:get',
          message: registrationError.message,
        }),
      );
    });

    await waitForExpect(() => {
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to register IPC handlers',
        expect.objectContaining({ message: registrationError.message }),
      );
    });

    await waitForExpect(() => {
      expect(dialogMock.showErrorBox).toHaveBeenCalledWith('IPC Error', registrationError.message);
    });

    await waitForExpect(() => {
      expect(appEmitter.quit).toHaveBeenCalledTimes(1);
    });

    expect(mockLogger.info).not.toHaveBeenCalledWith(
      'Configuration bridge IPC handlers registered.',
      expect.objectContaining({ channels: expectedConfigChannels }),
    );
  });

  it('exposes app:quit handler that calls app.quit', async () => {
    const config = {
      realtimeApiKey: 'rt-key',
      comfyUiBaseUrl: 'http://127.0.0.1:8188',
      conversationBackend: 'local',
      providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
      webSearch: { provider: 'off' },
      models: testRouting(),
      audioInputDeviceId: undefined,
      audioOutputDeviceId: undefined,
      featureFlags: {},
      wakeWord: {
        model: 'hey_jarvis',
        keywordLabel: 'Hey Jarvis',
        threshold: 0.5,
        cooldownMs: 900,
        deviceIndex: 1,
      },
      metrics: {
        enabled: false,
        host: '127.0.0.1',
        port: 9477,
        path: '/metrics',
      },
    } as const;

    loadMock.mockResolvedValue(config);
    getConfigMock.mockReturnValue(config);
    getRendererConfigMock.mockReturnValue({ hasRealtimeApiKey: true });

    await import('../src/main.js');

    whenReadyDeferred.resolve();
    await whenReadyDeferred.promise;
    await flushPromises();

    await import('../src/main.js');

    whenReadyDeferred.resolve();
    await whenReadyDeferred.promise;
    await flushPromises();

    const handleEntries = new Map(
      ipcMainMock.handle.mock.calls.map(([channel, handler]) => [channel, handler]),
    );
    const quitHandler = handleEntries.get('app:quit');
    expect(typeof quitHandler).toBe('function');

    await quitHandler?.({} as unknown as IpcMainInvokeEvent);
    expect(appEmitter.quit).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).toHaveBeenCalledWith('Quit requested via IPC');
  });

  it('registers powerMonitor suspend/resume handlers on Windows', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    try {
      loadMock.mockResolvedValue({
        realtimeApiKey: 'rt-key',
        comfyUiBaseUrl: 'http://127.0.0.1:8188',
        conversationBackend: 'local',
        providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
        webSearch: { provider: 'off' },
        models: testRouting(),
        audioInputDeviceId: undefined,
        audioOutputDeviceId: undefined,
        featureFlags: {},
        wakeWord: {
          model: 'hey_jarvis',
          keywordLabel: 'Hey Jarvis',
          threshold: 0.5,
          cooldownMs: 900,
          deviceIndex: 1,
        },
        metrics: { enabled: false, host: '127.0.0.1', port: 9477, path: '/metrics' },
      } as const);
      getConfigMock.mockReturnValue({
        realtimeApiKey: 'rt-key',
        comfyUiBaseUrl: 'http://127.0.0.1:8188',
        conversationBackend: 'local',
        providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
        webSearch: { provider: 'off' },
        models: testRouting(),
        audioInputDeviceId: undefined,
        audioOutputDeviceId: undefined,
        featureFlags: {},
        wakeWord: {
          model: 'hey_jarvis',
          keywordLabel: 'Hey Jarvis',
          threshold: 0.5,
          cooldownMs: 900,
          deviceIndex: 1,
        },
        metrics: { enabled: false, host: '127.0.0.1', port: 9477, path: '/metrics' },
      } as const);
      getRendererConfigMock.mockReturnValue({ hasRealtimeApiKey: true });

      await import('../src/main.js');

      whenReadyDeferred.resolve();
      await whenReadyDeferred.promise;
      await flushPromises();

      // Verify powerMonitor.on was called for suspend and resume
      expect(powerMonitorMock.on).toHaveBeenCalledWith('suspend', expect.any(Function));
      expect(powerMonitorMock.on).toHaveBeenCalledWith('resume', expect.any(Function));
      expect(mockLogger.info).toHaveBeenCalledWith('System suspend/resume handlers registered');
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it('registers powerMonitor handlers on Windows', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    try {
      loadMock.mockResolvedValue({
        realtimeApiKey: 'rt-key',
        comfyUiBaseUrl: 'http://127.0.0.1:8188',
        conversationBackend: 'local',
        providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
        webSearch: { provider: 'off' },
        models: testRouting(),
        audioInputDeviceId: undefined,
        audioOutputDeviceId: undefined,
        featureFlags: {},
        wakeWord: {
          model: 'hey_jarvis',
          keywordLabel: 'Hey Jarvis',
          threshold: 0.5,
          cooldownMs: 900,
          deviceIndex: 1,
        },
        metrics: { enabled: false, host: '127.0.0.1', port: 9477, path: '/metrics' },
      } as const);
      getConfigMock.mockReturnValue({
        realtimeApiKey: 'rt-key',
        comfyUiBaseUrl: 'http://127.0.0.1:8188',
        conversationBackend: 'local',
        providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
        webSearch: { provider: 'off' },
        models: testRouting(),
        audioInputDeviceId: undefined,
        audioOutputDeviceId: undefined,
        featureFlags: {},
        wakeWord: {
          model: 'hey_jarvis',
          keywordLabel: 'Hey Jarvis',
          threshold: 0.5,
          cooldownMs: 900,
          deviceIndex: 1,
        },
        metrics: { enabled: false, host: '127.0.0.1', port: 9477, path: '/metrics' },
      } as const);
      getRendererConfigMock.mockReturnValue({ hasRealtimeApiKey: true });

      await import('../src/main.js');

      whenReadyDeferred.resolve();
      await whenReadyDeferred.promise;
      await flushPromises();

      // Verify powerMonitor.on was called for suspend and resume
      expect(powerMonitorMock.on).toHaveBeenCalledWith('suspend', expect.any(Function));
      expect(powerMonitorMock.on).toHaveBeenCalledWith('resume', expect.any(Function));
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  describe('floor routing', () => {
    afterEach(() => {
      delete process.env.SWITCHBOARD_ENABLED;
    });

    /** Starts the app; `avatarNames` are added to the scene over `avatars:add`, as the Characters pop-up does. */
    async function boot(avatarNames: string[] = []) {
      // Without the switchboard the app keeps its bus in-process; spy on what is published to it.
      process.env.SWITCHBOARD_ENABLED = '0';
      const { LocalOnlyBus } = await import('../src/switchboard/bus.js');
      const published: Array<{
        type: string;
        txn?: { id: string };
        payload: Record<string, unknown>;
      }> = [];
      vi.spyOn(LocalOnlyBus.prototype, 'publish').mockImplementation((event) => {
        published.push(event as (typeof published)[number]);
        return null;
      });
      const kv = new Map<string, string>();
      getValueMock.mockImplementation((key: string) => kv.get(key) ?? null);
      setValueMock.mockImplementation((key: string, value: string) => void kv.set(key, value));
      const config = {
        realtimeApiKey: 'rt-key',
        comfyUiBaseUrl: 'http://127.0.0.1:8188',
        conversationBackend: 'local',
        providers: structuredClone(DEFAULT_PROVIDER_SETTINGS),
        webSearch: { provider: 'off' },
        models: testRouting(),
        audioInputDeviceId: undefined,
        audioOutputDeviceId: undefined,
        featureFlags: {},
        wakeWord: {
          model: 'hey_jarvis',
          keywordLabel: 'Hey Jarvis',
          threshold: 0.5,
          cooldownMs: 900,
          deviceIndex: 1,
        },
        metrics: { enabled: false, host: '127.0.0.1', port: 9477, path: '/metrics' },
      } as const;
      loadMock.mockResolvedValue(config);
      getConfigMock.mockReturnValue(config);
      getRendererConfigMock.mockReturnValue({ hasRealtimeApiKey: true });
      await import('../src/main.js');
      whenReadyDeferred.resolve();
      await whenReadyDeferred.promise;
      await flushPromises();
      await waitForExpect(() => expect(createdWindows).toHaveLength(1));
      const handlers = new Map(
        ipcMainMock.handle.mock.calls.map(([channel, handler]) => [channel, handler]),
      );
      const sender = { isDestroyed: () => false, send: vi.fn() };
      const { LocalVoiceService } = await import('../src/local-voice/local-voice-service.js');
      const served: Array<{
        avatarId: string;
        requestId: string;
        instructions?: string;
        silent?: boolean;
      }> = [];
      const respondSpy = vi
        .spyOn(LocalVoiceService.prototype, 'respond')
        .mockImplementation(async function (this: { avatarId: string }, request) {
          served.push({
            avatarId: this.avatarId,
            requestId: request.requestId,
            instructions: request.instructions,
            silent: request.silent,
          });
          return { requestId: request.requestId, text: '', cancelled: false };
        });
      for (const name of avatarNames) {
        await handlers.get('avatars:add')?.(
          {},
          { name, prompt: `You are ${name}, another AI in the room with Echo and Kevin.` },
        );
      }
      const respond = (payload: Record<string, unknown>) =>
        handlers.get('local-voice:respond')?.({ sender }, payload);
      return { handlers, served, respond, respondSpy, sender, published };
    }

    /** Every prompt ends with this paragraph while everybody is at home. */
    const PLACES_NOTE_ALONE =
      'You are in the lounge. Other places: next door (nobody is there). To go to another place, write {room:<place name>} at the end of what you say: you finish speaking, walk out, and arrive a few seconds later. You only hear and see what happens in the place you are in.';

    it('keeps one avatar exactly as before and never asks the floor', async () => {
      const { served, respond, respondSpy, handlers } = await boot();
      await respond({ requestId: 'r1', text: 'Sage, hello', instructions: 'You are Echo.' });
      // Her prompt gets the places paragraph at the end, and nothing else.
      expect(served).toEqual([
        {
          avatarId: 'echo',
          requestId: 'r1',
          instructions: `You are Echo.\n\n${PLACES_NOTE_ALONE}`,
          silent: undefined,
        },
      ]);
      expect(handlers.get('avatars:list')?.({})).toHaveLength(1);
      respondSpy.mockRestore();
    });

    describe('places', () => {
      /** Like waitForExpect, but the assertion may be async (it reads state over IPC). */
      const untilAsync = async (
        assertion: () => Promise<void>,
        timeoutMs = 3000,
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          try {
            await assertion();
            return;
          } catch (error) {
            if (Date.now() > deadline) throw error;
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        }
      };
      const call = (handlers: Map<string, unknown>, channel: string, ...args: unknown[]) =>
        (handlers.get(channel) as ((...a: unknown[]) => unknown) | undefined)?.({}, ...args);

      it('moves an avatar next door over IPC, journals it and pushes the change', async () => {
        const { handlers, respondSpy, published } = await boot(['Sage']);
        const before = (await call(handlers, 'places:snapshot')) as {
          locations: Record<string, string>;
          transit: unknown[];
        };
        expect(before.locations).toEqual({ echo: 'home', sage: 'home' });
        expect(await call(handlers, 'places:move', 'sage', 'Next Door')).toEqual({ ok: true });
        expect(await call(handlers, 'places:move', 'sage', 'next door')).toEqual({
          ok: false,
          reason: 'already moving',
        });
        expect(await call(handlers, 'places:move', 'sage', 'the moon')).toEqual({
          ok: false,
          reason: 'unknown place',
        });
        expect(await call(handlers, 'places:move', 'sage', '')).toEqual({
          ok: false,
          reason: 'invalid request',
        });
        expect(
          ((await call(handlers, 'places:snapshot')) as { transit: unknown[] }).transit,
        ).toHaveLength(1);
        await waitForExpect(
          () =>
            expect(
              published.some(
                (event) =>
                  event.type === 'avatar.move' &&
                  (event as { txn?: { state?: string } }).txn?.state === 'done',
              ),
            ).toBe(true),
          3000,
        );
        expect(
          ((await call(handlers, 'places:snapshot')) as { locations: Record<string, string> })
            .locations.sage,
        ).toBe('next-door');
        expect(published.filter((event) => event.type === 'avatar.move')).toHaveLength(2);
        respondSpy.mockRestore();
      });

      it('lists where the other avatars are in each prompt', async () => {
        const { handlers, respondSpy, respond, served } = await boot(['Sage']);
        await call(handlers, 'places:move', 'sage', 'next door');
        await untilAsync(
          async () =>
            expect(
              ((await call(handlers, 'places:snapshot')) as { transit: unknown[] }).transit,
            ).toHaveLength(0),
          3000,
        );
        await respond({
          requestId: 'r1',
          text: 'hi',
          avatarId: 'echo',
          instructions: 'You are Echo.',
        });
        expect(served.find((turn) => turn.requestId === 'r1')?.instructions).toContain(
          'next door (Sage is there)',
        );
        respondSpy.mockRestore();
      });

      it('leaves the places paragraph out of a preview turn', async () => {
        const { respondSpy, respond, served } = await boot();
        await respond({
          requestId: 'p1',
          text: 'hi',
          preview: true,
          instructions: 'You are Echo.',
        });
        expect(served.find((turn) => turn.requestId === 'p1')?.instructions).toBe('You are Echo.');
        respondSpy.mockRestore();
      });

      it('calls an avatar over before it answers when Kevin names it', async () => {
        const { handlers, respondSpy, respond, served } = await boot(['Sage']);
        await call(handlers, 'places:move', 'sage', 'next door');
        await untilAsync(
          async () =>
            expect(
              ((await call(handlers, 'places:snapshot')) as { transit: unknown[] }).transit,
            ).toHaveLength(0),
          3000,
        );
        const answered = respond({ requestId: 'r1', text: 'Sage, come here', avatarId: 'sage' });
        await untilAsync(async () =>
          expect(
            ((await call(handlers, 'places:snapshot')) as { transit: unknown[] }).transit,
          ).toEqual([{ avatarId: 'sage', from: 'next-door', to: 'home' }]),
        );
        // The turn waits for the renderer to let her in.
        expect(served.filter((turn) => turn.requestId === 'r1')).toHaveLength(0);
        await call(handlers, 'places:arrived', 'sage');
        await answered;
        expect(served.filter((turn) => turn.requestId === 'r1')).toHaveLength(1);
        expect(served.find((turn) => turn.requestId === 'r1')?.avatarId).toBe('sage');
        respondSpy.mockRestore();
      });

      it('calls Echo back when nobody is here and Kevin names no one', async () => {
        const { handlers, respondSpy, respond, served } = await boot();
        await call(handlers, 'places:move', 'echo', 'next door');
        await untilAsync(
          async () =>
            expect(
              ((await call(handlers, 'places:snapshot')) as { transit: unknown[] }).transit,
            ).toHaveLength(0),
          3000,
        );
        const answered = respond({ requestId: 'r1', text: 'Anyone there?' });
        await untilAsync(async () =>
          expect(
            ((await call(handlers, 'places:snapshot')) as { transit: unknown[] }).transit,
          ).toHaveLength(1),
        );
        await call(handlers, 'places:arrived', 'echo');
        await answered;
        expect(served.map((turn) => [turn.avatarId, turn.requestId])).toEqual([['echo', 'r1']]);
        respondSpy.mockRestore();
      });
    });

    it('adds, updates and removes avatars over IPC', async () => {
      const { handlers, respondSpy } = await boot();
      const call = (channel: string, ...args: unknown[]) =>
        handlers.get(channel)?.({}, ...args) as unknown;
      const sage = call('avatars:add', { name: 'Sage!', prompt: 'Be calm.' }) as {
        id: string;
        prompt?: string;
      };
      expect(sage).toMatchObject({ id: 'sage', name: 'Sage!', prompt: 'Be calm.' });
      expect(call('avatars:add', { name: 'Sage' })).toMatchObject({ id: 'sage-2' });
      expect(() => call('avatars:add', { name: '  ' })).toThrow(/name/i);
      expect(() => call('avatars:add', { name: 'x'.repeat(81) })).toThrow(/80/);
      expect(() => call('avatars:add', { name: 'Ok', prompt: 'p'.repeat(4001) })).toThrow(/4000/);
      expect(call('avatars:update', 'sage', { name: 'Sagey', prompt: '' })).toMatchObject({
        id: 'sage',
        name: 'Sagey',
      });
      expect(
        (call('avatars:list') as Array<{ id: string; prompt?: string }>).find(
          (p) => p.id === 'sage',
        )?.prompt,
      ).toBeUndefined();
      expect(() => call('avatars:remove', 'echo')).toThrow(/Echo/);
      call('avatars:remove', 'sage');
      expect((call('avatars:list') as Array<{ id: string }>).map((p) => p.id)).toEqual([
        'echo',
        'sage-2',
      ]);
      respondSpy.mockRestore();
    });

    describe('per-character prompt, idle habits and voice', () => {
      const call = (handlers: Map<string, unknown>, channel: string, ...args: unknown[]) =>
        (handlers.get(channel) as ((...a: unknown[]) => unknown) | undefined)?.({}, ...args);

      it("keeps a body-sharing avatar's idle habits and voice under its own id, apart from Echo's", async () => {
        const { handlers, respondSpy } = await boot(['Sage', 'Rex']);
        await call(handlers, 'avatar:idle-habits:set', '  Hums.  ', 'sage');
        await call(handlers, 'avatar:idle-habits:set', 'Reads.', 'rex');
        expect(setValueMock).toHaveBeenCalledWith('avatar.idleHabits.avatar:sage', 'Hums.');
        expect(setValueMock).toHaveBeenCalledWith('avatar.idleHabits.avatar:rex', 'Reads.');
        expect(await call(handlers, 'avatar:idle-habits:get', 'sage')).toBe('Hums.');
        expect(await call(handlers, 'avatar:idle-habits:get', 'rex')).toBe('Reads.');

        await call(handlers, 'avatar:voice:set-preference', 'am_adam', 'kokoro', 'sage');
        await call(handlers, 'avatar:voice:set-preference', 'alloy', undefined, 'sage');
        expect(setValueMock).toHaveBeenCalledWith('avatar.voice.avatar:sage.kokoro', 'am_adam');
        expect(setValueMock).toHaveBeenCalledWith('avatar.voice.avatar:sage', 'alloy');
        expect(await call(handlers, 'avatar:voice:get-preference', 'kokoro', 'sage')).toBe(
          'am_adam',
        );
        expect(await call(handlers, 'avatar:voice:get-preference', 'kokoro', 'rex')).toBeNull();
        // An empty voice for an engine clears the pick.
        await call(handlers, 'avatar:voice:set-preference', '', 'kokoro', 'sage');
        expect(await call(handlers, 'avatar:voice:get-preference', 'kokoro', 'sage')).toBe('');
        respondSpy.mockRestore();
      });

      it("keeps a library character's settings under its VRM model and a body-sharing avatar's prompt in its profile", async () => {
        const { handlers, served, respond, respondSpy } = await boot(['Sage']);
        const luna = call(handlers, 'avatars:add', {
          name: 'Luna',
          vrmModelId: 'm-luna',
          prompt: 'Fallback Luna.',
        }) as { id: string };
        expect(luna.id).toBe('luna');
        await call(handlers, 'avatar:idle-habits:set', 'Paints.', 'luna');
        await call(handlers, 'avatar:voice:set-preference', 'b', 'kokoro', 'luna');
        expect(setValueMock).toHaveBeenCalledWith('avatar.idleHabits.m-luna', 'Paints.');
        expect(setValueMock).toHaveBeenCalledWith('avatar.voice.m-luna.kokoro', 'b');

        // Her prompt is saved for her body; the profile's fallback is retired so one prompt remains.
        expect(await call(handlers, 'avatar:prompt:get-preference', 'luna')).toBeNull();
        await call(handlers, 'avatar:prompt:set-preference', ' Luna is shy. ', 'luna');
        expect(setValueMock).toHaveBeenCalledWith('avatar.prompt.m-luna', 'Luna is shy.');
        expect(await call(handlers, 'avatar:prompt:get-preference', 'luna')).toBe('Luna is shy.');
        expect(
          (call(handlers, 'avatars:list') as Array<{ id: string; prompt?: string }>).find(
            (p) => p.id === 'luna',
          )?.prompt,
        ).toBeUndefined();

        // A body-sharing avatar has no prompt key: its prompt is the profile's.
        await call(handlers, 'avatar:prompt:set-preference', 'Ignored.', 'sage');
        expect(setValueMock).not.toHaveBeenCalledWith(
          expect.stringContaining('avatar.prompt.avatar:'),
          expect.anything(),
        );
        expect(await call(handlers, 'avatar:prompt:get-preference', 'sage')).toBeNull();

        await respond({ requestId: 'r1', text: 'x', avatarId: 'luna' });
        await respond({ requestId: 'r2', text: 'x', avatarId: 'sage' });
        expect(served.find((s) => s.requestId === 'r1')?.instructions).toBe(
          `Luna is shy.\n\n${PLACES_NOTE_ALONE}`,
        );
        expect(served.find((s) => s.requestId === 'r2')?.instructions).toContain('You are Sage');
        respondSpy.mockRestore();
      });

      it("tells the idle director each avatar's personality and habits, as main uses them", async () => {
        const { handlers, respondSpy } = await boot(['Sage']);
        call(handlers, 'avatars:add', { name: 'Luna', vrmModelId: 'm-luna' });
        await call(handlers, 'avatar:prompt:set-preference', 'Luna is shy.', 'luna');
        await call(handlers, 'avatar:idle-habits:set', 'Paints.', 'luna');
        await call(handlers, 'avatar:idle-habits:set', 'Hums.', 'sage');
        expect(await call(handlers, 'avatars:idle-personas')).toEqual({
          sage: { personality: expect.stringContaining('You are Sage'), habits: 'Hums.' },
          luna: { personality: 'Luna is shy.', habits: 'Paints.' },
        });
        respondSpy.mockRestore();
      });

      it("reads the named avatar's voice for the speaking voice options", async () => {
        const { handlers, respondSpy } = await boot(['Sage']);
        await call(handlers, 'avatar:voice:set-preference', 'am_adam', 'kokoro', 'sage');
        expect(await call(handlers, 'local-voice:voice-options', 'sage')).toMatchObject({
          engine: 'kokoro',
          selected: 'am_adam',
        });
        // Without an avatar id it is the active character's (Echo has no body here, so no pick), and another avatar has none.
        expect(await call(handlers, 'local-voice:voice-options')).toMatchObject({
          engine: 'kokoro',
          selected: null,
        });
        expect(await call(handlers, 'local-voice:voice-options', 'rex')).toMatchObject({
          selected: null,
        });
        respondSpy.mockRestore();
      });

      it("clears an avatar's own settings when it is removed, and leaves a library character's alone", async () => {
        const { handlers, respondSpy } = await boot(['Sage']);
        call(handlers, 'avatars:add', { name: 'Luna', vrmModelId: 'm-luna' });
        deleteValueMock.mockClear();
        call(handlers, 'avatars:remove', 'sage');
        const deleted = deleteValueMock.mock.calls.map(([key]) => key as string);
        expect(deleted).toEqual(
          expect.arrayContaining([
            'avatar.idleHabits.avatar:sage',
            'avatar.voice.avatar:sage',
            'avatar.voice.avatar:sage.kokoro',
            'avatar.voice.avatar:sage.kitten',
            'avatar.voice.avatar:sage.piper',
          ]),
        );
        deleteValueMock.mockClear();
        call(handlers, 'avatars:remove', 'luna');
        expect(
          deleteValueMock.mock.calls
            .map(([key]) => key as string)
            .filter((key) => key.includes('m-luna')),
        ).toEqual([]);
        respondSpy.mockRestore();
      });
    });

    /** A fake quick-decision server: answers Kevin's lines from `answers` (by the line's text); anything else fails. */
    function fakeQuickModel(
      answers: Record<string, { addressed: string; wants?: string; other?: string }>,
    ) {
      const real = globalThis.fetch;
      const pick = (keys: string[], chosen: string) =>
        Object.fromEntries(keys.map((key) => [key, key === chosen ? 0.97 : 0.01]));
      vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
        if (String(url).endsWith('/v1/systemone') && init?.body) {
          const body = JSON.parse(init.body) as {
            model?: string;
            state: unknown;
            questions: Record<string, { criteria: Record<string, string> }>;
          };
          const last = typeof body.state === 'string' ? (body.state.split('\n').pop() ?? '') : '';
          const answer = answers[last.replace(/^Kevin: /, '')];
          // The floor asks for its own checkpoint, not the decide route's model.
          if (answer && body.model === 'laya-floor-v1' && body.questions.addressed) {
            const keys = (id: string) => Object.keys(body.questions[id].criteria);
            const result = {
              addressed: { probabilities: pick(keys('addressed'), answer.addressed) },
              wants: { probabilities: pick(keys('wants'), answer.wants ?? 'answer') },
              other: { probabilities: pick(keys('other'), answer.other ?? 'none') },
            };
            return new Response(JSON.stringify({ answers: result }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
        }
        return new Response('no', { status: 503 });
      });
      return () => vi.stubGlobal('fetch', real);
    }

    it('routes by name, host and explicit avatar id', async () => {
      const restore = fakeQuickModel({ 'Sage, what do you think?': { addressed: 'sage' } });
      const { served, respond, respondSpy, handlers } = await boot(['Sage', 'Rex']);
      expect(
        (handlers.get('avatars:list')?.({}) as Array<{ id: string; prompt?: string }>).map(
          (p) => p.id,
        ),
      ).toEqual(['echo', 'sage', 'rex']);
      expect(
        (handlers.get('avatars:list')?.({}) as Array<{ id: string; prompt?: string }>)[1].prompt,
      ).toContain('You are Sage');

      await respond({
        requestId: 'r1',
        text: 'Sage, what do you think?',
        instructions: 'You are Echo.',
      });
      expect(served).toEqual([
        expect.objectContaining({
          avatarId: 'sage',
          requestId: 'r1',
          instructions: expect.stringContaining('You are Sage'),
        }),
      ]);

      // A system turn, a preview and an explicit avatar id never go through the floor.
      await respond({ requestId: 'r2', text: 'x', system: true });
      await respond({ requestId: 'r3', text: 'Rex, hi', preview: true });
      await respond({ requestId: 'r4', text: 'Sage, hi', avatarId: 'echo' });
      expect(served.slice(1).map((s) => [s.avatarId, s.requestId])).toEqual([
        ['echo', 'r2'],
        ['echo', 'r3'],
        ['echo', 'r4'],
      ]);

      respondSpy.mockRestore();
      restore();
    });

    it('journals floor events on the switchboard bus', async () => {
      const restore = fakeQuickModel({ 'Sage?': { addressed: 'sage' } });
      const { respond, respondSpy, published } = await boot(['Sage']);
      await respond({ requestId: 'r1', text: 'Sage?' });
      const decision = published.find((event) => event.type === 'floor.decision');
      expect(decision).toMatchObject({
        txn: { id: 'turn:r1' },
        payload: { speakers: [{ avatarId: 'sage', reason: 'addressed' }] },
      });
      expect(published.map((event) => event.type)).toEqual(
        expect.arrayContaining(['floor.grant', 'floor.release']),
      );
      respondSpy.mockRestore();
      restore();
    });

    it('lets the other avatars overhear a turn that names an avatar directly', async () => {
      const { respond, respondSpy } = await boot(['Sage', 'Rex']);
      const { LocalVoiceService } = await import('../src/local-voice/local-voice-service.js');
      respondSpy.mockImplementation(async (request) => ({
        requestId: request.requestId,
        text: 'Fine by me.',
        cancelled: false,
      }));
      const overheard = vi
        .spyOn(LocalVoiceService.prototype, 'overhear')
        .mockImplementation(function (this: { avatarId: string }, line) {
          heard.push(`${this.avatarId}<${line.from}: ${line.text}`);
        });
      const heard: string[] = [];
      await respond({ requestId: 'r1', text: 'how are you', avatarId: 'sage' });
      expect(heard).toEqual([
        'echo<Kevin (to Sage): how are you',
        'rex<Kevin (to Sage): how are you',
        'echo<Sage: Fine by me.',
        'rex<Sage: Fine by me.',
      ]);
      heard.length = 0;
      await respond({ requestId: 'r2', text: 'sample', avatarId: 'sage', preview: true });
      await respond({ requestId: 'r3', text: 'x', avatarId: 'sage', system: true });
      expect(heard).toEqual([]);
      overheard.mockRestore();
      respondSpy.mockRestore();
    });

    it('registers floor:interrupt and is safe to call when nothing runs', async () => {
      const { handlers, respondSpy } = await boot(['Sage']);
      expect(await handlers.get('floor:interrupt')?.({})).toBeUndefined();
      respondSpy.mockRestore();
    });

    it('saves and reads the Hear avatar chatter setting', async () => {
      const { handlers, respondSpy } = await boot();
      expect(await handlers.get('floor:get-hear-chatter')?.({})).toBe(false);
      expect(await handlers.get('floor:set-hear-chatter')?.({}, true)).toBe(true);
      expect(setValueMock).toHaveBeenCalledWith('floor.hearChatter', '1');
      expect(await handlers.get('floor:get-hear-chatter')?.({})).toBe(true);
      expect(await handlers.get('floor:set-hear-chatter')?.({}, 'yes')).toBe(false);
      respondSpy.mockRestore();
    });
  });
});
