import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemorySecretStore } from '../../src/config/secret-store.js';
import { MirageClient } from '../../src/terminal/client.js';
import { TerminalService } from '../../src/terminal/terminal-service.js';
import { FIXED_CONFIG } from './fixed-config.js';

const repoRoot = path.resolve(__dirname, '../../../..');
let userData: string;

beforeEach(async () => {
  userData = await mkdtemp(path.join(os.tmpdir(), 'terminal-service-'));
});
afterEach(async () => {
  await rm(userData, { recursive: true, force: true });
});

function setup(platform: string, up: boolean[], afterwards = true) {
  const calls: string[] = [];
  const isUp = vi.fn(async () => up.shift() ?? afterwards);
  const createOrReplaceWorkspace = vi.fn(async () => ({ replaced: false, started: false }));
  const client = { isUp, createOrReplaceWorkspace } as unknown as MirageClient;
  const makeClient = vi.fn((baseUrl: string, token: string) => {
    calls.push(`${baseUrl} ${token.length}`);
    return client;
  });
  const launch = vi.fn();
  const secretStore = new InMemorySecretStore();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new TerminalService({
    config: () => FIXED_CONFIG,
    secretStore,
    userDataPath: userData,
    repoRoot,
    logger,
    env: {},
    platform,
    launch,
    makeClient,
    readyTimeoutMs: 50,
    pollMs: 5,
  });
  return { service, launch, createOrReplaceWorkspace, secretStore, logger, calls };
}

describe('TerminalService on Windows', () => {
  it('starts the container when nothing answers, then creates the workspace', async () => {
    const { service, launch, createOrReplaceWorkspace, secretStore, calls } = setup('win32', [
      false,
      false,
      true,
    ]);
    await service.start();

    expect(service.client()).not.toBeNull();
    expect(calls).toEqual(['http://127.0.0.1:8765 64']);
    expect(await secretStore.getSecret('MIRAGE_AUTH_TOKEN')).toHaveLength(64);
    expect(launch).toHaveBeenCalledTimes(1);
    const [command, env] = launch.mock.calls[0];
    expect(command).toContain('start.ps1');
    expect(command).toContain('mirage.pid');
    expect(env.MIRAGE_AUTH_TOKEN).toBe(await secretStore.getSecret('MIRAGE_AUTH_TOKEN'));
    expect(createOrReplaceWorkspace).toHaveBeenCalledWith('aiembodied', expect.any(Object));
    const places = JSON.parse(await readFile(path.join(userData, 'mirage', 'places.json'), 'utf8'));
    expect(places[0]).toEqual({
      name: 'home-echo',
      hostPath: 'C:\\t\\home\\echo',
      containerPath: '/places/home-echo/echo',
      readOnly: false,
    });
  });

  it('leaves a running daemon alone while its places are the same, and restarts it when they change', async () => {
    const first = setup('win32', [false, true]);
    await first.service.start();
    expect(first.launch).toHaveBeenCalledTimes(1);

    const same = setup('win32', [true]);
    await same.service.start();
    expect(same.launch).not.toHaveBeenCalled();
    expect(same.createOrReplaceWorkspace).toHaveBeenCalled();

    await rm(path.join(userData, 'mirage', 'places.sig'));
    // The old container still answers for a moment; the wait is for the new one.
    const changed = setup('win32', [true, true, false, true]);
    await changed.service.start();
    expect(changed.launch).toHaveBeenCalledTimes(1);
    expect(changed.service.client()).not.toBeNull();
  });

  it('starts a reused container again when it refuses the token', async () => {
    await setup('win32', [false, true]).service.start();

    // A new dev run has a new token; the container left running still holds the old one.
    const up = [true, true, false, true];
    let refused = false;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/health')
        return (up.shift() ?? true) ? new Response('{}') : new Response('{}', { status: 503 });
      if (init?.method === 'POST' && url.pathname === '/v1/workspaces' && !refused) {
        refused = true;
        return new Response('{"error":{"code":"unauthorized"}}', { status: 401 });
      }
      return new Response('{"status":"running"}', { status: 201 });
    });
    const launch = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const service = new TerminalService({
      config: () => FIXED_CONFIG,
      secretStore: new InMemorySecretStore(),
      userDataPath: userData,
      repoRoot,
      logger,
      env: {},
      platform: 'win32',
      launch,
      makeClient: (baseUrl, token) => new MirageClient({ baseUrl, token, fetchFn }),
      readyTimeoutMs: 50,
      pollMs: 5,
    });
    await service.start();

    expect(service.client()).not.toBeNull();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      'Terminal: launching the container',
      expect.objectContaining({ reason: 'token refused' }),
    );
  });

  it('reports why when the daemon never answers, without throwing', async () => {
    const { service, logger } = setup('win32', [], false);
    await service.start();
    expect(service.client()).toBeNull();
    expect(service.unavailableReason()).toContain('did not answer');
    expect(logger.error).toHaveBeenCalledWith(
      'Terminal: could not start',
      expect.objectContaining({ error: expect.stringContaining('did not answer') }),
    );
  });

  it("fails at once with the start script's error instead of waiting out the deadline", async () => {
    const { service, launch, logger } = setup('win32', [], false);
    launch.mockImplementation(() => {
      const logs = path.join(userData, 'logs');
      mkdirSync(logs, { recursive: true });
      writeFileSync(path.join(logs, 'mirage.err.log'), 'docker: invalid spec: too many colons\n');
    });
    await service.start();
    expect(service.unavailableReason()).toContain('too many colons');
    expect(service.unavailableReason()).not.toContain('did not answer');
    expect(logger.error).toHaveBeenCalledWith(
      'Terminal: could not start',
      expect.objectContaining({ error: expect.stringContaining('start script failed') }),
    );
  });
});

describe('TerminalService off Windows', () => {
  it('only uses a daemon that is already running', async () => {
    const running = setup('linux', [true]);
    await running.service.start();
    expect(running.launch).not.toHaveBeenCalled();
    expect(running.service.client()).not.toBeNull();

    const missing = setup('linux', [false]);
    await missing.service.start();
    expect(missing.service.client()).toBeNull();
    expect(missing.service.unavailableReason()).toContain('not running');
  });
});
