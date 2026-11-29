import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemorySecretStore } from '../src/config/secret-store.js';
import { ObserverAccess } from '../src/diagnostics/observer-access.js';
import type {
  DiagnosticFilter,
  DiagnosticHealth,
  DiagnosticSnapshot,
} from '../src/shared/diagnostics/types.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

const health: DiagnosticHealth = {
  status: 'ready',
  storedRecords: 0,
  storageBytes: 0,
  queuedRecords: 0,
  droppedRecords: 0,
  rejectedRecords: 0,
  oldestAt: null,
  lastReceivedAt: null,
  generation: 'g',
  detailedUntil: null,
  observerEnabled: true,
  capture: { level: 'info', overrides: [], includeContent: false, version: 1, detailedUntil: null },
  sources: ['app', 'service:speech'].map((sourceId) => ({
    sourceId,
    nodeId: 'bija',
    processInstanceId: 'p',
    status: 'connected',
    lastReceivedAt: null,
    lastCheckpointAt: null,
    lastSourceSequence: null,
    backlog: 0,
    droppedRecords: 0,
    rejectedRecords: 0,
    coverageGap: false,
    requestedCaptureLevel: 'info',
  })),
};

/** The store side the tap reads from; the access checks under test are ObserverAccess's own. */
function readApi() {
  const page = { records: [], cursor: 'g:0', gap: false, generation: 'g', hasMore: false };
  return {
    query: vi.fn(async (_filter?: DiagnosticFilter) => page),
    snapshot: vi.fn(async (): Promise<DiagnosticSnapshot> => ({
      ...page,
      activities: [],
      hasMoreActivities: false,
      health,
    })),
    trace: vi.fn(async () => ({ ...page, incomplete: false })),
    watch: vi.fn(async () => ({ type: 'progress' as const, cursor: 'g:0', at: 0 })),
    health: vi.fn(async () => health),
    setObserverEnabled: vi.fn(async () => undefined),
  };
}

async function serve(access: ObserverAccess): Promise<string> {
  const server = createServer((req, res) => {
    void access.handle(req, res, new URL(req.url ?? '/', 'http://hub'));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  return `http://127.0.0.1:${address.port}/v1/diagnostics`;
}

describe('ObserverAccess', () => {
  it('gives a credential with no avatar or source every source', async () => {
    const api = readApi();
    const access = new ObserverAccess(new InMemorySecretStore(), api);
    await access.setEnabled(true);
    const { token } = await access.create('Claude', { detail: false });
    const base = await serve(access);
    const headers = { Authorization: `Bearer ${token}` };

    const query = await fetch(`${base}/query?sourceId=service:speech`, { headers });
    expect(query.status).toBe(200);
    expect(api.query.mock.calls[0]?.[0]).toMatchObject({ sourceId: 'service:speech' });
    const unfiltered = await fetch(`${base}/query`, { headers });
    expect(unfiltered.status).toBe(200);
    expect(api.query.mock.calls[1]?.[0]).not.toHaveProperty('sourceId');

    const body: unknown = await (await fetch(`${base}/health`, { headers })).json();
    expect(body).toMatchObject({
      sources: [{ sourceId: 'app' }, { sourceId: 'service:speech' }],
    });
  });

  it('still refuses an avatar and a source together', async () => {
    const access = new ObserverAccess(new InMemorySecretStore(), readApi());
    await expect(
      access.create('Both', { avatarId: 'echo', sourceId: 'app', detail: false }),
    ).rejects.toThrow('not both');
  });

  it('reports when the tap is switched on or off', async () => {
    const access = new ObserverAccess(new InMemorySecretStore(), readApi());
    await access.initialize();
    const changed = vi.fn(() => access.accepting());
    access.onEnabledChanged(changed);
    expect(access.accepting()).toBe(false);
    await access.setEnabled(true);
    expect(changed).toHaveLastReturnedWith(true);
    await access.setEnabled(false);
    expect(changed).toHaveLastReturnedWith(false);
  });
});
