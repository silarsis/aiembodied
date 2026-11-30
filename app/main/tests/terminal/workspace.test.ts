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
});
