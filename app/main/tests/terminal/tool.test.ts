import { describe, expect, it, vi } from 'vitest';
import { ApprovalBroker } from '../../src/tools/approvals.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import type { TerminalConfig } from '../../src/shared/terminal/types.js';
import type { TerminalClient } from '../../src/terminal/terminal-service.js';
import { createTerminalTool } from '../../src/terminal/tool.js';
import { normalizeRecord } from '../../src/diagnostics/diagnostic-record.js';
import {
  DISCORD_CONFIG,
  FIXED_CONFIG,
  GDRIVE_CONFIG,
  GITHUB_CONFIG,
  GMAIL_CONFIG,
} from './fixed-config.js';

const TERMINAL_TOOL_ID = 'terminal:terminal';
const ASK =
  'rm: Permission denied\nrequires approval: Deleting files needs Kevin (ask a42199da2e54)\n';

function setup(
  replies: Array<{ text: string; isError: boolean }>,
  options: { down?: boolean; config?: TerminalConfig } = {},
) {
  const generation = { current: 1 };
  const shell = vi.fn(async () => replies.shift() ?? { text: '', isError: false });
  const client = {
    freshSession: vi.fn(async () => undefined),
    shell,
    answerAsk: vi.fn(async () => undefined),
  } satisfies TerminalClient;
  const registry = new ToolRegistry();
  const broker = new ApprovalBroker({ registry, logger: { info: vi.fn(), warn: vi.fn() } });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const tool = createTerminalTool({
    config: () => options.config ?? FIXED_CONFIG,
    client: () => (options.down ? null : client),
    unavailableReason: () => 'Docker is not running.',
    generation: () => generation.current,
    recover: async () => null,
    approvals: broker,
    logger,
  });
  registry.register(tool);
  return { client, registry, broker, tool, logger, generation };
}

