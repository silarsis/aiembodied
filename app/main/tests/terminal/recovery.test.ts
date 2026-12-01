import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemorySecretStore } from '../../src/config/secret-store.js';
import { MirageClient } from '../../src/terminal/client.js';
import { TerminalService } from '../../src/terminal/terminal-service.js';
import { createTerminalTool } from '../../src/terminal/tool.js';
import { ApprovalBroker } from '../../src/tools/approvals.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { FIXED_CONFIG } from './fixed-config.js';

const TOOL = 'terminal:terminal';
const repoRoot = path.resolve(__dirname, '../../../..');

let userData: string;
beforeEach(async () => {
  userData = await mkdtemp(path.join(os.tmpdir(), 'terminal-recover-'));
});
afterEach(async () => {
  await rm(userData, { recursive: true, force: true });
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

/** A Mirage that can be switched off (connections refused) or told to answer a shell call with a status. */
function setup() {
  const daemon = { up: true, shellStatus: 200 };
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!daemon.up) throw new TypeError('fetch failed');
    const url = new URL(String(input));
    if (url.pathname === '/v1/health') return json({});
    if (init?.method === 'POST' && url.pathname === '/v1/workspaces') return json({}, 201);
    if (init?.method === 'GET') return json({ status: 'running' });
    if (url.pathname.includes('/sessions')) return json({}, init?.method === 'DELETE' ? 404 : 201);
    if (url.pathname.includes('/tools/shell'))
      return daemon.shellStatus === 200
        ? json({ text: 'hello\n', is_error: false })
        : json({ error: 'gone' }, daemon.shellStatus);
    return json({});
  });
  const warn = vi.fn();
  const logger = { info: vi.fn(), warn, error: vi.fn() };
  const service = new TerminalService({
    config: () => FIXED_CONFIG,
    secretStore: new InMemorySecretStore(),
    userDataPath: userData,
    repoRoot,
    logger,
    env: { MIRAGE_TOKEN: 't' },
    platform: 'linux',
    makeClient: (baseUrl, token) => new MirageClient({ baseUrl, token, fetchFn }),
  });
  const registry = new ToolRegistry();
  registry.register(
    createTerminalTool({
      config: () => FIXED_CONFIG,
      client: () => service.client(),
      unavailableReason: () => service.unavailableReason(),
      generation: () => service.generation(),
      recover: (cause) => service.recover(cause),
      approvals: new ApprovalBroker({ registry, logger: { info: vi.fn(), warn: vi.fn() } }),
      logger,
    }),
  );
  const restarts = () => warn.mock.calls.filter(([m]) => String(m).includes('restarting')).length;
  const run = () => registry.execute(TOOL, { command: 'echo hello' }, { avatarId: 'echo' });
  return { daemon, service, run, restarts, warn };
}

describe('terminal recovery', () => {
  it('starts again once when the daemon went away, then runs the command', async () => {
    const { daemon, service, run, restarts, warn } = setup();
    await service.start();
    // The daemon is gone for the first attempt and back by the time the restart asks.
    let calls = 0;
    const original = service.recover.bind(service);
    service.recover = (cause) => {
      daemon.up = true;
      calls++;
      return original(cause);
    };
    daemon.up = false;

    const result = await run();
    expect(result).toMatchObject({ success: true, data: 'hello\n' });
    expect(calls).toBe(1);
    expect(restarts()).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      'Terminal: restarting after the daemon stopped answering',
      expect.objectContaining({
        component: 'terminal',
        cause: expect.stringContaining('did not answer'),
      }),
    );
  });

  it('shares one restart between concurrent calls', async () => {
    const { daemon, service, run, restarts } = setup();
    await service.start();
    const original = service.recover.bind(service);
    service.recover = (cause) => {
      daemon.up = true;
      return original(cause);
    };
    daemon.up = false;

    const results = await Promise.all([run(), run()]);
    expect(results.map((r) => r.success)).toEqual([true, true]);
    expect(restarts()).toBe(1);
  });

  it('says the terminal is not available when the restart does not bring it back', async () => {
    const { daemon, service, run, restarts } = setup();
    await service.start();
    daemon.up = false;
    const result = await run();
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('The terminal is not available');
    expect(restarts()).toBe(1);
  });

  it('starts again when the first start failed', async () => {
    const { daemon, service, run, restarts } = setup();
    daemon.up = false;
    await service.start();
    expect(service.client()).toBeNull();
    daemon.up = true;
    expect(await run()).toMatchObject({ success: true, data: 'hello\n' });
    expect(restarts()).toBe(1);
  });

  it('does not restart for an HTTP error answer from Mirage', async () => {
    const { daemon, service, run, restarts } = setup();
    await service.start();
    daemon.shellStatus = 404;
    const result = await run();
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('404');
    expect(restarts()).toBe(0);
  });
});
