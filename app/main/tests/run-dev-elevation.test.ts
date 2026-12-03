import { describe, expect, it } from 'vitest';

const { isElevated } = await import('../../../scripts/run-dev.mjs');

const medium = 'Mandatory Label\\Medium Mandatory Level Label  S-1-16-8192';

describe('run-dev isElevated', () => {
  it('is false at medium integrity level', () => {
    expect(isElevated('win32', () => medium)).toBe(false);
  });

  it('is true at high integrity level', () => {
    expect(isElevated('win32', () => medium.replace('S-1-16-8192', 'S-1-16-12288'))).toBe(true);
  });

  it('throws when whoami fails', () => {
    expect(() =>
      isElevated('win32', () => {
        throw new Error('whoami failed');
      }),
    ).toThrow('whoami failed');
  });

  it('skips the check off Windows', () => {
    expect(isElevated('linux', () => 'S-1-16-12288')).toBe(false);
  });
});
