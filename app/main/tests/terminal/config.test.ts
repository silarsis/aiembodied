import { describe, expect, it } from 'vitest';
import { ConfigManager } from '../../src/config/config-manager.js';
import type { PreferencesStore } from '../../src/config/preferences-store.js';
import type { AudioDevicePreferences } from '../../src/shared/config/preferences-store-types.js';
import {
  sanitizeTerminalConfig,
  seedTerminalConfig,
  terminalForcedOff,
} from '../../src/terminal/config.js';

const place = { name: 'shared', hostPath: '/data/shared', mountPath: '/shared', readOnly: false };

describe('sanitizeTerminalConfig', () => {
  it('returns undefined when there is no terminal section', () => {
    expect(sanitizeTerminalConfig(undefined)).toBeUndefined();
    expect(sanitizeTerminalConfig([])).toBeUndefined();
  });

  it('keeps well-formed places and characters', () => {
    expect(
      sanitizeTerminalConfig({
        enabled: true,
        places: [place, { ...place, name: 'docs', mountPath: '/docs', readOnly: true }],
        characters: [{ avatarId: 'echo', places: ['shared', 'docs'] }],
      }),
    ).toEqual({
      enabled: true,
      places: [place, { ...place, name: 'docs', mountPath: '/docs', readOnly: true }],
      vault: 'bot',
      systems: [],
      characters: [{ avatarId: 'echo', preset: 'helper', places: ['shared', 'docs'], systems: [] }],
    });
  });

  it('keeps a known preset, and gives a missing or unknown one the Helper preset', () => {
    const result = sanitizeTerminalConfig({
      enabled: true,
      places: [place],
      characters: [
        { avatarId: 'a', preset: 'look', places: [] },
        { avatarId: 'b', preset: 'trusted', places: [] },
        { avatarId: 'c', places: [] },
        { avatarId: 'd', preset: 'root', places: [] },
      ],
    });
    expect(result?.characters.map((entry) => [entry.avatarId, entry.preset])).toEqual([
      ['a', 'look'],
      ['b', 'trusted'],
      ['c', 'helper'],
      ['d', 'helper'],
    ]);
  });

  it('drops places with a bad name, a bad or reserved mount path, or a duplicate', () => {
    const result = sanitizeTerminalConfig({
      enabled: true,
      places: [
        place,
        { ...place, name: 'Upper' },
        { ...place, name: 'has space' },
        { ...place, name: 'dup-name' },
        { ...place, name: 'shared', mountPath: '/other' },
        { ...place, name: 'same-mount' },
        { ...place, name: 'root', mountPath: '/' },
        { ...place, name: 'scratch', mountPath: '/scratch' },
        { ...place, name: 'relative', mountPath: 'home' },
        { ...place, name: 'dots', mountPath: '/a/../b' },
        { ...place, name: 'trailing', mountPath: '/x/' },
        { ...place, name: 'no-host', hostPath: '' },
        'junk',
      ],
      characters: [],
    });
    expect(result?.places.map((entry) => entry.name)).toEqual(['shared']);
  });

  it('drops characters without an id and duplicates, and places a character does not have', () => {
    const result = sanitizeTerminalConfig({
      enabled: false,
      places: [place],
      characters: [
        { avatarId: 'echo', places: ['shared', 'gone', 'shared', 3] },
        { avatarId: 'echo', places: [] },
        { places: [] },
      ],
    });
    expect(result?.enabled).toBe(false);
    expect(result?.characters).toEqual([
      { avatarId: 'echo', preset: 'helper', places: ['shared'], systems: [] },
    ]);
  });

  describe('systems', () => {
    const repo = { owner: 'octo', repo: 'demo', mountPath: '/repos/demo' };
    const github = {
      name: 'github',
      kind: 'github',
      item: 'GitHub',
      field: 'credential',
      repos: [repo],
    };
    const sanitize = (record: Record<string, unknown>) =>
      sanitizeTerminalConfig({ enabled: true, places: [place], characters: [], ...record });

    it("defaults the vault, the systems and each character's grants", () => {
      const result = sanitize({ characters: [{ avatarId: 'echo', places: [] }] });
      expect(result?.vault).toBe('bot');
      expect(result?.systems).toEqual([]);
      expect(result?.characters[0].systems).toEqual([]);
    });

    it("keeps a well-formed system, its repositories and a character's grants", () => {
      const result = sanitize({
        vault: 'agents',
        systems: [{ ...github, repos: [{ ...repo, ref: 'feature/x' }] }],
        characters: [{ avatarId: 'echo', places: [], systems: ['github', 'github', 'gone', 3] }],
      });
      expect(result?.vault).toBe('agents');
      expect(result?.systems).toEqual([{ ...github, repos: [{ ...repo, ref: 'feature/x' }] }]);
      expect(result?.characters[0].systems).toEqual(['github']);
    });

    it('defaults the field to credential, and drops unknown kinds and malformed systems', () => {
      const result = sanitize({
        systems: [
          { ...github, field: undefined },
          { ...github, name: 'gitlab', kind: 'gitlab' },
          { ...github, name: 'Upper' },
          { ...github, name: 'github' },
          { ...github, name: 'no-item', item: '' },
          { ...github, name: 'slash', item: 'a/b' },
          'junk',
        ],
      });
      expect(result?.systems.map((system) => [system.name, system.field])).toEqual([
        ['github', 'credential'],
      ]);
    });

    describe('Google Drive', () => {
      const drive = { name: 'gdrive', kind: 'gdrive', item: 'Google Drive Pippina' };

      it('defaults the mount path and keeps a folder id', () => {
        const result = sanitize({
          systems: [drive, { ...drive, name: 'work', mountPath: '/work-drive', folderId: 'a_B-9' }],
        });
        expect(result?.systems).toEqual([
          { ...drive, mountPath: '/drive' },
          { ...drive, name: 'work', mountPath: '/work-drive', folderId: 'a_B-9' },
        ]);
      });

      it('drops a Drive whose mount path clashes or whose folder id is unsafe', () => {
        const result = sanitize({
          systems: [
            { ...drive, name: 'a', mountPath: '/shared' },
            { ...drive, name: 'b', mountPath: '/scratch' },
            { ...drive, name: 'c', mountPath: 'drive' },
            { ...drive, name: 'd', folderId: 'a b' },
            { ...drive, name: 'e', folderId: "x'; rm" },
            { ...drive, name: 'f', item: 'a/b' },
            { ...drive, name: 'g' },
            { ...drive, name: 'h' },
          ],
        });
        expect(result?.systems.map((system) => system.name)).toEqual(['g']);
      });

      it("clashes with a repository's mount path whichever comes first", () => {
        const result = sanitize({
          systems: [{ ...github, repos: [{ ...repo, mountPath: '/drive' }] }, drive],
        });
        expect(result?.systems.map((system) => system.name)).toEqual(['github']);
      });

      it('has no repos or field, and keeps a mix of both kinds', () => {
        const result = sanitize({ systems: [github, drive] });
        expect(result?.systems.map((system) => system.kind)).toEqual(['github', 'gdrive']);
        expect(result?.systems[1]).not.toHaveProperty('repos');
        expect(result?.systems[1]).not.toHaveProperty('field');
      });
    });

    describe('Gmail', () => {
      const mail = { name: 'gmail', kind: 'gmail', item: 'Gmail Pippina' };

      it('defaults the mount path and has no folder id, repos or field', () => {
        const result = sanitize({
          systems: [mail, { ...mail, name: 'second', mountPath: '/mailbox', folderId: 'abc' }],
        });
        expect(result?.systems).toEqual([
          { ...mail, mountPath: '/mail' },
          { ...mail, name: 'second', mountPath: '/mailbox' },
        ]);
      });

      it('drops a mailbox whose mount path clashes, whichever comes first', () => {
        const result = sanitize({
          systems: [
            { ...mail, name: 'a', mountPath: '/shared' },
            { ...mail, name: 'b', mountPath: '/scratch' },
            { ...mail, name: 'c', mountPath: 'mail' },
            { ...mail, name: 'd', item: 'a/b' },
            { ...github, repos: [{ ...repo, mountPath: '/mail' }] },
            { ...mail, name: 'e' },
            { ...mail, name: 'f', kind: 'gdrive' },
          ],
        });
        expect(result?.systems.map((system) => system.name)).toEqual(['github', 'f']);
      });

      it('keeps a mix of all three kinds', () => {
        const result = sanitize({
          systems: [github, { name: 'gdrive', kind: 'gdrive', item: 'Drive' }, mail],
        });
        expect(result?.systems.map((system) => system.kind)).toEqual(['github', 'gdrive', 'gmail']);
      });
    });

    describe('Discord', () => {
      const discord = { name: 'discord', kind: 'discord', item: 'Pippina Discord Token' };

      it('defaults the field and the mount path, and has no folder id or repos', () => {
        const result = sanitize({
          systems: [
            discord,
            { ...discord, name: 'second', field: 'token', mountPath: '/chat', folderId: 'abc' },
          ],
        });
        expect(result?.systems).toEqual([
          { ...discord, field: 'credential', mountPath: '/discord' },
          { ...discord, name: 'second', field: 'token', mountPath: '/chat' },
        ]);
      });

      it('drops a Discord system whose mount path clashes, whichever comes first', () => {
        const result = sanitize({
          systems: [
            { ...discord, name: 'a', mountPath: '/shared' },
            { ...discord, name: 'b', mountPath: 'discord' },
            { ...discord, name: 'c', item: 'a/b' },
            { ...github, repos: [{ ...repo, mountPath: '/discord' }] },
            { ...discord, name: 'd' },
          ],
        });
        expect(result?.systems.map((system) => system.name)).toEqual(['github']);
      });
    });

    it('falls back to the default vault for a name that cannot be in a pointer', () => {
      expect(sanitize({ vault: 'a/b' })?.vault).toBe('bot');
    });

    it('drops repositories with unsafe names or refs, and mount paths that clash', () => {
      const result = sanitize({
        systems: [
          {
            ...github,
            repos: [
              repo,
              { ...repo, owner: 'bad owner', mountPath: '/repos/a' },
              { ...repo, repo: '..', mountPath: '/repos/b' },
              { ...repo, repo: 'x/y', mountPath: '/repos/c' },
              { ...repo, ref: 'a b', mountPath: '/repos/d' },
              { ...repo, ref: '../x', mountPath: '/repos/e' },
              { ...repo, mountPath: '/shared' },
              { ...repo, mountPath: '/repos/demo' },
              { ...repo, mountPath: 'relative' },
              { ...repo, mountPath: '/scratch' },
              { ...repo, ref: 'v1.2/rc-3_x', mountPath: '/repos/ok' },
            ],
          },
          { ...github, name: 'other', repos: [{ ...repo, mountPath: '/repos/demo' }] },
        ],
      });
      expect(result?.systems.map((system) => system.repos.map((one) => one.mountPath))).toEqual([
        ['/repos/demo', '/repos/ok'],
        [],
      ]);
    });
  });
});

