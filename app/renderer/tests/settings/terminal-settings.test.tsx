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
  vault: 'bot',
  systems: [],
  characters: [
    { avatarId: 'echo', preset: 'helper', places: ['home-echo', 'shared'], systems: [] },
  ],
};

function terminalBridge(config: TerminalConfig = initial, vaultToken = true) {
  let current = config;
  const view = (): TerminalView => ({
    config: current,
    status: { state: 'ready', url: 'http://127.0.0.1:8765', logFile: 'C:\\logs\\mirage.log' },
    avatars: [
      { id: 'echo', name: 'Echo' },
      { id: 'sage', name: 'Sage' },
    ],
    homeBase: 'C:\\Documents\\aiembodied-terminal\\home',
    vaultToken,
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
          { avatarId, preset: 'helper', places: [`home-${avatarId}`, 'shared'], systems: [] },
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
        characters: [
          { avatarId: 'echo', preset: 'look', places: ['home-echo', 'shared'], systems: [] },
        ],
      }),
    );

    fireEvent.change(screen.getByLabelText('Sage'), { target: { value: 'trusted' } });
    await waitFor(() => expect(api.addCharacter).toHaveBeenCalledWith('sage'));
    await waitFor(() =>
      expect(api.set).toHaveBeenLastCalledWith(
        expect.objectContaining({
          characters: expect.arrayContaining([
            {
              avatarId: 'sage',
              preset: 'trusted',
              places: ['home-sage', 'shared'],
              systems: [],
            },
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
        characters: [{ avatarId: 'echo', preset: 'helper', places: ['home-echo'], systems: [] }],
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
          characters: [{ avatarId: 'echo', preset: 'helper', places: ['home-echo'], systems: [] }],
        }),
      ),
    );
  });

  describe('Systems', () => {
    const github = {
      name: 'github',
      kind: 'github' as const,
      item: 'GitHub',
      field: 'credential',
      repos: [{ owner: 'octo', repo: 'demo', mountPath: '/repos/demo' }],
    };
    const withGithub: TerminalConfig = { ...initial, systems: [github] };

    it('is between Places and Characters, with the vault and the token found', async () => {
      render(<TerminalSettings api={terminalBridge()} />);
      const places = await screen.findByText('Places');
      const systems = screen.getByText('Systems', { selector: '.modelsDialog__group' });
      const characters = screen.getByText('Characters');
      expect(
        places.compareDocumentPosition(systems) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        systems.compareDocumentPosition(characters) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getByLabelText('Vault')).toHaveProperty('value', 'bot');
      expect(screen.getByText('1Password token found in .env')).toBeTruthy();
    });

    it('says what to do when the token is missing', async () => {
      render(<TerminalSettings api={terminalBridge(initial, false)} />);
      expect(
        await screen.findByText(
          'Add OP_SERVICE_ACCOUNT_TOKEN to .env and restart the app to use systems',
        ),
      ).toBeTruthy();
    });

    it('saves the vault name when it is changed', async () => {
      const api = terminalBridge();
      render(<TerminalSettings api={api} />);
      const vault = await screen.findByLabelText('Vault');
      fireEvent.change(vault, { target: { value: 'agents' } });
      fireEvent.blur(vault);
      await waitFor(() => expect(api.set).toHaveBeenCalledWith({ ...initial, vault: 'agents' }));
      expect(await screen.findByText(/terminal restarts to use the new systems/)).toBeTruthy();
    });

    it('adds GitHub with a unique name', async () => {
      const api = terminalBridge();
      render(<TerminalSettings api={api} />);
      fireEvent.click(await screen.findByText('Add GitHub'));
      await waitFor(() =>
        expect(api.set).toHaveBeenLastCalledWith({
          ...initial,
          systems: [{ ...github, repos: [] }],
        }),
      );
      fireEvent.click(screen.getByText('Add GitHub'));
      await waitFor(() =>
        expect(api.set).toHaveBeenLastCalledWith(
          expect.objectContaining({
            systems: [
              expect.objectContaining({ name: 'github' }),
              expect.objectContaining({ name: 'github-2', item: 'GitHub', field: 'credential' }),
            ],
          }),
        ),
      );
    });

    it('removes a system together with its grants', async () => {
      const api = terminalBridge({
        ...withGithub,
        characters: [{ ...initial.characters[0], systems: ['github'] }],
      });
      render(<TerminalSettings api={api} />);
      fireEvent.click(await screen.findByText('Remove system github'));
      await waitFor(() =>
        expect(api.set).toHaveBeenCalledWith({
          ...initial,
          characters: [{ ...initial.characters[0], systems: [] }],
        }),
      );
    });

    it('edits the item and field, adds a repository with a default mount path, and removes it', async () => {
      const api = terminalBridge(withGithub);
      render(<TerminalSettings api={api} />);
      const item = await screen.findByLabelText('1Password item');
      fireEvent.change(item, { target: { value: 'GitHub bot' } });
      fireEvent.blur(item);
      await waitFor(() =>
        expect(api.set).toHaveBeenLastCalledWith({
          ...withGithub,
          systems: [{ ...github, item: 'GitHub bot' }],
        }),
      );

      const add = screen.getByRole('group', { name: 'Add a repository' });
      fireEvent.change(within(add).getByLabelText('New repository owner'), {
        target: { value: 'acme' },
      });
      fireEvent.change(within(add).getByLabelText('New repository name'), {
        target: { value: 'tools' },
      });
      fireEvent.change(within(add).getByLabelText('New repository ref'), {
        target: { value: 'dev' },
      });
      fireEvent.click(within(add).getByText('Add repo'));
      await waitFor(() =>
        expect(api.set).toHaveBeenLastCalledWith(
          expect.objectContaining({
            systems: [
              {
                ...github,
                item: 'GitHub bot',
                repos: [
                  github.repos[0],
                  { owner: 'acme', repo: 'tools', ref: 'dev', mountPath: '/repos/tools' },
                ],
              },
            ],
          }),
        ),
      );

      fireEvent.click(screen.getByLabelText('Remove repository octo/demo'));
      await waitFor(() =>
        expect(api.set).toHaveBeenLastCalledWith(
          expect.objectContaining({
            systems: [
              expect.objectContaining({ repos: [expect.objectContaining({ repo: 'tools' })] }),
            ],
          }),
        ),
      );
    });

    it('does not offer a repository whose mount path is taken', async () => {
      render(<TerminalSettings api={terminalBridge(withGithub)} />);
      const add = await screen.findByRole('group', { name: 'Add a repository' });
      fireEvent.change(within(add).getByLabelText('New repository owner'), {
        target: { value: 'acme' },
      });
      fireEvent.change(within(add).getByLabelText('New repository name'), {
        target: { value: 'demo' },
      });
      expect(within(add).getByText('Add repo')).toHaveProperty('disabled', true);
    });

    it('grants and takes back a system from a character with a checkbox', async () => {
      const api = terminalBridge(withGithub);
      render(<TerminalSettings api={api} />);
      fireEvent.click(await screen.findByLabelText('Echo uses github'));
      await waitFor(() =>
        expect(api.set).toHaveBeenCalledWith({
          ...withGithub,
          characters: [{ ...initial.characters[0], systems: ['github'] }],
        }),
      );
      fireEvent.click(screen.getByLabelText('Echo uses github'));
      await waitFor(() =>
        expect(api.set).toHaveBeenLastCalledWith({
          ...withGithub,
          characters: [{ ...initial.characters[0], systems: [] }],
        }),
      );
    });

    describe('Google Drive', () => {
      const drive = {
        name: 'gdrive',
        kind: 'gdrive' as const,
        item: 'Google Drive Pippina',
        mountPath: '/drive',
      };
      const withDrive: TerminalConfig = { ...initial, systems: [drive] };

      it('adds Google Drive with a unique name', async () => {
        const api = terminalBridge();
        render(<TerminalSettings api={api} />);
        fireEvent.click(await screen.findByText('Add Google Drive'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({ ...initial, systems: [drive] }),
        );
        fireEvent.click(screen.getByText('Add Google Drive'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({
              systems: [drive, { ...drive, name: 'gdrive-2' }],
            }),
          ),
        );
      });

      it('edits the item, the mount path and the folder id, and clears the folder id', async () => {
        const api = terminalBridge(withDrive);
        render(<TerminalSettings api={api} />);
        const item = await screen.findByLabelText('1Password item');
        fireEvent.change(item, { target: { value: 'Drive work' } });
        fireEvent.blur(item);
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({
            ...withDrive,
            systems: [{ ...drive, item: 'Drive work' }],
          }),
        );
        const mount = screen.getByLabelText('Mount path');
        fireEvent.change(mount, { target: { value: '/gdrive' } });
        fireEvent.blur(mount);
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({
            ...withDrive,
            systems: [{ ...drive, item: 'Drive work', mountPath: '/gdrive' }],
          }),
        );
        const folder = screen.getByLabelText('Folder id (optional)');
        fireEvent.change(folder, { target: { value: 'abc_DEF-1' } });
        fireEvent.blur(folder);
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({
            ...withDrive,
            systems: [
              { ...drive, item: 'Drive work', mountPath: '/gdrive', folderId: 'abc_DEF-1' },
            ],
          }),
        );
      });

      it('refuses a mount path that a place uses and a folder id with odd characters', async () => {
        const api = terminalBridge(withDrive);
        render(<TerminalSettings api={api} />);
        const mount = await screen.findByLabelText('Mount path');
        fireEvent.change(mount, { target: { value: '/shared' } });
        fireEvent.blur(mount);
        expect((await screen.findByRole('alert')).textContent).toContain('already used');
        fireEvent.change(mount, { target: { value: '/drive' } });
        const folder = screen.getByLabelText('Folder id (optional)');
        fireEvent.change(folder, { target: { value: 'a b' } });
        fireEvent.blur(folder);
        expect((await screen.findByRole('alert')).textContent).toContain('folder id');
        expect(api.set).not.toHaveBeenCalled();
      });

      it('lists it beside GitHub on the character, grants it, and removes it with its grants', async () => {
        const api = terminalBridge({
          ...withDrive,
          systems: [...withDrive.systems, { ...github }],
        });
        render(<TerminalSettings api={api} />);
        fireEvent.click(await screen.findByLabelText('Echo uses gdrive'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({
              characters: [{ ...initial.characters[0], systems: ['gdrive'] }],
            }),
          ),
        );
        expect(screen.getByLabelText('Echo uses github')).toBeTruthy();
        fireEvent.click(screen.getByText('Remove system gdrive'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({
              systems: [github],
              characters: [{ ...initial.characters[0], systems: [] }],
            }),
          ),
        );
      });
    });

    describe('Gmail', () => {
      const mail = {
        name: 'gmail',
        kind: 'gmail' as const,
        item: 'Gmail Pippina',
        mountPath: '/mail',
      };
      const withMail: TerminalConfig = { ...initial, systems: [mail] };

      it('adds Gmail with a unique name', async () => {
        const api = terminalBridge();
        render(<TerminalSettings api={api} />);
        fireEvent.click(await screen.findByText('Add Gmail'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({ ...initial, systems: [mail] }),
        );
        fireEvent.click(screen.getByText('Add Gmail'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({ systems: [mail, { ...mail, name: 'gmail-2' }] }),
          ),
        );
      });

      it('edits the item and the mount path, and has no folder id', async () => {
        const api = terminalBridge(withMail);
        render(<TerminalSettings api={api} />);
        const item = await screen.findByLabelText('1Password item');
        expect(screen.queryByLabelText('Folder id (optional)')).toBeNull();
        fireEvent.change(item, { target: { value: 'Mail work' } });
        fireEvent.blur(item);
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({
            ...withMail,
            systems: [{ ...mail, item: 'Mail work' }],
          }),
        );
        const mount = screen.getByLabelText('Mount path');
        fireEvent.change(mount, { target: { value: '/mailbox' } });
        fireEvent.blur(mount);
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({
            ...withMail,
            systems: [{ ...mail, item: 'Mail work', mountPath: '/mailbox' }],
          }),
        );
      });

      it('refuses a mount path that a place uses', async () => {
        const api = terminalBridge(withMail);
        render(<TerminalSettings api={api} />);
        const mount = await screen.findByLabelText('Mount path');
        fireEvent.change(mount, { target: { value: '/shared' } });
        fireEvent.blur(mount);
        expect((await screen.findByRole('alert')).textContent).toContain('already used');
        expect(api.set).not.toHaveBeenCalled();
      });

      it('lists it on the character, grants it, and removes it with its grants', async () => {
        const api = terminalBridge(withMail);
        render(<TerminalSettings api={api} />);
        fireEvent.click(await screen.findByLabelText('Echo uses gmail'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({
              characters: [{ ...initial.characters[0], systems: ['gmail'] }],
            }),
          ),
        );
        fireEvent.click(screen.getByText('Remove system gmail'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({
              systems: [],
              characters: [{ ...initial.characters[0], systems: [] }],
            }),
          ),
        );
      });
    });

    describe('Discord', () => {
      const discord = {
        name: 'discord',
        kind: 'discord' as const,
        item: 'Pippina Discord Token',
        field: 'credential',
        mountPath: '/discord',
      };
      const withDiscord: TerminalConfig = { ...initial, systems: [discord] };

      it('adds Discord with a unique name', async () => {
        const api = terminalBridge();
        render(<TerminalSettings api={api} />);
        fireEvent.click(await screen.findByText('Add Discord'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({ ...initial, systems: [discord] }),
        );
        fireEvent.click(screen.getByText('Add Discord'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({ systems: [discord, { ...discord, name: 'discord-2' }] }),
          ),
        );
      });

      it('edits the item, the field and the mount path', async () => {
        const api = terminalBridge(withDiscord);
        render(<TerminalSettings api={api} />);
        const item = await screen.findByLabelText('1Password item');
        fireEvent.change(item, { target: { value: 'Other token' } });
        fireEvent.blur(item);
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({
            ...withDiscord,
            systems: [{ ...discord, item: 'Other token' }],
          }),
        );
        const field = screen.getByLabelText('Field');
        fireEvent.change(field, { target: { value: 'token' } });
        fireEvent.blur(field);
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({
            ...withDiscord,
            systems: [{ ...discord, item: 'Other token', field: 'token' }],
          }),
        );
        const mount = screen.getByLabelText('Mount path');
        fireEvent.change(mount, { target: { value: '/chat' } });
        fireEvent.blur(mount);
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith({
            ...withDiscord,
            systems: [{ ...discord, item: 'Other token', field: 'token', mountPath: '/chat' }],
          }),
        );
      });

      it('refuses a mount path that a place uses', async () => {
        const api = terminalBridge(withDiscord);
        render(<TerminalSettings api={api} />);
        const mount = await screen.findByLabelText('Mount path');
        fireEvent.change(mount, { target: { value: '/shared' } });
        fireEvent.blur(mount);
        expect((await screen.findByRole('alert')).textContent).toContain('already used');
        expect(api.set).not.toHaveBeenCalled();
      });

      it('lists it on the character, grants it, and removes it with its grants', async () => {
        const api = terminalBridge(withDiscord);
        render(<TerminalSettings api={api} />);
        fireEvent.click(await screen.findByLabelText('Echo uses discord'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({
              characters: [{ ...initial.characters[0], systems: ['discord'] }],
            }),
          ),
        );
        fireEvent.click(screen.getByText('Remove system discord'));
        await waitFor(() =>
          expect(api.set).toHaveBeenLastCalledWith(
            expect.objectContaining({
              systems: [],
              characters: [{ ...initial.characters[0], systems: [] }],
            }),
          ),
        );
      });
    });

    it('offers no system checkboxes while there are no systems', async () => {
      render(<TerminalSettings api={terminalBridge()} />);
      await screen.findByLabelText('Echo sees shared');
      expect(screen.queryByText('Systems:')).toBeNull();
    });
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
