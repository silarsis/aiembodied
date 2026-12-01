import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemorySecretStore } from '../../src/config/secret-store.js';
import { normalizeRecord } from '../../src/diagnostics/diagnostic-record.js';
import { MirageClient } from '../../src/terminal/client.js';
import { TerminalService } from '../../src/terminal/terminal-service.js';
import { createTerminalTool } from '../../src/terminal/tool.js';
import { ApprovalBroker } from '../../src/tools/approvals.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { FIXED_CONFIG } from './fixed-config.js';

const TOOL = 'terminal:terminal';
const TOKEN = 'tok-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ASK = 'requires approval: Deleting files needs Kevin (ask a42199da2e54)\n';
const repoRoot = path.resolve(__dirname, '../../../..');

let userData: string;
beforeEach(async () => {
  userData = await mkdtemp(path.join(os.tmpdir(), 'terminal-log-'));
});
afterEach(async () => {
  await rm(userData, { recursive: true, force: true });
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** A fake Mirage; `shell` answers each command line. */
function fakeMirage(
  shell: (command: string) => Response,
  options: { workspace?: 'new' | 'exists' } = {},
) {
  let created = false;
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (url.pathname === '/v1/health') return json({});
    if (method === 'POST' && url.pathname === '/v1/workspaces') {
      const conflict = options.workspace === 'exists' && !created;
      created = true;
      return json({}, conflict ? 409 : 201);
    }
    if (method === 'GET' && url.pathname === '/v1/workspaces/aiembodied')
      return json({ status: 'running' });
    if (url.pathname.includes('/sessions')) return json({}, method === 'DELETE' ? 404 : 201);
    if (url.pathname.includes('/tools/shell'))
      return shell((JSON.parse(String(init?.body)) as { command: string }).command);
    return json({});
  });
}

function setup(fetchFn: typeof fetch) {
  const records: Array<{ level: string; message: string; data: Record<string, unknown> }> = [];
  const record =
    (level: string) =>
    (message: string, data: Record<string, unknown> = {}) => {
      records.push({ level, message, data });
    };
  const logger = { info: record('info'), warn: record('warn'), error: record('error') };
  const service = new TerminalService({
    config: () => FIXED_CONFIG,
    secretStore: new InMemorySecretStore(),
    userDataPath: userData,
    repoRoot,
    logger,
    env: { MIRAGE_TOKEN: TOKEN },
    platform: 'linux',
    makeClient: (baseUrl, token) => new MirageClient({ baseUrl, token, fetchFn }),
  });
  const registry = new ToolRegistry();
  const broker = new ApprovalBroker({ registry, logger: { info: vi.fn(), warn: vi.fn() } });
  registry.register(
    createTerminalTool({
      config: () => FIXED_CONFIG,
      client: () => service.client(),
      unavailableReason: () => service.unavailableReason(),
      generation: () => service.generation(),
      recover: (cause) => service.recover(cause),
      approvals: broker,
      logger,
    }),
  );
  return { service, registry, broker, records };
}

const shellReply = (text: string, isError = false) => json({ text, is_error: isError });

/** The app's logger hands the diagnostics store `{ level, message, ...fields }`. */
function expectStored(records: Array<{ level: string; message: string; data: object }>): void {
  for (const { level, message, data } of records) {
    const stored = normalizeRecord({ level, message, ...data }, { sourceId: 'app' }, 1);
    expect(stored, message).not.toBeNull();
    expect(stored?.data.component).toBe('terminal');
  }
}

