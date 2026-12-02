/**
 * Talks to the Mirage daemon (services/mirage): workspaces, sessions, the shell tool and the
 * asks ledger. Fetch only. The token travels in the Authorization header and is never logged.
 */

class MirageError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** The error code in Mirage's answer body, when it sent one. */
    readonly code?: string,
    /** The connection failed (refused, reset): the daemon is gone, as against slow or answering with an error. */
    readonly unreachable = false,
  ) {
    super(message);
    this.name = 'MirageError';
  }
}

/** True when a call failed because nothing answered at the daemon's address. */
export function isDaemonUnreachable(error: unknown): boolean {
  return error instanceof MirageError && error.unreachable;
}

/** The HTTP status and Mirage's error code of a failed call, for the logs. */
export function mirageErrorFields(error: unknown): { status?: number; code?: string } {
  return error instanceof MirageError
    ? {
        ...(error.status === undefined ? {} : { status: error.status }),
        ...(error.code === undefined ? {} : { code: error.code }),
      }
    : {};
}

/** What `createOrReplaceWorkspace` had to do. */
export interface WorkspaceOutcome {
  /** An old workspace with another config was deleted first. */
  replaced: boolean;
  /** A stopped workspace was started. */
  started: boolean;
}

export interface ShellReply {
  text: string;
  isError: boolean;
}

export interface MirageClientOptions {
  baseUrl: string;
  token: string;
  fetchFn?: typeof fetch;
  /** Timeout of one request other than a shell line. Default 10 s. */
  timeoutMs?: number;
  /** Timeout of a shell line; Mirage stops a line after 60 s itself. Default 75 s. */
  shellTimeoutMs?: number;
  /**
   * Timeout of creating or starting the workspace. Default 60 s: Mirage fetches every op:// pointer
   * from 1Password and builds the github and gdrive mounts inside that call, which outlasted 10 s on bija.
   */
  workspaceTimeoutMs?: number;
}

export class MirageClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: MirageClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /** True when the daemon answers; false when nothing listens at its address. */
  async isUp(): Promise<boolean> {
    try {
      const response = await this.fetchFn(`${this.baseUrl}/v1/health`, {
        signal: AbortSignal.timeout(2000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Make the workspace exist with this config and be running. One that already exists is deleted
   * and created again with this config (its sessions go with it), so saved settings always apply.
   */
  async createOrReplaceWorkspace(id: string, config: unknown): Promise<WorkspaceOutcome> {
    const create = () =>
      this.request(
        'POST',
        '/v1/workspaces',
        { id, config },
        'create the workspace',
        [409],
        this.workspaceTimeout(),
      );
    const replaced = (await create()).status === 409;
    if (replaced) {
      await this.request(
        'DELETE',
        `/v1/workspaces/${encodeURIComponent(id)}`,
        undefined,
        'delete the old workspace',
      );
      await this.request(
        'POST',
        '/v1/workspaces',
        { id, config },
        'create the workspace',
        [],
        this.workspaceTimeout(),
      );
    }
    const detail = await this.request(
      'GET',
      `/v1/workspaces/${encodeURIComponent(id)}`,
      undefined,
      'read the workspace',
    );
    const started = isStopped(await detail.json());
    if (started) {
      await this.request(
        'POST',
        `/v1/workspaces/${encodeURIComponent(id)}/start`,
        undefined,
        'start the workspace',
        [],
        this.workspaceTimeout(),
      );
    }
    return { replaced, started };
  }

  /**
   * Make the session new under the profile: one that already exists is deleted first. Mirage keeps
   * sessions in its state volume, so after the workspace was rebuilt a surviving session can still
   * carry the profile rules of the previous config.
   */
  async freshSession(workspaceId: string, sessionId: string, profile: string): Promise<void> {
    const sessions = `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions`;
    await this.request(
      'DELETE',
      `${sessions}/${encodeURIComponent(sessionId)}`,
      undefined,
      `drop the old ${sessionId} session`,
      [404],
    );
    await this.request(
      'POST',
      sessions,
      { session_id: sessionId, profile },
      `start the ${sessionId} session`,
    );
  }

  async shell(workspaceId: string, sessionId: string, command: string): Promise<ShellReply> {
    const response = await this.request(
      'POST',
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/tools/shell?session_id=${encodeURIComponent(sessionId)}`,
      { command },
      'run the command',
      [],
      this.options.shellTimeoutMs ?? 75_000,
    );
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body.text !== 'string' || typeof body.is_error !== 'boolean') {
      throw new MirageError('Mirage answered the command in a form this app does not know.');
    }
    return { text: body.text, isError: body.is_error };
  }

  /** Allow the held command once, or deny it. */
  async answerAsk(workspaceId: string, askId: string, answer: 'allow' | 'deny'): Promise<void> {
    await this.request(
      'POST',
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/asks/${encodeURIComponent(askId)}`,
      { answer, scope: 'once' },
      `answer ask ${askId}`,
    );
  }

  private workspaceTimeout(): number {
    return this.options.workspaceTimeoutMs ?? 60_000;
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    what: string,
    tolerate: number[] = [],
    timeoutMs: number = this.options.timeoutMs ?? 10_000,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new MirageError(
        `Could not ${what}: Mirage did not answer (${error instanceof Error ? error.message : String(error)}).`,
        undefined,
        undefined,
        !(error instanceof DOMException && error.name === 'TimeoutError'),
      );
    }
    if (response.ok || tolerate.includes(response.status)) return response;
    const text = await response.text();
    throw new MirageError(
      `Could not ${what}: Mirage said ${response.status} ${text.slice(0, 300)}`,
      response.status,
      errorCode(text),
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const inner = isRecord(parsed.error) ? parsed.error : parsed;
  return typeof inner.code === 'string' ? inner.code : undefined;
}

function isStopped(detail: unknown): boolean {
  if (isRecord(detail) && detail.status === 'running') return false;
  if (isRecord(detail) && detail.status === 'stopped') return true;
  throw new MirageError('Mirage reported the workspace in a state this app does not know.');
}