describe('seedTerminalConfig', () => {
  const base = { documentsPath: '/docs', platform: 'win32', exists: () => true };

  it('gives Echo a home, a shared folder and the repository read-only', () => {
    const seed = seedTerminalConfig({ ...base, repoRoot: '/repo' });
    expect(seed.enabled).toBe(true);
    expect(seed.places.map((entry) => [entry.name, entry.mountPath, entry.readOnly])).toEqual([
      ['home-echo', '/home/echo', false],
      ['shared', '/shared', false],
      ['repo-docs', '/repo/docs', true],
      ['repo-main-src', '/repo/app-main-src', true],
    ]);
    expect(seed.characters).toEqual([
      {
        avatarId: 'echo',
        preset: 'helper',
        places: ['home-echo', 'shared', 'repo-docs', 'repo-main-src'],
        systems: [],
      },
    ]);
    expect(seed.vault).toBe('bot');
    expect(seed.systems).toEqual([]);
    expect(sanitizeTerminalConfig(seed)).toEqual(seed);
  });

  it('leaves the repository out when the app does not run from a checkout, and is off off Windows', () => {
    const seed = seedTerminalConfig({
      ...base,
      repoRoot: '/repo',
      platform: 'linux',
      exists: () => false,
    });
    expect(seed.enabled).toBe(false);
    expect(seed.places.map((entry) => entry.name)).toEqual(['home-echo', 'shared']);
  });
});

