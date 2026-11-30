/**
 * Brings the Mirage daemon up and keeps its workspace in step with the terminal settings: the
 * token, the places file the start script reads, the container (started hidden on Windows, like
 * the other servers the app starts), and the workspace built from the places.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SecretStore } from '../config/secret-store.js';
import type { TerminalConfig } from '../shared/terminal/types.js';
import { MirageClient } from './client.js';
import { buildWorkspace, WORKSPACE_ID } from './workspace.js';

const TOKEN_SECRET_KEY = 'MIRAGE_AUTH_TOKEN';
const DEFAULT_URL = 'http://127.0.0.1:8765';
const READY_TIMEOUT_MS = 90_000;

type Logger = {
  info: (message: string, data?: Record<string, unknown>) => void;
  warn: (message: string, data?: Record<string, unknown>) => void;
  error: (message: string, data?: Record<string, unknown>) => void;
};

/** What the tool needs from a running terminal. */
export type TerminalClient = Pick<MirageClient, 'ensureSession' | 'shell' | 'answerAsk'>;

export interface TerminalServiceOptions {
  config: () => TerminalConfig;
  secretStore: SecretStore;
  /** The app's userData folder: places.json and its signature go in `mirage/`, logs in `logs/`. */
  userDataPath: string;
  /** The checkout holding services/mirage/scripts/start.ps1. */
  repoRoot: string;
  logger: Logger;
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
    try {
      this.ready = await this.bringUp();
      this.failure = null;
      logger.info('Terminal ready', { places: this.options.config().places.length });
    } catch (error) {
      this.ready = null;
      this.failure = error instanceof Error ? error.message : String(error);
      logger.error('Terminal could not start', { message: this.failure });
    }
  }

  private async bringUp(): Promise<MirageClient> {
    const config = this.options.config();
    const url = this.env.MIRAGE_URL?.trim() || DEFAULT_URL;
    const token = await this.token();
    const client = (this.options.makeClient ?? defaultClient)(url, token);

    if (this.platform === 'win32') {
      await this.ensureContainer(client, config, token, url);
    } else if (!(await client.isUp())) {
      throw new Error(`Mirage is not running at ${url}, and this PC cannot start it.`);
    }
    await client.createOrReplaceWorkspace(WORKSPACE_ID, buildWorkspace(config));
    return client;
  }

  /** On Windows: write the places file and (re)start the container unless the one running has these places. */
  private async ensureContainer(
    client: MirageClient,
    config: TerminalConfig,
    token: string,
    url: string,
  ): Promise<void> {
    const dir = path.join(this.options.userDataPath, 'mirage');
    const placesFile = path.join(dir, 'places.json');
    const signatureFile = path.join(dir, 'places.sig');
    await mkdir(dir, { recursive: true });
    const places = JSON.stringify(
      config.places.map(({ name, hostPath, readOnly }) => ({ name, hostPath, readOnly })),
      null,
      2,
    );
    await writeFile(placesFile, places, 'utf8');
    const signature = createHash('sha256').update(places).digest('hex');
    const started = await readFile(signatureFile, 'utf8').catch(() => '');
    if ((await client.isUp()) && started === signature) return;

    this.launchScript(placesFile, token, url);
    await writeFile(signatureFile, signature, 'utf8');
    const deadline = Date.now() + (this.options.readyTimeoutMs ?? READY_TIMEOUT_MS);
    while (!(await client.isUp())) {
      if (Date.now() > deadline) {
        throw new Error(
          `Mirage did not answer at ${url} within ${Math.round((this.options.readyTimeoutMs ?? READY_TIMEOUT_MS) / 1000)} seconds. See mirage.err.log in ${path.join(this.options.userDataPath, 'logs')}.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 1000));
    }
  }

  private launchScript(placesFile: string, token: string, url: string): void {
    const script = path.join(this.options.repoRoot, 'services', 'mirage', 'scripts', 'start.ps1');
    if (!existsSync(script)) {
      throw new Error(`The Mirage start script is missing (${script}); start Mirage by hand.`);
    }
    const logs = path.join(this.options.userDataPath, 'logs');
    mkdirSync(logs, { recursive: true });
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

function launchPowerShell(command: string, env: NodeJS.ProcessEnv, logger: Logger): void {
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
    logger.error('Could not start PowerShell for Mirage', { message: error.message }),
  );
  child.unref();
}
