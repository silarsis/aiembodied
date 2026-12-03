/**
 * The `terminal` tool: a virtual bash shell for an avatar (see docs/features/terminal.md).
 * Mirage holds back a delete or a push as an ask; the tool turns each ask into a card-only
 * approval, and runs the line again once Kevin has approved it on the card.
 */
import { randomUUID } from 'node:crypto';
import type { ApprovalBroker, ApprovalOutcome } from '../tools/approvals.js';
import type { RegisteredTool } from '../tools/tool-registry.js';
import type { TerminalConfig, TerminalSystem } from '../shared/terminal/types.js';
import type { PendingApproval } from '../shared/tools/approvals-types.js';
import { isDaemonUnreachable, mirageErrorFields } from './client.js';
import { terminalLog, type TerminalLogger } from './log.js';
import type { TerminalClient } from './terminal-service.js';
import { profileFor, WORKSPACE_ID } from './workspace.js';

const TERMINAL_TOOL_ID = 'terminal:terminal';
const MAX_RESULT_CHARS = 16_000;
const MAX_DESCRIBED_CHARS = 80;
/** An approval card for a `gws` line shows nearly all of it: Kevin reads the recipient, subject and body he approves. */
const MAX_DESCRIBED_GWS_CHARS = 2000;
const MAX_LOGGED_COMMAND_CHARS = 200;
const MAX_LOGGED_OUTPUT_CHARS = 2000;
/** How Mirage words an ask in the output of a held line. */
const ASK_PATTERN = /requires approval: (.*) \(ask ([0-9a-f]+)\)/;

type Logger = Pick<TerminalLogger, 'info' | 'warn'>;
type Outcome = 'ran' | 'error' | 'ask';
type LoggedOutcome = Outcome | 'failed' | 'unavailable' | 'refused';
/**
 * The diagnostics store accepts only its own outcome words and drops any other record whole, so
 * each line carries the store's word as `outcome` and the terminal's own as `commandOutcome`.
 */
const STORE_OUTCOME: Record<LoggedOutcome, 'succeeded' | 'failed' | 'waiting'> = {
  ran: 'succeeded',
  error: 'failed',
  ask: 'waiting',
  failed: 'failed',
  unavailable: 'failed',
  refused: 'failed',
};
const outcomeFields = (outcome: LoggedOutcome) => ({
  outcome: STORE_OUTCOME[outcome],
  commandOutcome: outcome,
});

/** What one run of a line came to, for the model (`text`) and for the log. */
interface RunResult {
  text: string;
  outcome: Outcome;
  /** What Mirage printed, before the tool cut it. */
  output: string;
  askId?: string;
  reason?: string;
}

class TerminalUnavailableError extends Error {}

export interface TerminalToolDeps {
  config: () => TerminalConfig;
  /** The running terminal, or null while it is not available. */
  client: () => TerminalClient | null;
  unavailableReason: () => string;
  /** Changes whenever the workspace is built again; see TerminalService.generation. */
  generation: () => number;
  /** Start the terminal again; resolves to the client, or null when it is still not available. */
  recover: (cause: string) => Promise<TerminalClient | null>;
  approvals: Pick<ApprovalBroker, 'request' | 'waitingMessage' | 'on'>;
  logger: Logger;
}

interface HeldLine {
  askId: string;
  avatarId: string;
  command: string;
  reason: string;
  /** The card already showing for this ask. */
  approval: PendingApproval;
}

