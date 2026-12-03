import type { TerminalConfig } from '../../src/shared/terminal/types.js';

/** The config behind services/mirage/tests/fixtures/workspace.json: echo has three places, bob one, nobody has /secret. */
export const FIXED_CONFIG: TerminalConfig = {
  enabled: true,
  places: [
    { name: 'home-echo', hostPath: 'C:\\t\\home\\echo', mountPath: '/home/echo', readOnly: false },
    { name: 'shared', hostPath: 'C:\\t\\shared', mountPath: '/shared', readOnly: false },
    { name: 'repo-docs', hostPath: 'C:\\r\\docs', mountPath: '/repo/docs', readOnly: true },
    { name: 'secret', hostPath: 'C:\\t\\secret', mountPath: '/secret', readOnly: false },
  ],
  vault: 'bot',
  systems: [],
  characters: [
    {
      avatarId: 'echo',
      preset: 'helper',
      places: ['home-echo', 'shared', 'repo-docs'],
      systems: [],
    },
    { avatarId: 'bob', preset: 'look', places: ['shared'], systems: [] },
  ],
};

/**
 * The config behind services/mirage/tests/fixtures/workspace-github.json: FIXED_CONFIG with a
 * GitHub system in the vault, granted to echo (helper) and ivy (look) and not to bob.
 */
export const GITHUB_CONFIG: TerminalConfig = {
  ...FIXED_CONFIG,
  systems: [
    {
      name: 'github',
      kind: 'github',
      item: 'GitHub',
      field: 'credential',
      repos: [{ owner: 'octo', repo: 'demo', ref: 'main', mountPath: '/repos/demo' }],
    },
  ],
  characters: [
    {
      avatarId: 'echo',
      preset: 'helper',
      places: ['home-echo', 'shared', 'repo-docs'],
      systems: ['github'],
    },
    { avatarId: 'bob', preset: 'look', places: ['shared'], systems: [] },
    { avatarId: 'ivy', preset: 'look', places: ['shared'], systems: ['github'] },
  ],
};

/**
 * The config behind services/mirage/tests/fixtures/workspace-gdrive.json: FIXED_CONFIG with a GitHub
 * and a Google Drive system. echo has both, ivy (look) only the Drive, bob neither.
 */
export const GDRIVE_CONFIG: TerminalConfig = {
  ...FIXED_CONFIG,
  systems: [
    ...GITHUB_CONFIG.systems,
    { name: 'gdrive', kind: 'gdrive', item: 'Google Drive Pippina', mountPath: '/drive' },
  ],
  characters: [
    {
      avatarId: 'echo',
      preset: 'helper',
      places: ['home-echo', 'shared', 'repo-docs'],
      systems: ['github', 'gdrive'],
    },
    { avatarId: 'bob', preset: 'look', places: ['shared'], systems: [] },
    { avatarId: 'ivy', preset: 'look', places: ['shared'], systems: ['gdrive'] },
  ],
};

/**
 * The config behind services/mirage/tests/fixtures/workspace-gmail.json: FIXED_CONFIG with one
 * Gmail system. echo (helper), tess (trusted) and ivy (look) have it, bob does not.
 */
export const GMAIL_CONFIG: TerminalConfig = {
  ...FIXED_CONFIG,
  systems: [{ name: 'gmail', kind: 'gmail', item: 'Gmail Pippina', mountPath: '/mail' }],
  characters: [
    {
      avatarId: 'echo',
      preset: 'helper',
      places: ['home-echo', 'shared', 'repo-docs'],
      systems: ['gmail'],
    },
    { avatarId: 'bob', preset: 'look', places: ['shared'], systems: [] },
    { avatarId: 'ivy', preset: 'look', places: ['shared'], systems: ['gmail'] },
    { avatarId: 'tess', preset: 'trusted', places: ['shared'], systems: ['gmail'] },
  ],
};

/**
 * The config behind services/mirage/tests/fixtures/workspace-discord.json: FIXED_CONFIG with one
 * Discord system. echo (helper), tess (trusted) and ivy (look) have it, bob does not.
 */
export const DISCORD_CONFIG: TerminalConfig = {
  ...FIXED_CONFIG,
  systems: [
    {
      name: 'discord',
      kind: 'discord',
      item: 'Pippina Discord Token',
      field: 'credential',
      mountPath: '/discord',
    },
  ],
  characters: [
    {
      avatarId: 'echo',
      preset: 'helper',
      places: ['home-echo', 'shared', 'repo-docs'],
      systems: ['discord'],
    },
    { avatarId: 'bob', preset: 'look', places: ['shared'], systems: [] },
    { avatarId: 'ivy', preset: 'look', places: ['shared'], systems: ['discord'] },
    { avatarId: 'tess', preset: 'trusted', places: ['shared'], systems: ['discord'] },
  ],
};
