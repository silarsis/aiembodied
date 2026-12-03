import { beforeEach, describe, expect, it, vi } from 'vitest';

const { exit, showErrorBox } = vi.hoisted(() => ({ exit: vi.fn(), showErrorBox: vi.fn() }));
vi.mock('electron', () => ({ app: { exit }, dialog: { showErrorBox } }));

const { exitIfElevated } = await import('../src/lifecycle/elevation.js');

const MEDIUM = `
GROUP INFORMATION
Everyone                       Well-known group S-1-1-0      Mandatory group, Enabled by default, Enabled group
Mandatory Label\\Medium Mandatory Level Label            S-1-16-8192
`;
const HIGH = MEDIUM.replace('S-1-16-8192', 'S-1-16-12288');
const SYSTEM = MEDIUM.replace('S-1-16-8192', 'S-1-16-16384');

describe('exitIfElevated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is false at medium integrity level', () => {
    expect(exitIfElevated('win32', () => MEDIUM)).toBe(false);
    expect(exit).not.toHaveBeenCalled();
  });

  it('is true at high integrity level', () => {
    expect(exitIfElevated('win32', () => HIGH)).toBe(true);
    expect(showErrorBox).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('is true at system integrity level', () => {
    expect(exitIfElevated('win32', () => SYSTEM)).toBe(true);
  });

  it('throws when whoami fails instead of assuming a normal user', () => {
    expect(() =>
      exitIfElevated('win32', () => {
        throw new Error('whoami not found');
      }),
    ).toThrow('whoami not found');
  });

  it('does not run whoami off Windows', () => {
    expect(
      exitIfElevated('linux', () => {
        throw new Error('should not run');
      }),
    ).toBe(false);
  });
});
