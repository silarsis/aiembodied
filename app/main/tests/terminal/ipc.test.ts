import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DiagnosticRecord } from '../../src/shared/diagnostics/types.js';
import type { TerminalConfig, TerminalView } from '../../src/shared/terminal/types.js';
import { registerTerminalIpc } from '../../src/terminal/ipc.js';
import { sanitizeTerminalConfig } from '../../src/terminal/config.js';
import { ToolRegistry, type RegisteredTool } from '../../src/tools/tool-registry.js';
import { FIXED_CONFIG } from './fixed-config.js';

vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ['/picked'] })) },
}));

const DOCUMENTS = path.join(path.sep, 'docs');
const HOME_BASE = path.join(DOCUMENTS, 'aiembodied-terminal', 'home');

type Handler = (event: unknown, ...args: unknown[]) => unknown;

function terminalTool(execute: RegisteredTool['execute']): RegisteredTool {
  return {
    id: 'terminal:terminal',
    serverId: 'terminal',
    toolName: 'terminal',
    description: '',
    inputSchema: { type: 'object' },
    enabled: true,
    confirmationLevel: 'notify',
    execute,
  };
}

function setup(
  config: TerminalConfig = FIXED_CONFIG,
  options: {
    records?: Partial<DiagnosticRecord>[];
    execute?: RegisteredTool['execute'];
    vaultToken?: boolean;
  } = {},
) {
  const handlers = new Map<string, Handler>();
  let stored = config;
  const manager = {
    getTerminal: () => structuredClone(stored),
    setTerminal: vi.fn(async (next: unknown) => {
      const sanitized = sanitizeTerminalConfig(next);
      if (!sanitized) throw new Error('Those terminal settings could not be saved.');
      stored = sanitized;
      return structuredClone(stored);
    }),
  };
  const service = {
    status: vi.fn(() => ({ state: 'ready' as const, url: 'http://127.0.0.1:8765' })),
    apply: vi.fn(async () => undefined),
    restart: vi.fn(async () => undefined),
    vaultTokenSet: vi.fn(() => options.vaultToken ?? false),
  };
  const registry = new ToolRegistry();
  registry.register(terminalTool(options.execute ?? (async () => 'ok')));
  const snapshot = vi.fn(async () => ({ records: (options.records ?? []) as DiagnosticRecord[] }));
  registerTerminalIpc({
    handle: (channel, listener) => handlers.set(channel, listener as Handler),
    manager,
    service,
    registry,
    avatars: () => [
      { id: 'echo', name: 'Echo' },
      { id: 'sage', name: 'Sage' },
    ],
    diagnostics: { snapshot } as never,
    documentsPath: DOCUMENTS,
  });
  const call = async <T>(channel: string, ...args: unknown[]): Promise<T> =>
    (await handlers.get(channel)?.({}, ...args)) as T;
  return { call, manager, service, snapshot };
}

