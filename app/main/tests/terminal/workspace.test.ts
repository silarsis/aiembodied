import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildWorkspace } from '../../src/terminal/workspace.js';
import { FIXED_CONFIG } from './fixed-config.js';

const FIXTURE = new URL(
  '../../../../services/mirage/tests/fixtures/workspace.json',
  import.meta.url,
);

describe('buildWorkspace', () => {
  it('matches the fixture that services/mirage runs against a real daemon', () => {
    const fixture: unknown = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    expect(buildWorkspace(FIXED_CONFIG)).toEqual(fixture);
  });

  it('mounts read-only places read-only and writable ones with exec', () => {
    const { mounts } = buildWorkspace(FIXED_CONFIG) as { mounts: Record<string, { mode: string }> };
    expect(mounts['/repo/docs'].mode).toBe('read');
    expect(mounts['/home/echo'].mode).toBe('exec');
    expect(mounts['/scratch']).toEqual({ vfs: 'ram', mode: 'exec' });
  });

  it('starts a character with no home place in scratch and hides the places it lacks', () => {
    const { profiles } = buildWorkspace(FIXED_CONFIG) as {
      profiles: Record<string, { cwd?: string; paths?: { hide: string[] } }>;
    };
    expect(profiles['avatar-echo'].cwd).toBe('/home/echo');
    expect(profiles['avatar-bob'].cwd).toBe('/scratch');
    expect(profiles['avatar-bob'].paths?.hide).toEqual(['/home/echo', '/repo/docs', '/secret']);
  });

  it('denies everything to a session without a character profile', () => {
    const workspace = buildWorkspace(FIXED_CONFIG) as {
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
      const { profiles } = buildWorkspace(config) as {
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
      const { profiles } = buildWorkspace(config) as {
        profiles: Record<string, { mounts?: unknown }>;
      };
      expect(profiles['avatar-x'].mounts).toEqual({ '/home/echo': { mode: 'read' } });
      const other = buildWorkspace(FIXED_CONFIG) as {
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
});