describe('terminal logging', () => {
  it('logs every line with the terminal component and a Terminal: message, and never the token', async () => {
    const fetchFn = fakeMirage((command) =>
      shellReply(command === 'bad' ? 'nope' : 'hello\n', command === 'bad'),
    );
    const { service, registry, records } = setup(fetchFn);
    await service.start();
    await registry.execute(TOOL, { command: 'echo hello' }, { avatarId: 'echo' });
    await registry.execute(TOOL, { command: 'bad' }, { avatarId: 'echo' });
    await registry.execute(TOOL, { command: 'ls' }, { avatarId: 'sage' });

    expect(records.length).toBeGreaterThan(4);
    for (const { message, data } of records) {
      expect(message).toMatch(/^Terminal: /);
      expect(data.component).toBe('terminal');
    }
    expect(JSON.stringify(records)).not.toContain(TOKEN);
    expectStored(records);
  });

  it('logs the lifecycle of a start', async () => {
    const { service, records } = setup(fakeMirage(() => shellReply(''), { workspace: 'exists' }));
    await service.start();
    const messages = records.map((r) => r.message);
    expect(messages).toEqual([
      'Terminal: start requested',
      'Terminal: workspace ready',
      'Terminal: ready',
    ]);
    expect(records[0].data).toMatchObject({
      url: 'http://127.0.0.1:8765',
      platform: 'linux',
      places: 4,
    });
    expect(records[1].data).toMatchObject({ replaced: true, started: false });
  });

  it('logs a failed start with Mirage status and error code', async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/health')) return json({});
      void init;
      return json({ error: { code: 'bad_config', message: 'no' } }, 422);
    });
    const { service, records } = setup(fetchFn);
    await service.start();
    const failure = records.find((r) => r.message === 'Terminal: could not start');
    expect(failure?.level).toBe('error');
    expect(failure?.data).toMatchObject({ status: 422, code: 'bad_config' });
    expect(String(failure?.data.error)).toContain('422');
  });

  it('logs one info line per command with the command, size and output under output', async () => {
    const { service, registry, records } = setup(fakeMirage(() => shellReply('x'.repeat(5000))));
    await service.start();
    const command = `echo ${'a'.repeat(300)}`;
    await registry.execute(TOOL, { command }, { avatarId: 'echo' });
    const lines = records.filter((r) => r.message === 'Terminal: command ran');
    expect(lines).toHaveLength(1);
    const { level, data } = lines[0];
    expect(level).toBe('info');
    expect(data).toMatchObject({
      avatarId: 'echo',
      outcome: 'succeeded',
      commandOutcome: 'ran',
      isError: false,
      outputChars: 5000,
    });
    expect(String(data.command)).toHaveLength(201);
    expect(String(data.command).endsWith('…')).toBe(true);
    expect(String(data.output)).toHaveLength(2000);
    expect(data.durationMs).toEqual(expect.any(Number));
  });

  it('warns when Mirage reports an error, and when a call throws', async () => {
    const { service, registry, records } = setup(
      fakeMirage((command) =>
        command === 'boom' ? json({ error: { code: 'internal' } }, 500) : shellReply('oops', true),
      ),
    );
    await service.start();
    await registry.execute(TOOL, { command: 'cat x' }, { avatarId: 'echo' });
    await registry.execute(TOOL, { command: 'boom' }, { avatarId: 'echo' });
    const errored = records.find((r) => r.message === 'Terminal: command returned an error');
    expect(errored).toMatchObject({
      level: 'warn',
      data: { outcome: 'failed', commandOutcome: 'error', isError: true },
    });
    const failed = records.find((r) => r.message === 'Terminal: command failed');
    expect(failed).toMatchObject({
      level: 'warn',
      data: {
        outcome: 'failed',
        commandOutcome: 'failed',
        status: 500,
        code: 'internal',
        command: 'boom',
      },
    });
    expect(String(failed?.data.error)).toContain('500');
    expectStored(records);
  });

  it('logs a refused avatar and an unavailable terminal', async () => {
    const { registry, records } = setup(
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    await registry.execute(TOOL, { command: 'ls' }, { avatarId: 'sage' });
    await registry.execute(TOOL, { command: 'ls' }, { avatarId: 'echo' });
    expect(records.find((r) => r.data.commandOutcome === 'refused')?.data).toMatchObject({
      avatarId: 'sage',
      command: 'ls',
    });
    expect(records.find((r) => r.data.commandOutcome === 'unavailable')?.level).toBe('warn');
    expectStored(records);
  });

  it('logs the ask, the approved rerun, a denial and a forged key once each', async () => {
    let calls = 0;
    const { service, registry, broker, records } = setup(
      fakeMirage(() => shellReply(calls++ === 0 ? ASK : '', calls === 1)),
    );
    await service.start();
    await registry.execute(TOOL, { command: 'rm /shared/a' }, { avatarId: 'echo' });
    const held = records.find((r) => r.message === 'Terminal: command held for approval');
    expect(held?.data).toMatchObject({
      outcome: 'waiting',
      commandOutcome: 'ask',
      askId: 'a42199da2e54',
      reason: 'Deleting files needs Kevin',
    });

    const [approval] = broker.list();
    await broker.approve(approval.id, 'card');
    const rerun = records.filter((r) => r.data.approved === true);
    expect(rerun).toHaveLength(1);
    expect(rerun[0].data).toMatchObject({
      askId: 'a42199da2e54',
      avatarId: 'echo',
      outcome: 'succeeded',
      commandOutcome: 'ran',
    });

    await registry.execute(TOOL, { command: 'rm /shared/b' }, { avatarId: 'echo' });
    calls = 0;
    await registry.execute(TOOL, { command: 'rm /shared/c' }, { avatarId: 'echo' });
    const [next] = broker.list();
    broker.decline(next.id);
    expect(records.find((r) => r.message === 'Terminal: ask not approved')?.data).toMatchObject({
      avatarId: 'echo',
      decision: 'declined',
    });

    await registry.execute(TOOL, { command: 'x', approvalKey: 'forged' }, { avatarId: 'echo' });
    expect(records.find((r) => r.message === 'Terminal: unknown approval key refused')?.level).toBe(
      'warn',
    );
    expectStored(records);
  });
});