describe('the terminal tool', () => {
  it('runs a line as the calling avatar and returns the output', async () => {
    const { registry, client } = setup([{ text: 'hello\n', isError: false }]);
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: 'echo hello' },
      { avatarId: 'bob' },
    );
    expect(result).toMatchObject({ success: true, data: 'hello\n' });
    expect(client.freshSession).toHaveBeenCalledWith('aiembodied', 'bob', 'avatar-bob');
    expect(client.shell).toHaveBeenCalledWith('aiembodied', 'bob', 'echo hello');
  });

  describe('sessions', () => {
    const run = (registry: ReturnType<typeof setup>['registry'], avatarId: string) =>
      registry.execute(TERMINAL_TOOL_ID, { command: 'pwd' }, { avatarId });

    it('starts a session anew once per workspace build, not for every line', async () => {
      const { registry, client, generation } = setup([]);
      await run(registry, 'echo');
      await run(registry, 'echo');
      await run(registry, 'bob');
      expect(client.freshSession).toHaveBeenCalledTimes(2);
      generation.current = 2;
      await run(registry, 'echo');
      await run(registry, 'echo');
      expect(client.freshSession).toHaveBeenCalledTimes(3);
      expect(client.freshSession).toHaveBeenLastCalledWith('aiembodied', 'echo', 'avatar-echo');
    });

    it('lets lines that arrive together share the one start', async () => {
      const { registry, client } = setup([]);
      let release = () => {};
      client.freshSession.mockImplementationOnce(
        () => new Promise<undefined>((resolve) => (release = () => resolve(undefined))),
      );
      const lines = [run(registry, 'echo'), run(registry, 'echo')];
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(client.shell).not.toHaveBeenCalled();
      release();
      await Promise.all(lines);
      expect(client.freshSession).toHaveBeenCalledTimes(1);
      expect(client.shell).toHaveBeenCalledTimes(2);
    });

    it('tries again on the next line when starting the session failed', async () => {
      const { registry, client } = setup([]);
      client.freshSession.mockRejectedValueOnce(new Error('Mirage said 500'));
      expect(await run(registry, 'echo')).toMatchObject({ success: false });
      expect(await run(registry, 'echo')).toMatchObject({ success: true });
      expect(client.freshSession).toHaveBeenCalledTimes(2);
    });
  });

  it('is Echo when no avatar is named', async () => {
    const { registry, client } = setup([{ text: '/home/echo\n', isError: false }]);
    await registry.execute(TERMINAL_TOOL_ID, { command: 'pwd' });
    expect(client.shell).toHaveBeenCalledWith('aiembodied', 'echo', 'pwd');
  });

  it('is offered only to configured characters', () => {
    const { tool } = setup([]);
    expect(tool.offeredTo?.('echo')).toBe(true);
    expect(tool.offeredTo?.('bob')).toBe(true);
    expect(tool.offeredTo?.('sage')).toBe(false);
  });

  it('refuses an avatar without a terminal', async () => {
    const { registry, client } = setup([]);
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: 'ls' },
      { avatarId: 'sage' },
    );
    expect(result).toMatchObject({ success: false, error: 'sage has no terminal.' });
    expect(client.shell).not.toHaveBeenCalled();
  });

  it('says so when the terminal is not available', async () => {
    const { registry } = setup([], { down: true });
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: 'ls' },
      { avatarId: 'echo' },
    );
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('The terminal is not available: Docker is not running.');
  });

  it('hides credentials in output before the model or the log sees them', async () => {
    const status =
      'github.com\n  ✓ Logged in to github.com account pippina-bot (Mirage configuration)\n' +
      '  - Token: github_pat_11ABCDEFG0123456789abc_**********\n' +
      'ghp_abcdefABCDEF0123456789abcdefABCDEF0123 ops_eyJhbGciOi-x_y ya29.a0Abc-def_1 1//0gAbcdefghijklmnopqrstuvwxyz\n' +
      // Built from parts so secret scanning doesn't take the made-up token for a real one.
      `bot ${['MTA0MjU4NzY5MDEyMzQ1Njc4OQ', 'GabcDe', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.')} end\n`;
    const { registry, logger } = setup([{ text: status, isError: false }]);
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: 'gh auth status' },
      { avatarId: 'echo' },
    );
    const logged = JSON.stringify(logger.info.mock.calls);
    for (const secret of [
      'github_pat_11ABC',
      'ghp_abc',
      'ops_eyJ',
      'ya29.a0',
      '1//0gAbc',
      'MTA0MjU4',
      'GabcDe',
    ]) {
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    expect(result).toMatchObject({ success: true });
    expect(JSON.stringify(result)).toContain('account pippina-bot');
    expect(JSON.stringify(result)).toContain('[credential hidden]');
  });

  it('cuts long output', async () => {
    const { registry } = setup([{ text: 'x'.repeat(20_000), isError: false }]);
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: 'cat big' },
      { avatarId: 'echo' },
    );
    expect(String(result.data).length).toBeLessThan(16_300);
    expect(String(result.data)).toContain('Output cut: 4000 more characters');
  });

  it('turns an ask into a card-only approval, and runs the line again once approved', async () => {
    const { registry, broker, client } = setup([
      { text: ASK, isError: true },
      { text: '', isError: false },
    ]);
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: 'rm /shared/a.txt' },
      { avatarId: 'echo' },
    );
    expect(String(result.data)).toContain('Waiting for Kevin to approve on the screen');
    const [approval] = broker.list();
    expect(approval).toMatchObject({
      cardOnly: true,
      requestedBy: 'avatar:echo',
      toolId: TERMINAL_TOOL_ID,
    });
    expect(approval.summary).toBe('run in terminal: rm /shared/a.txt');
    expect(approval.params).toMatchObject({ command: 'rm /shared/a.txt' });

    expect(await broker.approve(approval.id, 'voice')).toBeNull();
    const outcome = await broker.approve(approval.id, 'card');
    expect(outcome).toMatchObject({ decision: 'approved', ok: true, result: '(no output)' });
    expect(client.answerAsk).toHaveBeenCalledWith('aiembodied', 'a42199da2e54', 'allow');
    expect(client.shell).toHaveBeenLastCalledWith('aiembodied', 'echo', 'rm /shared/a.txt');
  });

  it('holds an email on the card with the whole line, and runs that line once approved', async () => {
    const send =
      "gws gmail send --to kevin@example.com --subject 'Dinner on Friday' --body 'Hi Kevin, shall we eat at seven? I will book the table at the usual place if you say yes.'";
    const held =
      "gws: Email from pippina needs Kevin (ask b5c1e0aa7d21)\nrequires approval: Email from pippina needs Kevin's OK (ask b5c1e0aa7d21)\n";
    const { registry, broker, client } = setup(
      [
        { text: held, isError: true },
        { text: '{"id":"sent-1"}', isError: false },
      ],
      { config: GMAIL_CONFIG },
    );
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: send },
      { avatarId: 'echo' },
    );
    expect(String(result.data)).toContain('Waiting for Kevin to approve on the screen');
    const [approval] = broker.list();
    expect(approval).toMatchObject({ cardOnly: true, requestedBy: 'avatar:echo' });
    expect(approval.summary).toBe(`run in terminal: ${send}`);
    expect(await broker.approve(approval.id, 'voice')).toBeNull();
    expect(await broker.approve(approval.id, 'card')).toMatchObject({
      decision: 'approved',
      ok: true,
    });
    expect(client.answerAsk).toHaveBeenCalledWith('aiembodied', 'b5c1e0aa7d21', 'allow');
    expect(client.shell).toHaveBeenLastCalledWith('aiembodied', 'echo', send);
  });

  it('holds a Discord edit on the card with the whole line, and runs that line once approved', async () => {
    const edit =
      "discord edit --channel 123456789012345678 --message 234567890123456789 --text 'Dinner is at seven on Friday, not six. Sorry for the mix-up, everyone, see you there.'";
    const held =
      "discord: Editing or deleting a Discord message needs Kevin's OK (ask c7d2e1f0a9b8)\nrequires approval: Editing or deleting a Discord message needs Kevin's OK (ask c7d2e1f0a9b8)\n";
    const { registry, broker, client } = setup(
      [
        { text: held, isError: true },
        { text: '{"id":"234567890123456789"}', isError: false },
      ],
      { config: DISCORD_CONFIG },
    );
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: edit },
      { avatarId: 'echo' },
    );
    expect(String(result.data)).toContain('Waiting for Kevin to approve on the screen');
    const [approval] = broker.list();
    expect(approval).toMatchObject({ cardOnly: true, requestedBy: 'avatar:echo' });
    expect(approval.summary).toBe(`run in terminal: ${edit}`);
    expect(await broker.approve(approval.id, 'voice')).toBeNull();
    expect(await broker.approve(approval.id, 'card')).toMatchObject({
      decision: 'approved',
      ok: true,
    });
    expect(client.answerAsk).toHaveBeenCalledWith('aiembodied', 'c7d2e1f0a9b8', 'allow');
    expect(client.shell).toHaveBeenLastCalledWith('aiembodied', 'echo', edit);
  });

  it('holds a Discord delete on the card and answers the ask deny when declined', async () => {
    const delet = 'discord delete --channel 123456789012345678 --message 234567890123456789';
    const held =
      'discord: needs Kevin (ask d1e2f3a4b5c6)\nrequires approval: x (ask d1e2f3a4b5c6)\n';
    const { registry, broker, client } = setup([{ text: held, isError: true }], {
      config: DISCORD_CONFIG,
    });
    await registry.execute(TERMINAL_TOOL_ID, { command: delet }, { avatarId: 'echo' });
    const [approval] = broker.list();
    expect(approval.summary).toBe(`run in terminal: ${delet}`);
    broker.decline(approval.id);
    expect(client.answerAsk).toHaveBeenCalledWith('aiembodied', 'd1e2f3a4b5c6', 'deny');
  });

  it('asks once for the same held line', async () => {
    const { registry, broker } = setup([
      { text: ASK, isError: true },
      { text: ASK, isError: true },
    ]);
    await registry.execute(TERMINAL_TOOL_ID, { command: 'rm /shared/a.txt' }, { avatarId: 'echo' });
    await registry.execute(TERMINAL_TOOL_ID, { command: 'rm /shared/a.txt' }, { avatarId: 'echo' });
    expect(broker.list()).toHaveLength(1);
  });

  it('asks once when a differently worded line gets the same ask, and runs the first line', async () => {
    const { registry, broker, client } = setup([
      { text: ASK, isError: true },
      { text: ASK, isError: true },
      { text: '', isError: false },
    ]);
    await registry.execute(TERMINAL_TOOL_ID, { command: 'rm /shared/a.txt' }, { avatarId: 'echo' });
    const second = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: 'rm /shared/a.txt && echo deleted' },
      { avatarId: 'echo' },
    );
    expect(String(second.data)).toContain('Waiting for Kevin to approve on the screen');
    const pending = broker.list();
    expect(pending).toHaveLength(1);
    await broker.approve(pending[0].id, 'card');
    expect(client.shell).toHaveBeenLastCalledWith('aiembodied', 'echo', 'rm /shared/a.txt');
  });

  it('denies the ask when Kevin declines, and the line can no longer be approved', async () => {
    const { registry, broker, client } = setup([{ text: ASK, isError: true }]);
    await registry.execute(TERMINAL_TOOL_ID, { command: 'rm /shared/a.txt' }, { avatarId: 'echo' });
    const [approval] = broker.list();
    const params = approval.params;
    broker.decline(approval.id);
    expect(client.answerAsk).toHaveBeenCalledWith('aiembodied', 'a42199da2e54', 'deny');
    const replay = await registry.execute(TERMINAL_TOOL_ID, params);
    expect(replay).toMatchObject({ success: false, error: 'That approval is not known.' });
  });

  it('denies the ask when nobody answers in time', async () => {
    vi.useFakeTimers();
    try {
      const { registry, broker, client } = setup([{ text: ASK, isError: true }]);
      await registry.execute(
        TERMINAL_TOOL_ID,
        { command: 'rm /shared/a.txt' },
        { avatarId: 'echo' },
      );
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      broker.list();
      expect(client.answerAsk).toHaveBeenCalledWith('aiembodied', 'a42199da2e54', 'deny');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a forged approval key, so a model cannot approve its own delete', async () => {
    const { registry, client } = setup([]);
    const result = await registry.execute(
      TERMINAL_TOOL_ID,
      { command: 'rm /shared/a.txt', approvalKey: 'made-up' },
      { avatarId: 'echo' },
    );
    expect(result).toMatchObject({ success: false, error: 'That approval is not known.' });
    expect(client.answerAsk).not.toHaveBeenCalled();
    expect(client.shell).not.toHaveBeenCalled();
  });

  describe('logging the systems a line touched', () => {
    const lineFor = async (avatarId: string, command: string) => {
      const { registry, logger } = setup([{ text: 'ok\n', isError: false }], {
        config: GITHUB_CONFIG,
      });
      await registry.execute(TERMINAL_TOOL_ID, { command }, { avatarId });
      return logger.info.mock.calls[0][1] as Record<string, unknown>;
    };

    it('names the granted system when gh is a command word or a path is under a repo mount', async () => {
      for (const command of [
        'gh pr list',
        'cd /tmp && gh issue view 3',
        'echo x | gh api /user',
        'sh -c "gh pr list"',
        'cat /repos/demo/README.md',
        'ls /repos/demo',
      ]) {
        expect((await lineFor('echo', command)).systems, command).toEqual(['github']);
      }
    });

    it('names a Drive system for a path under its mount path, and not for gh', async () => {
      const lineOf = async (avatarId: string, command: string) => {
        const { registry, logger } = setup([{ text: 'ok\n', isError: false }], {
          config: GDRIVE_CONFIG,
        });
        await registry.execute(TERMINAL_TOOL_ID, { command }, { avatarId });
        return logger.info.mock.calls[0][1] as Record<string, unknown>;
      };
      expect((await lineOf('echo', 'ls /drive')).systems).toEqual(['gdrive']);
      expect((await lineOf('echo', 'cat /drive/Notes/a.txt')).systems).toEqual(['gdrive']);
      expect((await lineOf('echo', 'cat /drive/a /repos/demo/x')).systems).toEqual([
        'github',
        'gdrive',
      ]);
      expect((await lineOf('echo', 'gh pr list')).systems).toEqual(['github']);
      expect(await lineOf('echo', 'ls /driver')).not.toHaveProperty('systems');
      expect(await lineOf('bob', 'ls /drive')).not.toHaveProperty('systems');
    });

    it('names a Gmail system for gws as a word or a path under its mount path', async () => {
      const lineOf = async (avatarId: string, command: string) => {
        const { registry, logger } = setup([{ text: 'ok\n', isError: false }], {
          config: GMAIL_CONFIG,
        });
        await registry.execute(TERMINAL_TOOL_ID, { command }, { avatarId });
        return logger.info.mock.calls[0][1] as Record<string, unknown>;
      };
      for (const command of [
        'gws gmail triage',
        'echo x | gws gmail send --to a@b.c --subject s --body b',
        'sh -c "gws gmail read --id 1"',
        'ls /mail/INBOX',
        'cat /mail',
      ]) {
        expect((await lineOf('echo', command)).systems, command).toEqual(['gmail']);
      }
      expect(await lineOf('echo', 'ls /mailbox')).not.toHaveProperty('systems');
      expect(await lineOf('echo', 'echo gwsx')).not.toHaveProperty('systems');
      expect(await lineOf('bob', 'gws gmail triage')).not.toHaveProperty('systems');
    });

    it('names a Discord system for discord as a word or a path under its mount path', async () => {
      const lineOf = async (avatarId: string, command: string) => {
        const { registry, logger } = setup([{ text: 'ok\n', isError: false }], {
          config: DISCORD_CONFIG,
        });
        await registry.execute(TERMINAL_TOOL_ID, { command }, { avatarId });
        return logger.info.mock.calls[0][1] as Record<string, unknown>;
      };
      for (const command of [
        'discord read --channel 1',
        'echo x | discord send --channel 1 --text hi',
        'sh -c "discord members --guild 2"',
        'ls /discord',
        'cat /discord/guild__1/channels',
      ]) {
        expect((await lineOf('echo', command)).systems, command).toEqual(['discord']);
      }
      expect(await lineOf('echo', 'ls /discordant')).not.toHaveProperty('systems');
      expect(await lineOf('echo', 'echo discordant')).not.toHaveProperty('systems');
      expect(await lineOf('bob', 'discord read --channel 1')).not.toHaveProperty('systems');
    });

    it('leaves the field out when the line touched no system', async () => {
      for (const command of ['ls /home/echo', 'echo ghost', 'cat /repos/demo2/x', 'cat /home/gh']) {
        expect(await lineFor('echo', command), command).not.toHaveProperty('systems');
      }
    });

    it('does not name a system the character is not granted', async () => {
      expect(await lineFor('bob', 'gh pr list')).not.toHaveProperty('systems');
    });

    it('keeps the field through the diagnostics store', async () => {
      const data = await lineFor('echo', 'gh pr list');
      const stored = normalizeRecord(
        { level: 'info', message: 'Terminal: command ran', ...data },
        { sourceId: 'app' },
        1,
      );
      expect(stored?.data.attributes).toMatchObject({ systems: ['github'] });
    });
  });
});
