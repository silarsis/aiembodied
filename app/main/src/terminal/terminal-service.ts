/**
 * Brings the Mirage daemon up and keeps its workspace in step with the terminal settings: the
 * token, the places file the start script reads, the container (started hidden on Windows, like
 * the other servers the app starts), and the workspace built from the places.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SecretStore } from '../config/secret-store.js';
import type { TerminalConfig } from '../shared/terminal/types.js';
import { MirageClient, mirageErrorFields } from './client.js';
import { terminalLog, type TerminalLogger } from './log.js';
import { buildWorkspace, containerPathFor, WORKSPACE_ID } from './workspace.js';

const TOKEN_SECRET_KEY = 'MIRAGE_AUTH_TOKEN';
const DEFAULT_URL = 'http://127.0.0.1:8765';
const READY_TIMEOUT_MS = 90_000;
const SCRIPT_ERROR_LINES = 15;

/** What the tool needs from a running terminal. */
export type TerminalClient = Pick<MirageClient, 'ensureSession' | 'shell' | 'answerAsk'>;

export interface TerminalServiceOptions {
  config: () => TerminalConfig;
  secretStore: SecretStore;
  /** The app's userData folder: places.json and its signature go in `mirage/`, logs in `logs/`. */
  userDataPath: string;
  /** The checkout holding services/mirage/scripts/start.ps1. */
  repoRoot: string;
  logger: TerminalLogger;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  /** Starts a PowerShell command that outlives the app. */
  launch?: (command: string, env: NodeJS.ProcessEnv) => void;
  makeClient?: (baseUrl: string, token: string) => MirageClient;
  readyTimeoutMs?: number;
  pollMs?: number;
}

export class TerminalService {
  private ready: MirageClient | null = null;
  private failure: string | null = null;
  private recovery: Promise<MirageClient | null> | null = null;
  private starting = false;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: string;

  constructor(private readonly options: TerminalServiceOptions) {
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
  }

  /** The client once the workspace is ready; null while starting or after a failure. */
  client(): TerminalClient | null {
    return this.ready;
  }

  /** Why the terminal is not available, once starting has failed. */
  unavailableReason(): string {
    return this.failure ?? 'The terminal is still starting.';
  }

