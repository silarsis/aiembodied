import { ConfigManager } from '../config/config-manager.js';
import { BUILT_IN_SERVER_IDS } from '../shared/config/model-routing.js';
import { GpuMemoryReader, localPort, type GpuMemoryServer } from './gpu-memory.js';
import { DEFAULT_MEMORY_SERVICE_URL } from '../memory-engine/settings.js';
import type { HandleIpc } from '../ipc/handle-ipc.js';
import type { DiagnosticFilter } from '../shared/diagnostics/types.js';
import type { ObserverScope } from '../shared/diagnostics/observer-types.js';
import type { DiagnosticsRuntime } from './runtime.js';
import { z } from 'zod';
import { captureSchema, filterSchema } from './diagnostic-protocol.js';

export interface DiagnosticsIpcOptions {
  handle: HandleIpc;
  manager: ConfigManager;
  gpuMemoryReader: GpuMemoryReader;
  /** Null only in a process that lost the single-instance lock, which never registers IPC. */
  runtime: DiagnosticsRuntime | null;
}

export function registerDiagnosticsIpc(options: DiagnosticsIpcOptions): void {
  const { handle, manager, gpuMemoryReader, runtime } = options;
  if (!runtime) throw new Error('Diagnostics are unavailable in this process.');
  const { service: diagnostics, observers: observerAccess } = runtime;
  // Status and diagnostics: GPU memory on this PC, split by the app's local servers.
  const GPU_SERVER_LABELS: Record<string, string> = {
    [BUILT_IN_SERVER_IDS.llm]: 'Language model',
    [BUILT_IN_SERVER_IDS.deepLlm]: 'Deep thought model',
    [BUILT_IN_SERVER_IDS.speech]: 'Speech (TTS)',
    [BUILT_IN_SERVER_IDS.motion]: 'Motion',
    [BUILT_IN_SERVER_IDS.comfy]: 'ComfyUI',
    [BUILT_IN_SERVER_IDS.searxng]: 'SearXNG',
    [BUILT_IN_SERVER_IDS.memory]: 'Memory database',
    [BUILT_IN_SERVER_IDS.coderLlm]: 'Coding model',
    [BUILT_IN_SERVER_IDS.vision]: 'Vision model',
  };
  handle('diagnostics:gpu-memory', () => {
    const servers: GpuMemoryServer[] = [];
    const seen = new Set<number>();
    const add = (id: string, name: string, url: string | undefined) => {
      const port = localPort(url);
      if (port === null || seen.has(port)) return;
      seen.add(port);
      servers.push({ id, name, port });
    };
    for (const server of manager.getConfig().models.servers) {
      add(server.id, GPU_SERVER_LABELS[server.id] ?? server.name, server.url);
    }
    // Started by pnpm dev:run beside the servers above, not listed in Models and servers.
    add(
      'local-asr',
      'Speech-to-text (ASR)',
      process.env.STT_URL?.trim() || 'http://127.0.0.1:1235/v1',
    );
    add(
      'local-memory-engine',
      'Memory engine',
      process.env.MEMORY_SERVICE_URL?.trim() || DEFAULT_MEMORY_SERVICE_URL,
    );
    return gpuMemoryReader.read(servers);
  });
  handle('diagnostics:query', (_event, filter, cursor) =>
    diagnostics.query(parseFilter(filter), stringOrUndefined(cursor)),
  );
  handle('diagnostics:snapshot', (_event, filter) => diagnostics.snapshot(parseFilter(filter)));
  handle('diagnostics:trace', (_event, id, limit, cursor) =>
    diagnostics.trace(String(id ?? ''), integerOr(limit, 500), stringOrUndefined(cursor)),
  );
  handle('diagnostics:watch', (_event, filter, cursor, timeoutMs) =>
    diagnostics.watch(parseFilter(filter), stringOrUndefined(cursor), integerOr(timeoutMs, 5000)),
  );
  handle('diagnostics:health', () => diagnostics.health());
  handle('diagnostics:capture:set', (_event, settings) =>
    diagnostics.setCapturePolicy(captureSchema.parse(settings)),
  );
  handle('diagnostics:capture:detailed', (_event, minutes) =>
    diagnostics.setDetailedCapture(integerOr(minutes, 0)),
  );
  handle('diagnostics:observers:list', () => observerAccess.list());
  handle('diagnostics:observers:create', (_event, name, scope) =>
    observerAccess.create(String(name ?? ''), parseScope(scope)),
  );
  handle('diagnostics:observers:revoke', (_event, id) => observerAccess.revoke(String(id ?? '')));
  handle('diagnostics:observers:enable', (_event, enabled) =>
    observerAccess.setEnabled(enabled === true),
  );
  handle('diagnostics:observers:enabled', () => observerAccess.isEnabled());
}

function parseFilter(value: unknown): DiagnosticFilter {
  return filterSchema.parse(value ?? {});
}

const scopeSchema = z.strictObject({
  avatarId: z.string().optional(),
  sourceId: z.string().optional(),
  placeId: z.string().optional(),
  component: z.string().optional(),
  detail: z.boolean().default(false),
});

function parseScope(value: unknown): ObserverScope {
  return scopeSchema.parse(value);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function integerOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}
