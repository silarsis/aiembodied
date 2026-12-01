import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  TerminalBridge,
  TerminalConfig,
  TerminalView,
} from '../../../main/src/shared/terminal/bridge-types.js';
import { builtInServers, defaultRoutes } from '../../../main/src/shared/config/model-routing.js';
import { DEFAULT_PROVIDER_SETTINGS } from '../../../main/src/shared/config/provider-settings.js';
import { ModelsDialog } from '../../src/settings/models-dialog.js';
import { TerminalSettings } from '../../src/settings/terminal-settings.js';
import type { ModelsBridge } from '../../src/preload-api.js';

const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value() {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value() {
      this.open = false;
    },
  });
});
afterAll(() => {
  for (const [name, descriptor] of [
    ['showModal', originalShow],
    ['close', originalClose],
  ] as const) {
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  }
});

const initial: TerminalConfig = {
  enabled: true,
  places: [
    { name: 'home-echo', hostPath: 'C:\\t\\home\\echo', mountPath: '/home/echo', readOnly: false },
    { name: 'shared', hostPath: 'C:\\t\\shared', mountPath: '/shared', readOnly: false },
  ],
  characters: [{ avatarId: 'echo', preset: 'helper', places: ['home-echo', 'shared'] }],
};

function terminalBridge(config: TerminalConfig = initial) {
  let current = config;
  const view = (): TerminalView => ({
    config: current,
    status: { state: 'ready', url: 'http://127.0.0.1:8765', logFile: 'C:\\logs\\mirage.log' },
    avatars: [
      { id: 'echo', name: 'Echo' },
      { id: 'sage', name: 'Sage' },
    ],
    homeBase: 'C:\\Documents\\aiembodied-terminal\\home',
  });
  const api = {
    get: vi.fn(async () => view()),
    set: vi.fn(async (next: TerminalConfig) => {
      current = next;
      return view();
    }),
    addCharacter: vi.fn(async (avatarId: string) => {
      current = {
        ...current,
        characters: [
          ...current.characters,
          { avatarId, preset: 'helper', places: [`home-${avatarId}`, 'shared'] },
        ],
      };
      return view();
    }),
    restart: vi.fn(async () => view()),
    tryCommand: vi.fn(async () => ({ text: 'hello from the terminal', ok: true })),
    recent: vi.fn(async () => [
      { at: 1_700_000_000_000, avatarId: 'echo', command: 'ls /shared', commandOutcome: 'ran' },
    ]),
    pickFolder: vi.fn(async () => 'C:\\picked'),
  };
  return api as typeof api & TerminalBridge;
}

