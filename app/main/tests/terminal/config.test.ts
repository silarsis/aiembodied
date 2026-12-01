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
      characters: [{ avatarId: 'echo', preset: 'helper', places: ['shared', 'docs'] }],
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
      { avatarId: 'echo', preset: 'helper', places: ['shared'] },
    ]);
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
      },
    ]);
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
      characters: [{ avatarId: 'bob', preset: 'look', places: ['shared'] }],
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
