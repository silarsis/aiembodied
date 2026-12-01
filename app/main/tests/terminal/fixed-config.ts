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
  characters: [
    { avatarId: 'echo', preset: 'helper', places: ['home-echo', 'shared', 'repo-docs'] },
    { avatarId: 'bob', preset: 'look', places: ['shared'] },
  ],
};
