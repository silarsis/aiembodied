import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildWorkspace } from '../../src/terminal/workspace.js';
import {
  DISCORD_CONFIG,
  FIXED_CONFIG,
  GDRIVE_CONFIG,
  GITHUB_CONFIG,
  GMAIL_CONFIG,
} from './fixed-config.js';

const FIXTURE = new URL(
  '../../../../services/mirage/tests/fixtures/workspace.json',
  import.meta.url,
);
const GITHUB_FIXTURE = new URL(
  '../../../../services/mirage/tests/fixtures/workspace-github.json',
  import.meta.url,
);
const GDRIVE_FIXTURE = new URL(
  '../../../../services/mirage/tests/fixtures/workspace-gdrive.json',
  import.meta.url,
);
const DISCORD_FIXTURE = new URL(
  '../../../../services/mirage/tests/fixtures/workspace-discord.json',
  import.meta.url,
);
const GMAIL_FIXTURE = new URL(
  '../../../../services/mirage/tests/fixtures/workspace-gmail.json',
  import.meta.url,
);
const NO_VAULT = { vaultToken: false };
const VAULT = { vaultToken: true };

describe('buildWorkspace', () => {
  it('matches the fixture that services/mirage runs against a real daemon', () => {
    const fixture: unknown = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    expect(buildWorkspace(FIXED_CONFIG, NO_VAULT)).toEqual(fixture);
  });

  it('matches the GitHub fixture that services/mirage runs against a real daemon', () => {
    const fixture: unknown = JSON.parse(readFileSync(GITHUB_FIXTURE, 'utf8'));
    expect(buildWorkspace(GITHUB_CONFIG, VAULT)).toEqual(fixture);
  });

  it('matches the Google Drive fixture that services/mirage runs against a real daemon', () => {
    const fixture: unknown = JSON.parse(readFileSync(GDRIVE_FIXTURE, 'utf8'));
    expect(buildWorkspace(GDRIVE_CONFIG, VAULT)).toEqual(fixture);
  });

  it('matches the Discord fixture that services/mirage runs against a real daemon', () => {
    const fixture: unknown = JSON.parse(readFileSync(DISCORD_FIXTURE, 'utf8'));
    expect(buildWorkspace(DISCORD_CONFIG, VAULT)).toEqual(fixture);
  });

  it('matches the Gmail fixture that services/mirage runs against a real daemon', () => {
    const fixture: unknown = JSON.parse(readFileSync(GMAIL_FIXTURE, 'utf8'));
    expect(buildWorkspace(GMAIL_CONFIG, VAULT)).toEqual(fixture);
  });

  it('mounts read-only places read-only and writable ones with exec', () => {
    const { mounts } = buildWorkspace(FIXED_CONFIG, NO_VAULT) as {
      mounts: Record<string, { mode: string }>;
    };
    expect(mounts['/repo/docs'].mode).toBe('read');
    expect(mounts['/home/echo'].mode).toBe('exec');
    expect(mounts['/scratch']).toEqual({ vfs: 'ram', mode: 'exec' });
  });

  it('starts a character with no home place in scratch and hides the places it lacks', () => {
    const { profiles } = buildWorkspace(FIXED_CONFIG, NO_VAULT) as {
      profiles: Record<string, { cwd?: string; paths?: { hide: string[] } }>;
    };
    expect(profiles['avatar-echo'].cwd).toBe('/home/echo');
    expect(profiles['avatar-bob'].cwd).toBe('/scratch');
    expect(profiles['avatar-bob'].paths?.hide).toEqual(['/home/echo', '/repo/docs', '/secret']);
  });

  it('denies everything to a session without a character profile', () => {
    const workspace = buildWorkspace(FIXED_CONFIG, NO_VAULT) as {
      profile: string;
      profiles: Record<string, { commands: Record<string, string> }>;
    };
    expect(workspace.profile).toBe('nobody');
    expect(workspace.profiles.nobody.commands).toEqual({ '*': 'deny' });
  });

  describe('presets', () => {
    const commandsOf = (preset: 'look' | 'helper' | 'trusted'): Record<string, unknown> => {
      const config = {
        ...FIXED_CONFIG,
        characters: [{ avatarId: 'x', preset, places: ['shared'] }],
      };
      const { profiles } = buildWorkspace(config, NO_VAULT) as {
        profiles: Record<string, { commands: Record<string, unknown> }>;
      };
      return profiles['avatar-x'].commands;
    };

    it('look allows only the read-only commands', () => {
      const commands = commandsOf('look');
      expect(commands['*']).toBe('deny');
      expect(Object.keys(commands).filter((name) => commands[name] === 'allow')).toEqual([
        'ls',
        'cat',
        'head',
        'tail',
        'grep',
        'find',
        'wc',
        'jq',
        'sort',
        'uniq',
        'cut',
        'tree',
        'stat',
        'file',
        'diff',
        'pwd',
        'echo',
        'date',
      ]);
      expect(Object.keys(commands)).toHaveLength(19);
    });

    it('look weakens the writable places it can see to read-only mounts', () => {
      const config = {
        ...FIXED_CONFIG,
        characters: [
          { avatarId: 'x', preset: 'look' as const, places: ['home-echo', 'repo-docs'] },
        ],
      };
      const { profiles } = buildWorkspace(config, NO_VAULT) as {
        profiles: Record<string, { mounts?: unknown }>;
      };
      expect(profiles['avatar-x'].mounts).toEqual({ '/home/echo': { mode: 'read' } });
      const other = buildWorkspace(FIXED_CONFIG, NO_VAULT) as {
        profiles: Record<string, { mounts?: unknown }>;
      };
      expect(other.profiles['avatar-echo'].mounts).toBeUndefined();
    });

    it('helper asks before deleting, pushing and GitHub, and has no network tools', () => {
      const commands = commandsOf('helper');
      expect(commands['*']).toBe('allow');
      for (const name of ['rm', 'rmdir', 'unlink', 'gh']) {
        expect(commands[name]).toMatchObject({ decision: 'ask' });
      }
      expect(commands.git).toEqual({
        operands: { push: { decision: 'ask', reason: "Pushing needs Kevin's OK" } },
      });
      expect(commands.curl).toBe('deny');
      expect(commands.wget).toBe('deny');
    });

    it('trusted asks only before deleting', () => {
      const commands = commandsOf('trusted');
      expect(commands['*']).toBe('allow');
      expect(Object.keys(commands).sort()).toEqual([
        '*',
        'curl',
        'find',
        'rm',
        'rmdir',
        'unlink',
        'wget',
      ]);
      expect(commands.find).toEqual({ '-delete': expect.objectContaining({ decision: 'ask' }) });
      expect(commands.rm).toMatchObject({ decision: 'ask' });
      expect(commands.curl).toBe('deny');
    });
  });

  describe('systems', () => {
    type Profile = {
      paths: { hide: string[] };
      commands: Record<string, unknown>;
      vars: { hide: string[] };
      network?: unknown;
      env?: unknown;
    };
    const build = (config = GITHUB_CONFIG, options = VAULT) =>
      buildWorkspace(config, options) as {
        mounts: Record<string, unknown>;
        secrets?: unknown;
        clis?: Record<string, { cli: string; machine: string; config: Record<string, unknown> }>;
        network: unknown;
        profiles: Record<string, Profile>;
      };
    const POINTER = { from: 'op', ref: 'op://bot/GitHub', key: 'credential' };
    const second = {
      name: 'other',
      kind: 'github' as const,
      item: 'Other',
      field: 'token',
      repos: [{ owner: 'a', repo: 'b', mountPath: '/repos/b' }],
    };

    const ungranted = {
      ...GITHUB_CONFIG,
      characters: GITHUB_CONFIG.characters.map((character) => ({ ...character, systems: [] })),
    };

    it('leaves the workspace as it was without the token', () => {
      expect(build(GITHUB_CONFIG, NO_VAULT)).toEqual(build(ungranted, NO_VAULT));
      const { profiles, mounts, network } = build(GITHUB_CONFIG, NO_VAULT);
      expect(mounts['/repos/demo']).toBeUndefined();
      expect(network).toBe(false);
      expect(profiles['avatar-echo'].network).toBeUndefined();
    });

    it('leaves the workspace as it was when no character has a system', () => {
      expect(build(ungranted)).toEqual(build(ungranted, NO_VAULT));
      expect(build(ungranted).network).toBe(false);
      expect(build(ungranted).mounts['/repos/demo']).toBeUndefined();
    });

    it('holds only pointers: one op source, a read-only github mount and gh', () => {
      const workspace = build();
      expect(workspace.secrets).toEqual({ op: { source: '1password' } });
      expect(workspace.mounts['/repos/demo']).toEqual({
        vfs: 'github',
        mode: 'read',
        config: { owner: 'octo', repo: 'demo', ref: 'main', token: POINTER },
      });
      expect(workspace.clis).toEqual({
        gh: {
          cli: 'gh',
          machine: 'in_process',
          config: { token: POINTER, repo: 'octo/demo' },
        },
      });
    });

    it('allows only the GitHub hosts, in the workspace and for the characters who have GitHub', () => {
      const workspace = build();
      const hosts = { allowed_domains: ['api.github.com', 'github.com'] };
      expect(workspace.network).toEqual(hosts);
      expect(workspace.profiles['avatar-echo'].network).toEqual(hosts);
      expect(workspace.profiles['avatar-bob'].network).toBe(false);
    });

    it('lets a character with GitHub read, and asks before changes and non-GET api calls', () => {
      const { gh } = build().profiles['avatar-echo'].commands as { gh: Record<string, unknown> };
      const ask = { decision: 'ask', reason: "GitHub changes need Kevin's OK" };
      expect(gh['*']).toEqual(ask);
      expect(gh.issue).toMatchObject({ list: 'allow', view: 'allow' });
      expect(gh.issue).not.toHaveProperty('create');
      expect(gh.repo).toMatchObject({ view: 'allow', clone: 'allow', autolink: { list: 'allow' } });
      expect(gh.api).toEqual({
        '*': 'allow',
        '--method': { '*': ask, values: { GET: 'allow' } },
        '--field': ask,
        '-f': ask,
        '--input': ask,
      });
    });

    it('denies writes to a look character with GitHub', () => {
      const config = {
        ...GITHUB_CONFIG,
        characters: [
          { avatarId: 'bob', preset: 'look' as const, places: ['shared'], systems: ['github'] },
        ],
      };
      const { gh } = build(config).profiles['avatar-bob'].commands as {
        gh: Record<string, unknown>;
      };
      expect(gh['*']).toMatchObject({ decision: 'deny' });
      expect(gh.pr).toMatchObject({ list: 'allow' });
    });

    it('denies gh and hides the repositories from a character without the system', () => {
      const bob = build().profiles['avatar-bob'];
      expect(bob.commands.gh).toEqual({
        decision: 'deny',
        reason: 'This character has no GitHub access',
      });
      expect(bob.paths.hide).toContain('/repos/demo');
      expect(build().profiles['avatar-echo'].paths.hide).not.toContain('/repos/demo');
    });

    it('hides the repositories of a system a character lacks, and lets the first system drive gh', () => {
      const config = {
        ...GITHUB_CONFIG,
        systems: [second, ...GITHUB_CONFIG.systems],
        characters: [
          { avatarId: 'echo', preset: 'helper' as const, places: [], systems: ['github'] },
          { avatarId: 'bob', preset: 'trusted' as const, places: [], systems: ['other'] },
        ],
      };
      const workspace = build(config);
      expect(workspace.profiles['avatar-echo'].paths.hide).toContain('/repos/b');
      expect(workspace.profiles['avatar-echo'].paths.hide).not.toContain('/repos/demo');
      expect(workspace.profiles['avatar-bob'].paths.hide).toContain('/repos/demo');
      expect(workspace.profiles['avatar-bob'].paths.hide).not.toContain('/repos/b');
      expect(workspace.clis?.gh.config).toEqual({
        token: { from: 'op', ref: 'op://bot/Other', key: 'token' },
        repo: 'a/b',
      });
    });

    it('does not mount a system nobody may use', () => {
      const config = { ...GITHUB_CONFIG, systems: [...GITHUB_CONFIG.systems, second] };
      expect(build(config).mounts['/repos/b']).toBeUndefined();
    });

    it('hides OP_* and MIRAGE_* from every profile, with or without the token', () => {
      for (const options of [NO_VAULT, VAULT]) {
        const { profiles } = build(GITHUB_CONFIG, options);
        for (const profile of Object.values(profiles).filter((one) => one.vars)) {
          expect(profile.vars.hide).toEqual(['MIRAGE_*', 'OP_*']);
        }
      }
    });

    it('never gives a profile an env, which could carry a credential pointer', () => {
      for (const options of [NO_VAULT, VAULT]) {
        for (const profile of Object.values(build(GITHUB_CONFIG, options).profiles)) {
          expect(profile).not.toHaveProperty('env');
        }
      }
    });
  });

  describe('with a Google Drive system', () => {
    type Profile = {
      paths: { hide: string[] };
      network?: unknown;
      commands: Record<string, unknown>;
      mounts?: Record<string, unknown>;
    };
    const build = (config = GDRIVE_CONFIG, options = VAULT) =>
      buildWorkspace(config, options) as {
        mounts: Record<string, unknown>;
        secrets?: unknown;
        clis?: Record<string, { config: Record<string, unknown> }>;
        network: unknown;
        profiles: Record<string, Profile>;
      };
    const pointer = (key: string) => ({ from: 'op', ref: 'op://bot/Google Drive Pippina', key });
    const github = ['api.github.com', 'github.com'];
    const google = [
      'oauth2.googleapis.com',
      'www.googleapis.com',
      'docs.googleapis.com',
      'sheets.googleapis.com',
      'slides.googleapis.com',
    ];
    const driveOnly = {
      ...GDRIVE_CONFIG,
      systems: GDRIVE_CONFIG.systems.filter((system) => system.kind === 'gdrive'),
      characters: GDRIVE_CONFIG.characters.map((character) => ({
        ...character,
        systems: character.systems.filter((name) => name === 'gdrive'),
      })),
    };

    it('mounts the Drive read-only with a pointer for each credential and no value', () => {
      expect(build().mounts['/drive']).toEqual({
        vfs: 'gdrive',
        mode: 'read',
        config: {
          client_id: pointer('client_id'),
          client_secret: pointer('client_secret'),
          refresh_token: pointer('refresh_token'),
        },
      });
    });

    it('passes the folder id as folder_id', () => {
      const config = {
        ...GDRIVE_CONFIG,
        systems: GDRIVE_CONFIG.systems.map((system) =>
          system.kind === 'gdrive' ? { ...system, folderId: 'abc_DEF-1' } : system,
        ),
      };
      expect(build(config).mounts['/drive']).toMatchObject({
        config: { folder_id: 'abc_DEF-1' },
      });
    });

    it('gives the workspace the union of the hosts and each character its own systems', () => {
      const workspace = build();
      expect(workspace.network).toEqual({ allowed_domains: [...github, ...google] });
      expect(workspace.profiles['avatar-echo'].network).toEqual({
        allowed_domains: [...github, ...google],
      });
      expect(workspace.profiles['avatar-ivy'].network).toEqual({ allowed_domains: google });
      expect(workspace.profiles['avatar-bob'].network).toBe(false);
    });

    it('adds no upload host', () => {
      expect(JSON.stringify(build().network)).not.toContain('upload');
    });

    it('hides the mount from a character without the system, and leaves gh to the GitHub holders', () => {
      const { profiles } = build();
      expect(profiles['avatar-bob'].paths.hide).toContain('/drive');
      expect(profiles['avatar-echo'].paths.hide).not.toContain('/drive');
      expect(profiles['avatar-ivy'].paths.hide).not.toContain('/drive');
      expect(profiles['avatar-ivy'].paths.hide).toContain('/repos/demo');
      expect(profiles['avatar-ivy'].commands.gh).toMatchObject({ decision: 'deny' });
    });

    it('adds no gh, no GitHub host and no writable mount when only a Drive is in play', () => {
      const workspace = build(driveOnly);
      expect(workspace.clis).toBeUndefined();
      expect(workspace.secrets).toEqual({ op: { source: '1password' } });
      expect(workspace.network).toEqual({ allowed_domains: google });
      for (const profile of Object.values(workspace.profiles)) {
        expect(profile.mounts ?? {}).not.toHaveProperty('/drive');
      }
    });

    it('does not mount the Drive without the vault token or a grant', () => {
      expect(build(GDRIVE_CONFIG, NO_VAULT).mounts['/drive']).toBeUndefined();
      const ungranted = {
        ...GDRIVE_CONFIG,
        characters: GDRIVE_CONFIG.characters.map((character) => ({ ...character, systems: [] })),
      };
      expect(build(ungranted).mounts['/drive']).toBeUndefined();
      expect(build(ungranted).network).toBe(false);
    });
  });

  describe('with a Gmail system', () => {
    type Profile = {
      paths: { hide: string[] };
      network?: unknown;
      commands: Record<string, unknown>;
      mounts?: Record<string, unknown>;
    };
    const build = (config = GMAIL_CONFIG, options = VAULT) =>
      buildWorkspace(config, options) as {
        mounts: Record<string, unknown>;
        secrets?: unknown;
        clis?: Record<string, unknown>;
        network: unknown;
        profiles: Record<string, Profile>;
      };
    const pointer = (key: string) => ({ from: 'op', ref: 'op://bot/Gmail Pippina', key });
    const pointers = {
      client_id: pointer('client_id'),
      client_secret: pointer('client_secret'),
      refresh_token: pointer('refresh_token'),
    };
    const mailHosts = ['oauth2.googleapis.com', 'gmail.googleapis.com'];
    const ask = { decision: 'ask', reason: "Email from pippina needs Kevin's OK" };
    const gws = (avatar: string) =>
      build().profiles[`avatar-${avatar}`].commands.gws as Record<string, Record<string, unknown>>;

    it('mounts the mailbox read-only and installs gws, each with a pointer for every credential', () => {
      const workspace = build();
      expect(workspace.mounts['/mail']).toEqual({ vfs: 'gmail', mode: 'read', config: pointers });
      expect(workspace.clis).toEqual({
        gws: { cli: 'gws', machine: 'in_process', config: pointers },
      });
      expect(workspace.secrets).toEqual({ op: { source: '1password' } });
    });

    it('allows only the Gmail hosts, for the workspace and for each character with the mailbox', () => {
      const workspace = build();
      expect(workspace.network).toEqual({ allowed_domains: mailHosts });
      for (const avatar of ['echo', 'ivy', 'tess']) {
        expect(workspace.profiles[`avatar-${avatar}`].network).toEqual({
          allowed_domains: mailHosts,
        });
      }
      expect(workspace.profiles['avatar-bob'].network).toBe(false);
    });

    it('unions the hosts with the other systems in use', () => {
      const config = {
        ...GMAIL_CONFIG,
        systems: [...GDRIVE_CONFIG.systems, ...GMAIL_CONFIG.systems],
        characters: [{ ...GMAIL_CONFIG.characters[0], systems: ['gdrive', 'gmail'] }],
      };
      const workspace = build(config);
      expect(workspace.network).toEqual({
        allowed_domains: [
          'oauth2.googleapis.com',
          'www.googleapis.com',
          'docs.googleapis.com',
          'sheets.googleapis.com',
          'slides.googleapis.com',
          'gmail.googleapis.com',
        ],
      });
      expect(Object.keys(workspace.clis ?? {})).toEqual(['gws']);
    });

    it('lets a character with the mailbox read, and asks before any other Gmail command', () => {
      for (const avatar of ['echo', 'tess']) {
        const { gmail } = gws(avatar);
        expect(gmail['*']).toEqual(ask);
        expect(gmail.read).toBe('allow');
        expect(gmail.triage).toBe('allow');
        expect(gmail.users).toEqual({
          drafts: { get: 'allow', list: 'allow' },
          labels: { list: 'allow' },
          messages: { attachments: { get: 'allow' }, get: 'allow', list: 'allow' },
        });
        for (const leaf of ['send', 'reply', 'reply-all', 'forward']) {
          expect(gmail).not.toHaveProperty(leaf);
        }
      }
    });

    it('denies writes to a look character with the mailbox', () => {
      const { gmail } = gws('ivy');
      expect(gmail['*']).toMatchObject({ decision: 'deny' });
      expect(gmail.read).toBe('allow');
    });

    it('denies every other Google service to everyone with the mailbox', () => {
      for (const avatar of ['echo', 'ivy', 'tess']) {
        expect(gws(avatar)['*']).toMatchObject({ decision: 'deny' });
        for (const service of ['drive', 'docs', 'sheets', 'slides', 'calendar', 'forms']) {
          expect(gws(avatar)).not.toHaveProperty(service);
        }
      }
    });

    it('denies gws and hides the mailbox from a character without it', () => {
      const bob = build().profiles['avatar-bob'];
      expect(bob.commands.gws).toEqual({
        decision: 'deny',
        reason: 'This character has no mail access',
      });
      expect(bob.paths.hide).toContain('/mail');
      for (const avatar of ['echo', 'ivy', 'tess']) {
        expect(build().profiles[`avatar-${avatar}`].paths.hide).not.toContain('/mail');
      }
    });

    it('adds no gh, no GitHub host and no writable mount when only the mailbox is in play', () => {
      const workspace = build();
      expect(workspace.clis).not.toHaveProperty('gh');
      expect(JSON.stringify(workspace.network)).not.toContain('github');
      for (const profile of Object.values(workspace.profiles)) {
        expect(profile.mounts ?? {}).not.toHaveProperty('/mail');
      }
    });

    it('installs no gws and has no gws rule without a mailbox in play', () => {
      for (const workspace of [
        build(GMAIL_CONFIG, NO_VAULT),
        build({ ...GMAIL_CONFIG, systems: [] }),
        build({
          ...GMAIL_CONFIG,
          characters: GMAIL_CONFIG.characters.map((character) => ({ ...character, systems: [] })),
        }),
      ]) {
        expect(workspace.mounts['/mail']).toBeUndefined();
        expect(workspace.clis).toBeUndefined();
        expect(workspace.network).toBe(false);
        for (const profile of Object.values(workspace.profiles)) {
          expect(profile.commands).not.toHaveProperty('gws');
        }
      }
    });
  });

  describe('with a Discord system', () => {
    type Profile = {
      paths: { hide: string[] };
      network?: unknown;
      commands: Record<string, unknown>;
    };
    const build = (config = DISCORD_CONFIG, options = VAULT) =>
      buildWorkspace(config, options) as {
        mounts: Record<string, unknown>;
        secrets?: unknown;
        clis?: Record<string, unknown>;
        network: unknown;
        profiles: Record<string, Profile>;
      };
    const token = { from: 'op', ref: 'op://bot/Pippina Discord Token', key: 'credential' };
    const discordHosts = ['discord.com', 'cdn.discordapp.com', 'media.discordapp.net'];
    const discord = (avatar: string) =>
      build().profiles[`avatar-${avatar}`].commands.discord as Record<string, unknown>;

    it('mounts the servers read-only and installs discord, each with a pointer to the bot token', () => {
      const workspace = build();
      expect(workspace.mounts['/discord']).toEqual({
        vfs: 'discord',
        mode: 'read',
        config: { token },
      });
      expect(workspace.clis).toEqual({
        discord: { cli: 'discord', machine: 'in_process', config: { token } },
      });
      expect(workspace.secrets).toEqual({ op: { source: '1password' } });
    });

    it('allows only the Discord hosts, for the workspace and for each character with the bot', () => {
      const workspace = build();
      expect(workspace.network).toEqual({ allowed_domains: discordHosts });
      for (const avatar of ['echo', 'ivy', 'tess']) {
        expect(workspace.profiles[`avatar-${avatar}`].network).toEqual({
          allowed_domains: discordHosts,
        });
      }
      expect(workspace.profiles['avatar-bob'].network).toBe(false);
    });

    it('lets helper and trusted characters post, and asks before deleting a message', () => {
      for (const avatar of ['echo', 'tess']) {
        expect(discord(avatar)).toEqual({
          '*': 'allow',
          delete: { decision: 'ask', reason: "Deleting a Discord message needs Kevin's OK" },
        });
      }
    });

    it('lets a look character only read', () => {
      const rules = discord('ivy');
      expect(rules['*']).toMatchObject({ decision: 'deny' });
      for (const leaf of ['read', 'reactions', 'list-pins', 'search', 'members', 'server-info']) {
        expect(rules[leaf]).toBe('allow');
      }
      for (const leaf of ['send', 'edit', 'delete', 'react', 'poll', 'thread-create']) {
        expect(rules).not.toHaveProperty(leaf);
      }
    });

    it('denies discord and hides the servers from a character without the bot', () => {
      const bob = build().profiles['avatar-bob'];
      expect(bob.commands.discord).toEqual({
        decision: 'deny',
        reason: 'This character has no Discord access',
      });
      expect(bob.paths.hide).toContain('/discord');
    });

    it('installs every CLI beside the others when all four kinds are in play', () => {
      const config = {
        ...DISCORD_CONFIG,
        systems: [...GITHUB_CONFIG.systems, ...GMAIL_CONFIG.systems, ...DISCORD_CONFIG.systems],
        characters: [{ ...DISCORD_CONFIG.characters[0], systems: ['github', 'gmail', 'discord'] }],
      };
      const workspace = build(config);
      expect(Object.keys(workspace.clis ?? {})).toEqual(['gh', 'gws', 'discord']);
      const commands = workspace.profiles['avatar-echo'].commands;
      expect(Object.keys(commands)).toEqual(expect.arrayContaining(['gh', 'gws', 'discord']));
    });

    it('installs no discord and has no discord rule without a bot in play', () => {
      for (const workspace of [
        build(DISCORD_CONFIG, NO_VAULT),
        build({ ...DISCORD_CONFIG, systems: [] }),
        build({
          ...DISCORD_CONFIG,
          characters: DISCORD_CONFIG.characters.map((character) => ({
            ...character,
            systems: [],
          })),
        }),
      ]) {
        expect(workspace.mounts['/discord']).toBeUndefined();
        expect(workspace.clis).toBeUndefined();
        for (const profile of Object.values(workspace.profiles)) {
          expect(profile.commands).not.toHaveProperty('discord');
        }
      }
    });
  });
});
