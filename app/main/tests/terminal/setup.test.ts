import { describe, expect, it, vi } from 'vitest';
import { InMemorySecretStore } from '../../src/config/secret-store.js';
import { startTerminal } from '../../src/terminal/setup.js';
import { ApprovalBroker } from '../../src/tools/approvals.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { FIXED_CONFIG } from './fixed-config.js';

vi.mock('electron', () => ({ BrowserWindow: {}, dialog: {} }));

describe('startTerminal', () => {
  it('registers the tool and the page channels while the terminal is off, and starts nothing', () => {
    const registry = new ToolRegistry();
    const channels: string[] = [];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    startTerminal({
      config: { getTerminal: () => ({ ...FIXED_CONFIG, enabled: false }), setTerminal: vi.fn() },
      secretStore: new InMemorySecretStore(),
      userDataPath: '/user',
      documentsPath: '/docs',
      repoRoot: '/repo',
      logger,
      registry,
      approvals: new ApprovalBroker({ registry, logger: { info: vi.fn(), warn: vi.fn() } }),
      handle: (channel) => channels.push(channel),
      avatars: () => [],
      diagnostics: null,
    });
    expect(registry.list().map((tool) => tool.id)).toEqual(['terminal:terminal']);
    expect(registry.list()[0].offeredTo?.('echo')).toBe(false);
    expect(channels.sort()).toEqual([
      'terminal:add-character',
      'terminal:get',
      'terminal:pick-folder',
      'terminal:recent',
      'terminal:restart',
      'terminal:set',
      'terminal:try',
    ]);
    expect(logger.info).toHaveBeenCalledWith('Terminal: off', { component: 'terminal' });
  });
});
