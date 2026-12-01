import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemorySecretStore } from '../../src/config/secret-store.js';
import { MirageClient } from '../../src/terminal/client.js';
import { TerminalService } from '../../src/terminal/terminal-service.js';
import type { TerminalConfig } from '../../src/shared/terminal/types.js';
import { FIXED_CONFIG, GITHUB_CONFIG } from './fixed-config.js';

const repoRoot = path.resolve(__dirname, '../../../..');
let userData: string;

beforeEach(async () => {
  userData = await mkdtemp(path.join(os.tmpdir(), 'terminal-service-'));
});
afterEach(async () => {
  await rm(userData, { recursive: true, force: true });
});

function setup(
  platform: string,
  up: boolean[],
  afterwards = true,
  config: () => TerminalConfig = () => FIXED_CONFIG,
  env: NodeJS.ProcessEnv = {},
) {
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
    config,
    secretStore,
    userDataPath: userData,
    repoRoot,
    logger,
    env,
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

  it('counts each build of the workspace, and not a failed one', async () => {
    const { service, createOrReplaceWorkspace } = setup('linux', [true]);
    expect(service.generation()).toBe(0);
    await service.start();
    expect(service.generation()).toBe(1);
    await service.apply();
    expect(service.generation()).toBe(2);
    createOrReplaceWorkspace.mockRejectedValueOnce(new Error('Mirage said 500'));
    await service.apply();
    expect(service.generation()).toBe(2);
  });
});

describe('TerminalService status, apply and restart', () => {
  it('is off while the settings say so, and reports starting, ready and why it is unavailable', async () => {
    const off = setup('linux', [], true, () => ({ ...FIXED_CONFIG, enabled: false }));
    expect(off.service.status().state).toBe('off');
    await off.service.apply();
    expect(off.createOrReplaceWorkspace).not.toHaveBeenCalled();

    const ready = setup('linux', [true]);
    expect(ready.service.status()).toEqual({ state: 'starting', url: 'http://127.0.0.1:8765' });
    const starting = ready.service.start();
    expect(ready.service.status().state).toBe('starting');
    await starting;
    expect(ready.service.status().state).toBe('ready');

    const failed = setup('linux', [false]);
    await failed.service.start();
    expect(failed.service.status()).toMatchObject({
      state: 'unavailable',
      reason: expect.stringContaining('not running'),
    });
  });

  it('gives the start script log on Windows', () => {
    const { service } = setup('win32', []);
    expect(service.status().logFile).toBe(path.join(userData, 'logs', 'mirage.log'));
  });

  it('apply starts again with the new settings, and shares a start that is already running', async () => {
    let config = FIXED_CONFIG;
    const { service, createOrReplaceWorkspace } = setup('linux', [], true, () => config);
    await service.start();
    config = { ...FIXED_CONFIG, characters: [FIXED_CONFIG.characters[0]] };
    await service.apply();
    expect(createOrReplaceWorkspace).toHaveBeenCalledTimes(2);
    const { profiles } = (
      createOrReplaceWorkspace.mock.calls[1] as unknown as [string, object]
    )[1] as {
      profiles: Record<string, unknown>;
    };
    expect(Object.keys(profiles)).toEqual(['nobody', 'avatar-echo']);

    await Promise.all([service.restart(), service.restart()]);
    expect(createOrReplaceWorkspace).toHaveBeenCalledTimes(3);
  });

  it('restart relaunches the container even when the places are the same', async () => {
    const first = setup('win32', [false, true]);
    await first.service.start();
    expect(first.launch).toHaveBeenCalledTimes(1);

    const again = setup('win32', [true, true, false, true]);
    await again.service.restart();
    expect(again.launch).toHaveBeenCalledTimes(1);
    expect(again.logger.info).toHaveBeenCalledWith(
      'Terminal: launching the container',
      expect.objectContaining({ reason: 'restart requested' }),
    );
    expect(again.service.status().state).toBe('ready');
  });

  describe('with a 1Password vault', () => {
    const VAULT_TOKEN = 'ops_FAKEservice0123456789';
    const withToken = { OP_SERVICE_ACCOUNT_TOKEN: VAULT_TOKEN };
    const workspaceOf = (create: { mock: { calls: unknown[][] } }, call = 0) =>
      create.mock.calls[call][1] as { secrets?: unknown; network: unknown };

    it('builds the workspace with the systems only while the token is set', async () => {
      const on = setup('linux', [], true, () => GITHUB_CONFIG, withToken);
      await on.service.start();
      expect(on.service.vaultTokenSet()).toBe(true);
      expect(workspaceOf(on.createOrReplaceWorkspace).secrets).toEqual({
        op: { source: '1password' },
      });

      const off = setup('linux', [], true, () => GITHUB_CONFIG, { OP_SERVICE_ACCOUNT_TOKEN: ' ' });
      await off.service.start();
      expect(off.service.vaultTokenSet()).toBe(false);
      expect(workspaceOf(off.createOrReplaceWorkspace).secrets).toBeUndefined();
      expect(workspaceOf(off.createOrReplaceWorkspace).network).toBe(false);
    });

    it('hands the token to the start script through the environment, and keeps it out of the config and logs', async () => {
      const { service, launch, createOrReplaceWorkspace, logger } = setup(
        'win32',
        [false, true],
        true,
        () => GITHUB_CONFIG,
        withToken,
      );
      await service.start();
      const [command, env] = launch.mock.calls[0];
      expect(env.OP_SERVICE_ACCOUNT_TOKEN).toBe(VAULT_TOKEN);
      expect(command).not.toContain(VAULT_TOKEN);
      expect(JSON.stringify(createOrReplaceWorkspace.mock.calls)).not.toContain(VAULT_TOKEN);
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain(VAULT_TOKEN);
    });

    it('launches the container again when the token appears, and only keeps the fact in the signature', async () => {
      await setup('win32', [false, true], true, () => GITHUB_CONFIG).service.start();

      const same = setup('win32', [true], true, () => GITHUB_CONFIG);
      await same.service.start();
      expect(same.launch).not.toHaveBeenCalled();

      const added = setup('win32', [true, true, false, true], true, () => GITHUB_CONFIG, withToken);
      await added.service.start();
      expect(added.launch).toHaveBeenCalledTimes(1);
      expect(added.logger.info).toHaveBeenCalledWith(
        'Terminal: launching the container',
        expect.objectContaining({ reason: 'places changed' }),
      );
      const signature = await readFile(path.join(userData, 'mirage', 'places.sig'), 'utf8');
      expect(signature).toMatch(/^[0-9a-f]{64}$/);
    });

    it("reports a workspace the vault could not fill as unavailable, with Mirage's words", async () => {
      const { service, createOrReplaceWorkspace } = setup(
        'linux',
        [],
        true,
        () => GITHUB_CONFIG,
        withToken,
      );
      createOrReplaceWorkspace.mockRejectedValueOnce(
        new Error(
          'Could not create workspace: Mirage said 400 mounts./repos/demo.config.token: cannot fetch from op',
        ),
      );
      await service.start();
      expect(service.status()).toMatchObject({
        state: 'unavailable',
        reason: expect.stringContaining('cannot fetch from op'),
      });
    });
  });
});