  /** Start everything; a failure is logged and kept as the reason, never thrown. */
  async start(): Promise<void> {
    const { logger } = this.options;
    const startedAt = Date.now();
    this.starting = true;
    try {
      this.ready = await this.bringUp();
      this.failure = null;
      terminalLog(logger, 'info', 'ready', {
        places: this.options.config().places.length,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      this.ready = null;
      this.failure = error instanceof Error ? error.message : String(error);
      terminalLog(logger, 'error', 'could not start', {
        error: this.failure,
        durationMs: Date.now() - startedAt,
        ...mirageErrorFields(error),
      });
    } finally {
      this.starting = false;
    }
  }

  /**
   * Start again after the daemon stopped answering (the app stops it on hibernate, suspend and
   * quit) or after an earlier start failed. Concurrent callers share one restart. Returns the
   * client when the terminal is ready again; null when it is not, or when the first start is
   * still running (the tool then says the terminal is still starting).
   */
  recover(cause: string): Promise<TerminalClient | null> {
    if (this.recovery) return this.recovery;
    if (this.starting) return Promise.resolve(null);
    terminalLog(this.options.logger, 'warn', 'restarting after the daemon stopped answering', {
      cause,
    });
    this.recovery = this.start()
      .then(() => this.ready)
      .finally(() => {
        this.recovery = null;
      });
    return this.recovery;
  }

  private async bringUp(): Promise<MirageClient> {
    const config = this.options.config();
    const url = this.env.MIRAGE_URL?.trim() || DEFAULT_URL;
    terminalLog(this.options.logger, 'info', 'start requested', {
      url,
      platform: this.platform,
      places: config.places.length,
    });
    const token = await this.token();
    const client = (this.options.makeClient ?? defaultClient)(url, token);

    let reused = false;
    if (this.platform === 'win32') {
      reused = await this.ensureContainer(client, config, token, url, false);
    } else if (!(await client.isUp())) {
      throw new Error(`Mirage is not running at ${url}, and this PC cannot start it.`);
    }
    const create = () => client.createOrReplaceWorkspace(WORKSPACE_ID, buildWorkspace(config));
    const workspace = await create().catch(async (error: unknown) => {
      // A dev run keeps the token in memory only, so a container left running by an earlier run
      // holds a different one and refuses this run's calls. Start it again with this run's token.
      if (!reused || mirageErrorFields(error).status !== 401) throw error;
      await this.ensureContainer(client, config, token, url, true);
      return create();
    });
    terminalLog(this.options.logger, 'info', 'workspace ready', {
      workspaceId: WORKSPACE_ID,
      ...workspace,
    });
    return client;
  }

  /**
   * On Windows: write the places file and (re)start the container unless the one running has these
   * places (or `relaunch` says to). Resolves to whether the running container was kept.
   */
  private async ensureContainer(
    client: MirageClient,
    config: TerminalConfig,
    token: string,
    url: string,
    relaunch: boolean,
  ): Promise<boolean> {
    const dir = path.join(this.options.userDataPath, 'mirage');
    const placesFile = path.join(dir, 'places.json');
    const signatureFile = path.join(dir, 'places.sig');
    await mkdir(dir, { recursive: true });
    const places = JSON.stringify(
      config.places.map((place) => ({
        name: place.name,
        hostPath: place.hostPath,
        containerPath: containerPathFor(place),
        readOnly: place.readOnly,
      })),
      null,
      2,
    );
    await writeFile(placesFile, places, 'utf8');
    const signature = createHash('sha256').update(places).digest('hex');
    const started = await readFile(signatureFile, 'utf8').catch(() => '');
    const running = await client.isUp();
    if (running && started === signature && !relaunch) {
      terminalLog(this.options.logger, 'info', 'container reused', { url });
      return true;
    }

    const waitStart = Date.now();
    const reason = relaunch ? 'token refused' : running ? 'places changed' : 'not running';
    this.launchScript(placesFile, token, url, reason);
    await writeFile(signatureFile, signature, 'utf8');
    const deadline = waitStart + (this.options.readyTimeoutMs ?? READY_TIMEOUT_MS);
    // The old container answers until the script has removed it; only the new one counts.
    for (const up of running ? [false, true] : [true]) {
      while ((await client.isUp()) !== up) {
        // The start script fails within seconds and says why on stderr; don't wait out the deadline.
        const scriptError = await this.scriptError(waitStart);
        if (scriptError) throw new Error(`The Mirage start script failed: ${scriptError}`);
        if (Date.now() > deadline) {
          throw new Error(
            `Mirage did not ${up ? 'answer' : 'stop'} at ${url} within ${Math.round((this.options.readyTimeoutMs ?? READY_TIMEOUT_MS) / 1000)} seconds. See mirage.err.log in ${path.join(this.options.userDataPath, 'logs')}.`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 1000));
      }
    }
    terminalLog(this.options.logger, 'info', 'daemon answered', {
      waitedMs: Date.now() - waitStart,
    });
    return false;
  }

  private launchScript(placesFile: string, token: string, url: string, reason: string): void {
    const script = path.join(this.options.repoRoot, 'services', 'mirage', 'scripts', 'start.ps1');
    if (!existsSync(script)) {
      throw new Error(`The Mirage start script is missing (${script}); start Mirage by hand.`);
    }
    const logs = path.join(this.options.userDataPath, 'logs');
    mkdirSync(logs, { recursive: true });
    terminalLog(this.options.logger, 'info', 'launching the container', {
      reason,
      script,
      logFile: path.join(logs, 'mirage.log'),
      errorLogFile: path.join(logs, 'mirage.err.log'),
    });
    const port = new URL(url).port;
    const args = ['-NoProfile', '-NonInteractive', '-File', script, '-PlacesFile', placesFile]
      .concat(port ? ['-Port', port] : [])
      // Windows PowerShell 5.1 joins -ArgumentList without quoting.
      .map((arg) => psQuote(`"${arg}"`))
      .join(', ');
    const command = [
      `Start-Process -FilePath 'powershell.exe' -ArgumentList @(${args})`,
      `-WorkingDirectory ${psQuote(this.options.repoRoot)} -WindowStyle Hidden`,
      `-RedirectStandardOutput ${psQuote(path.join(logs, 'mirage.log'))}`,
      `-RedirectStandardError ${psQuote(path.join(logs, 'mirage.err.log'))} -PassThru |`,
      // The app stops it again when it quits or hibernates (server/server-manager.ts).
      `ForEach-Object { Set-Content -LiteralPath ${psQuote(path.join(logs, 'mirage.pid'))} -Value $_.Id }`,
    ].join(' ');
    const env = { ...this.env, MIRAGE_AUTH_TOKEN: token };
    (
      this.options.launch ??
      ((cmd, childEnv) => launchPowerShell(cmd, childEnv, this.options.logger))
    )(command, env);
  }

  /** The tail of this launch's mirage.err.log, or null while it is empty (or left from an earlier launch). */
  private async scriptError(launchedAt: number): Promise<string | null> {
    const file = path.join(this.options.userDataPath, 'logs', 'mirage.err.log');
    const info = await stat(file).catch(() => null);
    if (!info || info.size === 0 || info.mtimeMs < launchedAt - 1000) return null;
    const text = (await readFile(file, 'utf8')).trim();
    return text ? text.split(/\r?\n/).slice(-SCRIPT_ERROR_LINES).join('\n') : null;
  }

  private async token(): Promise<string> {
    if (this.platform !== 'win32') {
      const fromEnv = this.env.MIRAGE_TOKEN?.trim();
      if (fromEnv) return fromEnv;
    }
    const { secretStore } = this.options;
    const saved = await secretStore.getSecret(TOKEN_SECRET_KEY);
    if (saved) return saved;
    const made = randomBytes(32).toString('hex');
    await secretStore.setSecret(TOKEN_SECRET_KEY, made);
    return made;
  }
}

function defaultClient(baseUrl: string, token: string): MirageClient {
  return new MirageClient({ baseUrl, token });
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function launchPowerShell(command: string, env: NodeJS.ProcessEnv, logger: TerminalLogger): void {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64'),
    ],
    {
      // No pipes: the container's launcher inherits the handles and would hold them open.
      stdio: 'ignore',
      windowsHide: true,
      // pnpm dev:run moves the profile folders; the container runtime lives in the real ones.
      env: {
        ...env,
        USERPROFILE: env.AIEMBODIED_HOST_USERPROFILE || env.USERPROFILE,
        LOCALAPPDATA: env.AIEMBODIED_HOST_LOCALAPPDATA || env.LOCALAPPDATA,
        APPDATA: env.AIEMBODIED_HOST_APPDATA || env.APPDATA,
      },
    },
  );
  child.on('error', (error) =>
    terminalLog(logger, 'error', 'could not start PowerShell for Mirage', {
      error: error.message,
    }),
  );
  child.unref();
}