describe('terminal IPC', () => {
  it('shows the settings, status, avatars and where homes are made', async () => {
    const { call } = setup();
    const view = await call<TerminalView>('terminal:get');
    expect(view.config).toEqual(FIXED_CONFIG);
    expect(view.status.state).toBe('ready');
    expect(view.avatars).toEqual([
      { id: 'echo', name: 'Echo' },
      { id: 'sage', name: 'Sage' },
    ]);
    expect(view.homeBase).toBe(HOME_BASE);
  });

  it('says whether the vault token is set, never what it is', async () => {
    expect((await setup().call<TerminalView>('terminal:get')).vaultToken).toBe(false);
    const view = await setup(FIXED_CONFIG, { vaultToken: true }).call<TerminalView>('terminal:get');
    expect(view.vaultToken).toBe(true);
  });

  it('saves settings and applies them', async () => {
    const { call, service } = setup();
    const next = { ...FIXED_CONFIG, enabled: false };
    const view = await call<TerminalView>('terminal:set', next);
    expect(view.config.enabled).toBe(false);
    expect(service.apply).toHaveBeenCalledTimes(1);
  });

  it('gives a new character a home, the Helper preset and the shared folder', async () => {
    const { call, service } = setup();
    const view = await call<TerminalView>('terminal:add-character', 'sage');
    expect(view.config.places).toContainEqual({
      name: 'home-sage',
      hostPath: path.join(HOME_BASE, 'sage'),
      mountPath: '/home/sage',
      readOnly: false,
    });
    expect(view.config.characters).toContainEqual({
      avatarId: 'sage',
      preset: 'helper',
      places: ['home-sage', 'shared'],
      systems: [],
    });
    expect(service.apply).toHaveBeenCalledTimes(1);
  });

  it('keeps an existing home, and adds nothing for a character that already has a terminal', async () => {
    const { call, manager } = setup();
    await call('terminal:add-character', 'echo');
    expect(manager.setTerminal).not.toHaveBeenCalled();
  });

  it('refuses an avatar id that is not a safe folder name', async () => {
    const { call } = setup();
    await expect(call('terminal:add-character', '../evil')).rejects.toThrow('usable id');
    await expect(call('terminal:add-character', 'Sage')).rejects.toThrow('usable id');
  });

  it('restarts the terminal', async () => {
    const { call, service } = setup();
    await call('terminal:restart');
    expect(service.restart).toHaveBeenCalledTimes(1);
  });

  it('runs a command through the tool as that avatar, and reports a failure with its message', async () => {
    const execute = vi.fn<RegisteredTool['execute']>(async (params, context) => {
      if ((params as { command: string }).command === 'boom')
        throw new Error('sage has no terminal.');
      return `ran ${(params as { command: string }).command} as ${context?.avatarId}`;
    });
    const { call } = setup(FIXED_CONFIG, { execute });
    expect(await call('terminal:try', { avatarId: 'echo', command: 'ls' })).toEqual({
      text: 'ran ls as echo',
      ok: true,
    });
    expect(await call('terminal:try', { avatarId: 'sage', command: 'boom' })).toEqual({
      text: 'sage has no terminal.',
      ok: false,
    });
  });

  it('lists the latest command lines, newest first', async () => {
    const line = (n: number, message: string, outcome: string): Partial<DiagnosticRecord> => ({
      message,
      occurredAt: n,
      avatarId: 'echo',
      durationMs: n,
      attributes: { command: `cmd ${n}`, commandOutcome: outcome },
    });
    const records = [
      line(1, 'Terminal: ready', 'ran'),
      ...Array.from({ length: 35 }, (_, index) => line(index + 2, 'Terminal: command ran', 'ran')),
    ];
    const { call, snapshot } = setup(FIXED_CONFIG, { records });
    const recent = await call<{ at: number; command: string }[]>('terminal:recent');
    expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ component: 'terminal' }));
    expect(recent).toHaveLength(30);
    expect(recent[0]).toEqual({
      at: 36,
      avatarId: 'echo',
      command: 'cmd 36',
      commandOutcome: 'ran',
      durationMs: 36,
    });
    expect(recent.at(-1)?.command).toBe('cmd 7');
  });

  it('passes the systems a command touched through, and leaves the field out otherwise', async () => {
    const record = (n: number, systems?: unknown): Partial<DiagnosticRecord> => ({
      message: 'Terminal: command ran',
      occurredAt: n,
      avatarId: 'echo',
      attributes: { command: `cmd ${n}`, commandOutcome: 'ran', ...(systems ? { systems } : {}) },
    });
    const { call } = setup(FIXED_CONFIG, {
      records: [record(1), record(2, ['github']), record(3, 'github')],
    });
    const recent = await call<{ command: string; systems?: string[] }[]>('terminal:recent');
    expect(recent.map((entry) => [entry.command, entry.systems])).toEqual([
      ['cmd 3', undefined],
      ['cmd 2', ['github']],
      ['cmd 1', undefined],
    ]);
  });

  it('picks a folder', async () => {
    const { call } = setup();
    expect(await call('terminal:pick-folder')).toBe('/picked');
  });
});
