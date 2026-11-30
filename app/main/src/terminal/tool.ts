/**
 * The `terminal` tool: a virtual bash shell for an avatar (see docs/features/terminal.md).
 * Mirage holds back a delete or a push as an ask; the tool turns each ask into a card-only
 * approval, and runs the line again once Kevin has approved it on the card.
 */
import { randomUUID } from 'node:crypto';
import type { ApprovalBroker, ApprovalOutcome } from '../tools/approvals.js';
import type { RegisteredTool } from '../tools/tool-registry.js';
import type { TerminalConfig } from '../shared/terminal/types.js';
import type { TerminalClient } from './terminal-service.js';
import { profileFor, WORKSPACE_ID } from './workspace.js';

const TERMINAL_TOOL_ID = 'terminal:terminal';
const MAX_RESULT_CHARS = 16_000;
const MAX_DESCRIBED_CHARS = 80;
/** How Mirage words an ask in the output of a held line. */
const ASK_PATTERN = /requires approval: (.*) \(ask ([0-9a-f]+)\)/;

type Logger = { warn: (message: string, data?: Record<string, unknown>) => void };

export interface TerminalToolDeps {
  config: () => TerminalConfig;
  /** The running terminal, or null while it is not available. */
  client: () => TerminalClient | null;
  unavailableReason: () => string;
  approvals: Pick<ApprovalBroker, 'request' | 'waitingMessage' | 'on'>;
  logger: Logger;
}

interface HeldLine {
  askId: string;
  avatarId: string;
  command: string;
  reason: string;
}

function readString(params: unknown, key: string): string | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  const value = (params as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

function clip(text: string): string {
  return text.length > MAX_RESULT_CHARS
    ? `${text.slice(0, MAX_RESULT_CHARS)}\n[Output cut: ${text.length - MAX_RESULT_CHARS} more characters. Print less, for example with head or grep.]`
    : text;
}

export function createTerminalTool(deps: TerminalToolDeps): RegisteredTool {
  /** Lines waiting for Kevin, by a random key that only the approval card's tool call carries. */
  const held = new Map<string, HeldLine>();

  const hasTerminal = (avatarId: string): boolean =>
    deps.config().enabled &&
    deps.config().characters.some((character) => character.avatarId === avatarId);

  const clientFor = (): TerminalClient => {
    const client = deps.client();
    if (!client) throw new Error(`The terminal is not available: ${deps.unavailableReason()}`);
    return client;
  };

  /** Run a line; one that Mirage holds back becomes a pending approval. */
  async function run(client: TerminalClient, avatarId: string, command: string): Promise<string> {
    await client.ensureSession(WORKSPACE_ID, avatarId, profileFor(avatarId));
    const reply = await client.shell(WORKSPACE_ID, avatarId, command);
    const ask = ASK_PATTERN.exec(reply.text);
    if (!ask) return clip(reply.text.trim() ? reply.text : '(no output)');
    const [, reason, askId] = ask;
    // Running the same held line again is the same ask: one card.
    let key = [...held].find(([, line]) => line.askId === askId)?.[0];
    if (!key) {
      key = randomUUID();
      held.set(key, { askId, avatarId, command, reason });
    }
    const approval = await deps.approvals.request(
      tool,
      { command, reason, approvalKey: key },
      avatarId,
    );
    return deps.approvals.waitingMessage(approval);
  }

  async function runApproved(key: string): Promise<string> {
    const line = held.get(key);
    if (!line) throw new Error('That approval is not known.');
    held.delete(key);
    const client = clientFor();
    await client.answerAsk(WORKSPACE_ID, line.askId, 'allow');
    return run(client, line.avatarId, line.command);
  }

  const tool: RegisteredTool = {
    id: TERMINAL_TOOL_ID,
    serverId: 'terminal',
    toolName: 'terminal',
    description:
      'A virtual bash shell with your own files. Your home folder, /shared and some of the repository are under /; run `ls /` to see them. ' +
      'python3 runs scripts. There is no network. Deleting files or pushing asks Kevin first, and he approves on the screen.',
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
      return `run in terminal: ${command.length > MAX_DESCRIBED_CHARS ? `${command.slice(0, MAX_DESCRIBED_CHARS)}…` : command}`;
    },
    // Every ask is a delete or a push: only the card may approve it.
    cardOnly: () => true,
    offeredTo: hasTerminal,
    execute: async (params, context) => {
      const approvalKey = readString(params, 'approvalKey');
      if (approvalKey !== undefined) return runApproved(approvalKey);
      const command = readString(params, 'command')?.trim();
      if (!command) throw new Error('The terminal needs a command to run.');
      const avatarId = context?.avatarId ?? 'echo';
      if (!hasTerminal(avatarId)) throw new Error(`${avatarId} has no terminal.`);
      return run(clientFor(), avatarId, command);
    },
  };

  deps.approvals.on('outcome', (outcome: ApprovalOutcome) => {
    if (outcome.approval.toolId !== TERMINAL_TOOL_ID || outcome.decision === 'approved') return;
    const key = readString(outcome.approval.params, 'approvalKey');
    const line = key === undefined ? undefined : held.get(key);
    if (key === undefined || !line) return;
    held.delete(key);
    const client = deps.client();
    if (!client) {
      deps.logger.warn('Terminal: could not deny a declined ask, the terminal is down', {
        askId: line.askId,
      });
      return;
    }
    client.answerAsk(WORKSPACE_ID, line.askId, 'deny').catch((error: unknown) =>
      deps.logger.warn('Terminal: could not deny a declined ask', {
        askId: line.askId,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  });

  return tool;
}