describe('terminalForcedOff', () => {
  it('is TERMINAL_ENABLED=0', () => {
    expect(terminalForcedOff({ TERMINAL_ENABLED: '0' })).toBe(true);
    expect(terminalForcedOff({ TERMINAL_ENABLED: '1' })).toBe(false);
    expect(terminalForcedOff({})).toBe(false);
  });
});

describe('ConfigManager terminal settings', () => {
  function manager(initial: AudioDevicePreferences, env: NodeJS.ProcessEnv = {}) {
    let saved: AudioDevicePreferences = initial;
    const store: PreferencesStore = {
      load: async () => saved,
      save: async (preferences) => {
        saved = preferences;
      },
    };
    const configManager = new ConfigManager({
      preferencesStore: store,
      env,
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      },
      documentsPath: '/docs',
      platform: 'win32',
      pathExists: () => false,
    });
    return { configManager, saved: () => saved };
  }

  it('seeds the first run and saves it', async () => {
    const { configManager, saved } = manager({});
    await configManager.load();
    expect(configManager.getTerminal().enabled).toBe(true);
    expect(saved().terminal?.places.map((entry) => entry.name)).toEqual(['home-echo', 'shared']);
  });

  it('keeps what was saved, and TERMINAL_ENABLED=0 forces it off without saving that', async () => {
    const { configManager, saved } = manager(
      {
        terminal: {
          enabled: true,
          places: [place],
          characters: [{ avatarId: 'echo', preset: 'helper', places: ['shared'] }],
        },
      },
      { TERMINAL_ENABLED: '0' },
    );
    await configManager.load();
    expect(configManager.getTerminal().enabled).toBe(false);
    expect(configManager.getTerminal().places).toEqual([place]);
    expect(saved().terminal?.enabled).toBe(true);
  });

  it('saves new terminal settings, and TERMINAL_ENABLED=0 still wins when they are read back', async () => {
    const { configManager, saved } = manager({}, { TERMINAL_ENABLED: '0' });
    await configManager.load();
    const next = {
      enabled: true,
      places: [place],
      vault: 'bot',
      systems: [],
      characters: [{ avatarId: 'bob', preset: 'look', places: ['shared'], systems: [] }],
    };
    const returned = await configManager.setTerminal(next);
    expect(saved().terminal).toEqual(next);
    expect(returned).toEqual({ ...next, enabled: false });
    expect(configManager.getTerminal().characters[0].preset).toBe('look');
  });

  it('refuses settings it cannot read', async () => {
    const { configManager } = manager({});
    await configManager.load();
    await expect(configManager.setTerminal('junk')).rejects.toThrow(
      'Those terminal settings could not be saved.',
    );
  });
});