describe('Terminal page', () => {
  it('shows the service, places, characters, try it and recent commands', async () => {
    render(<TerminalSettings api={terminalBridge()} />);
    expect(await screen.findByText('Service')).toBeTruthy();
    expect(screen.getByLabelText('Running')).toBeTruthy();
    expect(screen.getByText('Log: C:\\logs\\mirage.log')).toBeTruthy();
    expect(screen.getByLabelText('Mount path of shared')).toHaveProperty('value', '/shared');
    expect(screen.getByLabelText('Echo')).toHaveProperty('value', 'helper');
    expect(screen.getByLabelText('Sage')).toHaveProperty('value', 'off');
    expect(screen.getByText('Try it')).toBeTruthy();
    expect(await screen.findByText('ls /shared')).toBeTruthy();
  });

  it('saves the on/off checkbox and restarts on request', async () => {
    const api = terminalBridge();
    render(<TerminalSettings api={api} />);
    fireEvent.click(await screen.findByLabelText('Use the terminal'));
    await waitFor(() => expect(api.set).toHaveBeenCalledWith({ ...initial, enabled: false }));
    fireEvent.click(screen.getByText('Restart'));
    await waitFor(() => expect(api.restart).toHaveBeenCalled());
  });

  it('changes a preset with set, and gives a character with no terminal one with add-character', async () => {
    const api = terminalBridge();
    render(<TerminalSettings api={api} />);
    fireEvent.change(await screen.findByLabelText('Echo'), { target: { value: 'look' } });
    await waitFor(() =>
      expect(api.set).toHaveBeenCalledWith({
        ...initial,
        characters: [{ avatarId: 'echo', preset: 'look', places: ['home-echo', 'shared'] }],
      }),
    );

    fireEvent.change(screen.getByLabelText('Sage'), { target: { value: 'trusted' } });
    await waitFor(() => expect(api.addCharacter).toHaveBeenCalledWith('sage'));
    await waitFor(() =>
      expect(api.set).toHaveBeenLastCalledWith(
        expect.objectContaining({
          characters: expect.arrayContaining([
            { avatarId: 'sage', preset: 'trusted', places: ['home-sage', 'shared'] },
          ]),
        }),
      ),
    );
  });

  it('turns a character off, and edits which places it sees', async () => {
    const api = terminalBridge();
    render(<TerminalSettings api={api} />);
    fireEvent.click(await screen.findByLabelText('Echo sees shared'));
    await waitFor(() =>
      expect(api.set).toHaveBeenCalledWith({
        ...initial,
        characters: [{ avatarId: 'echo', preset: 'helper', places: ['home-echo'] }],
      }),
    );
    fireEvent.change(screen.getByLabelText('Echo'), { target: { value: 'off' } });
    await waitFor(() =>
      expect(api.set).toHaveBeenLastCalledWith(expect.objectContaining({ characters: [] })),
    );
  });

  it('adds a place with a name made from its mount path, and removes one', async () => {
    const api = terminalBridge();
    render(<TerminalSettings api={api} />);
    const add = await screen.findByRole('group', { name: 'Add a place' });
    fireEvent.change(within(add).getByLabelText('New place mount path'), {
      target: { value: '/my notes' },
    });
    fireEvent.click(within(add).getByText('Choose…'));
    await waitFor(() =>
      expect(within(add).getByLabelText('New place folder')).toHaveProperty('value', 'C:\\picked'),
    );
    fireEvent.click(within(add).getByText('Add a place'));
    await waitFor(() =>
      expect(api.set).toHaveBeenCalledWith(
        expect.objectContaining({
          places: [
            ...initial.places,
            { name: 'my-notes', hostPath: 'C:\\picked', mountPath: '/my notes', readOnly: true },
          ],
        }),
      ),
    );
    expect(await screen.findByText(/terminal restarts/)).toBeTruthy();

    const shared = screen.getByRole('group', { name: 'Place shared' });
    fireEvent.click(within(shared).getByText('Remove'));
    await waitFor(() =>
      expect(api.set).toHaveBeenLastCalledWith(
        expect.objectContaining({
          characters: [{ avatarId: 'echo', preset: 'helper', places: ['home-echo'] }],
        }),
      ),
    );
  });

  it('runs a command as a character, shows the output and reads the recent commands again', async () => {
    const api = terminalBridge();
    render(<TerminalSettings api={api} />);
    fireEvent.change(await screen.findByLabelText('Command'), { target: { value: 'ls /' } });
    fireEvent.click(screen.getByText('Run'));
    expect(await screen.findByText('hello from the terminal')).toBeTruthy();
    expect(api.tryCommand).toHaveBeenCalledWith('echo', 'ls /');
    await waitFor(() => expect(api.recent).toHaveBeenCalledTimes(2));
  });

  it('shows a failure inline', async () => {
    const api = terminalBridge();
    api.set.mockRejectedValueOnce(new Error('Those terminal settings could not be saved.'));
    render(<TerminalSettings api={api} />);
    fireEvent.click(await screen.findByLabelText('Use the terminal'));
    expect((await screen.findByRole('alert')).textContent).toContain('could not be saved');
  });
});

describe('Terminal in the Models and servers pop-up', () => {
  it('has a Terminal item in the Setup group that opens the page', async () => {
    const servers = builtInServers({
      providers: DEFAULT_PROVIDER_SETTINGS,
      comfyUiBaseUrl: 'http://127.0.0.1:8188',
    }).map((server) => ({ ...server, hasKey: false }));
    const models = {
      get: vi.fn(async () => ({ servers, routes: defaultRoutes(DEFAULT_PROVIDER_SETTINGS) })),
      probe: vi.fn(),
    } as unknown as ModelsBridge;
    render(<ModelsDialog api={models} terminalApi={terminalBridge()} onClose={vi.fn()} />);
    const rail = await screen.findByRole('navigation', { name: 'Model uses' });
    fireEvent.click(within(rail).getByText('Terminal', { selector: '.modelsDialog__item > span' }));
    expect(await screen.findByRole('heading', { name: 'Terminal' })).toBeTruthy();
  });
});