function readString(params: unknown, key: string): string | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  const value = (params as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** A command word anywhere in the line, including inside quotes (`sh -c "gh pr list"`). */
const wordPattern = (word: string): RegExp =>
  new RegExp(`(?:^|[\\s;&|(\`'"])${word}(?=$|[\\s;&|)\`'"])`);
const GH_WORD = wordPattern('gh');
const GWS_WORD = wordPattern('gws');
const DISCORD_WORD = wordPattern('discord');

/** The command word that runs on the first system of a kind's credential, for the kinds that have one. */
const CLI_WORDS: Partial<Record<TerminalSystem['kind'], RegExp>> = {
  gmail: GWS_WORD,
  discord: DISCORD_WORD,
};

/** Whether the line names the path `mountPath` itself or something under it. */
function mentionsPath(command: string, mountPath: string): boolean {
  const at = command.indexOf(mountPath);
  return at >= 0 && !/[A-Za-z0-9._-]/.test(command.charAt(at + mountPath.length));
}

/**
 * The systems of the character's grants that a line touches: `gh` runs on the first GitHub
 * system's token, `gws` on the first Gmail system's, `discord` on the first Discord system's, and
 * a path under a repo's, a Drive's, a mailbox's or a Discord's mount path reads that system.
 * Decided from the text, because Mirage hands back no parse of the line.
 */
function systemsTouched(command: string, systems: TerminalSystem[]): string[] {
  const usesGh = GH_WORD.test(command);
  return systems
    .filter((system) =>
      system.kind === 'github'
        ? usesGh || system.repos.some((repo) => mentionsPath(command, repo.mountPath))
        : (CLI_WORDS[system.kind]?.test(command) ?? false) ||
          mentionsPath(command, system.mountPath),
    )
    .map((system) => system.name);
}

function clip(text: string): string {
  return text.length > MAX_RESULT_CHARS
    ? `${text.slice(0, MAX_RESULT_CHARS)}\n[Output cut: ${text.length - MAX_RESULT_CHARS} more characters. Print less, for example with head or grep.]`
    : text;
}

export function createTerminalTool(deps: TerminalToolDeps): RegisteredTool {
  /** Lines waiting for Kevin, by a random key that only the approval card's tool call carries. */
  const held = new Map<string, HeldLine>();
  /**
   * The session each avatar has made in a workspace build. The first line of an avatar in a build
   * starts its session anew; concurrent first lines share the one start.
   */
  const sessions = new Map<string, { generation: number; started: Promise<void> }>();

  const hasTerminal = (avatarId: string): boolean =>
    deps.config().enabled &&
    deps.config().characters.some((character) => character.avatarId === avatarId);

  const grantedSystems = (avatarId: string): TerminalSystem[] => {
    const { characters, systems } = deps.config();
    const granted = new Set(
      characters.find((character) => character.avatarId === avatarId)?.systems,
    );
    return systems.filter((system) => granted.has(system.name));
  };

  const unavailable = (reason: string): TerminalUnavailableError =>
    new TerminalUnavailableError(`The terminal is not available: ${reason}`);

  /**
   * Run `work` with the terminal's client. When the terminal is not ready (an earlier start
   * failed) or the daemon stopped answering, start it again once and retry once.
   */
  async function withClient<T>(work: (client: TerminalClient) => Promise<T>): Promise<T> {
    let client = deps.client();
    if (!client) {
      client = await deps.recover(deps.unavailableReason());
      if (!client) throw unavailable(deps.unavailableReason());
    }
    try {
      return await work(client);
    } catch (error) {
      if (!isDaemonUnreachable(error)) throw error;
      const cause = error instanceof Error ? error.message : String(error);
      // A concurrent call may have restarted it already.
      const fresh = deps.client() !== client ? deps.client() : await deps.recover(cause);
      if (!fresh) throw unavailable(deps.unavailableReason());
      try {
        return await work(fresh);
      } catch (retryError) {
        if (isDaemonUnreachable(retryError))
          throw unavailable(retryError instanceof Error ? retryError.message : String(retryError));
        throw retryError;
      }
    }
  }

  /**
   * Credential shapes the terminal's tools could print: GitHub tokens (Mirage's `gh auth status`
   * masks only the tail of a fine-grained one, leaving its id), 1Password service account tokens,
   * Google OAuth tokens and Discord bot tokens (the bot's id in base64, a timestamp and an HMAC,
   * dot-separated). Hidden before output reaches the model or the log, as a backstop to the
   * pointer-only config.
   */
  const CREDENTIAL_PATTERN =
    /\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]*\**|\bops_[A-Za-z0-9_-]+|\bya29\.[\w.-]+|\b1\/\/[\w-]{20,}|\b[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,40}/g;
  const HIDDEN_CREDENTIAL = '[credential hidden]';

  function hideCredentials(text: string): string {
    return text.replace(CREDENTIAL_PATTERN, HIDDEN_CREDENTIAL);
  }

  /** Run a line; one that Mirage holds back becomes a pending approval. */
  async function run(
    client: TerminalClient,
    avatarId: string,
    command: string,
  ): Promise<RunResult> {
    const generation = deps.generation();
    let session = sessions.get(avatarId);
    if (session?.generation !== generation) {
      session = {
        generation,
        started: client.freshSession(WORKSPACE_ID, avatarId, profileFor(avatarId)),
      };
      sessions.set(avatarId, session);
    }
    try {
      await session.started;
    } catch (error) {
      if (sessions.get(avatarId) === session) sessions.delete(avatarId);
      throw error;
    }
    const raw = await client.shell(WORKSPACE_ID, avatarId, command);
    const reply = { ...raw, text: hideCredentials(raw.text) };
    const ask = ASK_PATTERN.exec(reply.text);
    if (!ask) {
      return {
        text: clip(reply.text.trim() ? reply.text : '(no output)'),
        outcome: reply.isError ? 'error' : 'ran',
        output: reply.text,
      };
    }
    const [, reason, askId] = ask;
    // Mirage gives a line that touches the same paths the same ask, even when the line is worded
    // differently: one card per ask, and approving it runs the line that first asked.
    let approval = [...held.values()].find((line) => line.askId === askId)?.approval;
    if (!approval) {
      const key = randomUUID();
      approval = await deps.approvals.request(
        tool,
        { command, reason, approvalKey: key },
        avatarId,
      );
      held.set(key, { askId, avatarId, command, reason, approval });
    }
    return {
      text: deps.approvals.waitingMessage(approval),
      outcome: 'ask',
      output: reply.text,
      askId,
      reason,
    };
  }

  /** Run a line and log it: one line per run, whatever came of it. */
  async function logged(
    avatarId: string,
    command: string,
    extra: { askId: string; approved: true } | undefined,
    work: () => Promise<RunResult>,
  ): Promise<string> {
    const startedAt = Date.now();
    const touched = systemsTouched(command, grantedSystems(avatarId));
    const fields = {
      avatarId,
      command: cut(command, MAX_LOGGED_COMMAND_CHARS),
      ...(touched.length > 0 ? { systems: touched } : {}),
      ...extra,
    };
    try {
      const result = await work();
      const { outcome } = result;
      terminalLog(
        deps.logger,
        outcome === 'error' ? 'warn' : 'info',
        outcome === 'ran'
          ? 'command ran'
          : outcome === 'ask'
            ? 'command held for approval'
            : 'command returned an error',
        {
          ...fields,
          ...(result.askId === undefined ? {} : { askId: result.askId, reason: result.reason }),
          ...outcomeFields(outcome),
          durationMs: Date.now() - startedAt,
          isError: outcome !== 'ran',
          outputChars: result.output.length,
          output: result.output.slice(0, MAX_LOGGED_OUTPUT_CHARS),
        },
      );
      return result.text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const down = error instanceof TerminalUnavailableError;
      terminalLog(
        deps.logger,
        'warn',
        down ? 'command not run, the terminal is unavailable' : 'command failed',
        {
          ...fields,
          ...outcomeFields(down ? 'unavailable' : 'failed'),
          durationMs: Date.now() - startedAt,
          isError: true,
          outputChars: 0,
          error: message,
          ...mirageErrorFields(error),
        },
      );
      throw error;
    }
  }

  async function runApproved(key: string): Promise<string> {
    const line = held.get(key);
    if (!line) {
      terminalLog(deps.logger, 'warn', 'unknown approval key refused');
      throw new Error('That approval is not known.');
    }
    held.delete(key);
    return logged(line.avatarId, line.command, { askId: line.askId, approved: true }, () =>
      withClient(async (client) => {
        await client.answerAsk(WORKSPACE_ID, line.askId, 'allow');
        return run(client, line.avatarId, line.command);
      }),
    );
  }

  const tool: RegisteredTool = {
    id: TERMINAL_TOOL_ID,
    serverId: 'terminal',
    toolName: 'terminal',
    description:
      'A virtual bash shell with your own files. Your home folder, /shared and some of the repository are under /; run `ls /` to see them. ' +
      'python3 runs scripts. There is no network, except GitHub through `gh`, your repositories under /repos, Google Drive under /drive, the mailbox under /mail (read it with `gws gmail`) and Discord under /discord (read and post with `discord`, see `discord --help`) if you have them. ' +
      'With `gh --repo`, give owner/repo, such as silarsis/aiembodied. ' +
      'Deleting files or Discord messages, pushing, changing GitHub or sending email asks Kevin first, and he approves on the screen.',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string', description: 'The shell line to run.' } },
      required: ['command'],
    },
    enabled: true,
    confirmationLevel: 'notify',
    spokenNotice: 'Let me check.',
    describeCall: (params) => {
      const command = readString(params, 'command') ?? '';
      const max = GWS_WORD.test(command) ? MAX_DESCRIBED_GWS_CHARS : MAX_DESCRIBED_CHARS;
      return `run in terminal: ${command.length > max ? `${command.slice(0, max)}…` : command}`;
    },
    // Every ask is a delete, a push or a change to GitHub or the mail: only the card may approve it.
    cardOnly: () => true,
    offeredTo: hasTerminal,
    execute: async (params, context) => {
      const approvalKey = readString(params, 'approvalKey');
      if (approvalKey !== undefined) return runApproved(approvalKey);
      const command = readString(params, 'command')?.trim();
      if (!command) throw new Error('The terminal needs a command to run.');
      const avatarId = context?.avatarId ?? 'echo';
      if (!hasTerminal(avatarId)) {
        terminalLog(deps.logger, 'warn', 'command refused, the avatar has no terminal', {
          avatarId,
          command: cut(command, MAX_LOGGED_COMMAND_CHARS),
          ...outcomeFields('refused'),
        });
        throw new Error(`${avatarId} has no terminal.`);
      }
      return logged(avatarId, command, undefined, () =>
        withClient((client) => run(client, avatarId, command)),
      );
    },
  };

  deps.approvals.on('outcome', (outcome: ApprovalOutcome) => {
    if (outcome.approval.toolId !== TERMINAL_TOOL_ID || outcome.decision === 'approved') return;
    const key = readString(outcome.approval.params, 'approvalKey');
    const line = key === undefined ? undefined : held.get(key);
    if (key === undefined || !line) return;
    held.delete(key);
    terminalLog(deps.logger, 'info', 'ask not approved', {
      askId: line.askId,
      avatarId: line.avatarId,
      decision: outcome.decision,
    });
    const client = deps.client();
    if (!client) {
      terminalLog(deps.logger, 'warn', 'could not deny a declined ask, the terminal is down', {
        askId: line.askId,
      });
      return;
    }
    client.answerAsk(WORKSPACE_ID, line.askId, 'deny').catch((error: unknown) =>
      terminalLog(deps.logger, 'warn', 'could not deny a declined ask', {
        askId: line.askId,
        error: error instanceof Error ? error.message : String(error),
        ...mirageErrorFields(error),
      }),
    );
  });

  return tool;
}
