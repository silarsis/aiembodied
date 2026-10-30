/**
 * Lists the wake words this app can use and trains new ones.
 *
 * Training runs services/wakeword/train.sh inside WSL, the same openWakeWord pipeline that made
 * the bundled hey_echo model: synthesize clips of the phrase and of near-misses with Piper, add
 * noise and reverb, train a small DNN, export ONNX. The first run installs the tools and downloads
 * about 20 GB of training data into ~/wakeword in WSL; later runs reuse them. A full run takes
 * about 1.5 hours on the CPU. Finished models land in `modelsDirectory` as <slug>.onnx plus a
 * <slug>.json with the phrase and validation metrics.
 */
import { execFile as nodeExecFile, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { BUILTIN_WAKE_WORD_MODELS } from '../open-wake-word.js';
import type {
  WakeWordMetrics,
  WakeWordModelInfo,
  WakeWordTrainingJob,
  WakeWordTrainingRequest,
  WakeWordTrainingStage,
  WakeWordTrainingStatus,
} from './types.js';

type Logger = Pick<Console, 'info' | 'warn' | 'error'>;
type ExecFile = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export interface WakeWordTrainerOptions {
  /** Where trained models are written (userData/wake-words). */
  modelsDirectory: string;
  /** services/wakeword in the repo. */
  scriptsDirectory: string;
  /** The WSL distro to train in. */
  distro?: string;
  spawnFn?: typeof nodeSpawn;
  execFileFn?: ExecFile;
  platform?: NodeJS.Platform;
  logger?: Logger;
  now?: () => number;
}

const BUNDLED_LABELS: Record<string, string> = {
  hey_echo: 'Hey Echo',
  hey_jarvis: 'Hey Jarvis',
  alexa: 'Alexa',
  hey_mycroft: 'Hey Mycroft',
  hey_rhasspy: 'Hey Rhasspy',
};
const STAGES: readonly WakeWordTrainingStage[] = ['setup', 'download', 'generate', 'extra', 'augment', 'train'];
const PHRASE_PATTERN = /^[a-z][a-z' ]{1,38}[a-z]$/;
const DATA_FILE = '~/wakeword/data/openwakeword_features_ACAV100M_2000_hrs_16bit.npy';

/** "Hey  Echo " → "hey echo"; null when it is not 3–40 letters, spaces and apostrophes. */
export function normalizePhrase(phrase: string): string | null {
  const normalized = phrase.trim().toLowerCase().replace(/\s+/g, ' ');
  return PHRASE_PATTERN.test(normalized) ? normalized : null;
}

export function phraseToSlug(phrase: string): string {
  return phrase.replace(/'/g, '').replace(/ /g, '_');
}

/** C:\Users\me\x → /mnt/c/Users/me/x (WSL's default automount). */
export function toWslPath(windowsPath: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(windowsPath);
  if (!match) {
    return windowsPath.replace(/\\/g, '/');
  }
  return `/mnt/${match[1]!.toLowerCase()}/${match[2]!.replace(/\\/g, '/')}`;
}

export class WakeWordTrainer extends EventEmitter {
  private readonly modelsDirectory: string;
  private readonly scriptsDirectory: string;
  private readonly distro: string;
  private readonly spawnFn: typeof nodeSpawn;
  private readonly execFileFn: ExecFile;
  private readonly platform: NodeJS.Platform;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private job: WakeWordTrainingJob | null = null;
  private child: ChildProcess | null = null;

  constructor(options: WakeWordTrainerOptions) {
    super();
    this.modelsDirectory = options.modelsDirectory;
    this.scriptsDirectory = options.scriptsDirectory;
    this.distro = options.distro ?? 'Ubuntu-24.04';
    this.spawnFn = options.spawnFn ?? nodeSpawn;
    this.execFileFn = options.execFileFn ?? (nodeExecFile as unknown as ExecFile);
    this.platform = options.platform ?? process.platform;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
  }

  /** The bundled models, then any trained ones, newest first. */
  async listModels(): Promise<WakeWordModelInfo[]> {
    const bundled: WakeWordModelInfo[] = BUILTIN_WAKE_WORD_MODELS.map((id) => ({
      id,
      label: BUNDLED_LABELS[id] ?? id,
      source: 'bundled',
    }));
    let files: string[] = [];
    try {
      files = await fs.readdir(this.modelsDirectory);
    } catch {
      return bundled;
    }
    const trained: WakeWordModelInfo[] = [];
    for (const file of files.filter((name) => name.endsWith('.onnx'))) {
      const id = path.join(this.modelsDirectory, file);
      const meta = await readMeta(id.replace(/\.onnx$/, '.json'));
      const phrase = typeof meta.phrase === 'string' ? meta.phrase : file.replace(/\.onnx$/, '').replace(/_/g, ' ');
      trained.push({
        id,
        label: titleCase(phrase),
        source: 'trained',
        phrase,
        metrics: readMetrics(meta.metrics),
        trainedAt: typeof meta.trainedAt === 'string' ? meta.trainedAt : undefined,
      });
    }
    trained.sort((a, b) => (b.trainedAt ?? '').localeCompare(a.trainedAt ?? ''));
    return [...bundled, ...trained];
  }

  async status(): Promise<WakeWordTrainingStatus> {
    const job = this.job ? { ...this.job } : null;
    if (this.platform !== 'win32') {
      return { available: false, reason: 'Training runs in WSL, so it needs Windows.', installed: false, dataReady: false, job };
    }
    if (!existsSync(path.join(this.scriptsDirectory, 'train.sh'))) {
      return { available: false, reason: 'The training scripts (services/wakeword) are not in this build.', installed: false, dataReady: false, job };
    }
    try {
      const out = await this.wsl(
        `test -x ~/wakeword/.venv/bin/python && echo installed; test -f ${DATA_FILE} && echo data; true`,
      );
      return { available: true, installed: out.includes('installed'), dataReady: out.includes('data'), job };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { available: false, reason: `WSL (${this.distro}) is not available: ${message}`, installed: false, dataReady: false, job };
    }
  }

  start(request: WakeWordTrainingRequest): WakeWordTrainingJob {
    if (this.job?.state === 'running') {
      throw new Error(`Already training "${this.job.phrase}".`);
    }
    const phrase = normalizePhrase(request?.phrase ?? '');
    if (!phrase) {
      throw new Error('The wake phrase must be 3–40 letters and spaces, such as "hey echo".');
    }
    const nearMisses = (request.nearMisses ?? [])
      .map((entry) => normalizePhrase(entry))
      .filter((entry): entry is string => Boolean(entry));
    const slug = phraseToSlug(phrase);
    const job: WakeWordTrainingJob = {
      phrase,
      slug,
      state: 'running',
      stage: null,
      stageProgress: 0,
      overall: 0,
      message: 'Starting',
      startedAt: this.now(),
    };
    this.job = job;

    const args = [
      '-d', this.distro, '--', 'bash',
      toWslPath(path.join(this.scriptsDirectory, 'train.sh')),
      phrase, slug, toWslPath(this.modelsDirectory), nearMisses.join('|'),
    ];
    this.logger?.info('Wake word training started', { phrase, slug, nearMisses });
    const child = this.spawnFn('wsl.exe', args, { windowsHide: true });
    this.child = child;
    let stderrTail = '';
    let buffered = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffered += chunk;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        this.handleLine(job, line);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    child.on('error', (error) => this.finish(job, 'failed', error.message));
    child.on('close', (code) => {
      if (buffered) {
        this.handleLine(job, buffered);
      }
      if (job.state === 'running') {
        const lastLine = stderrTail.trim().split(/\r?\n/).pop() ?? '';
        this.finish(job, 'failed', `Training stopped (exit ${code}). ${lastLine}`.trim());
      }
    });
    this.emitJob();
    return { ...job };
  }

  /** Stop the run in progress. Clips and features already made stay on disk for the next run. */
  async cancel(): Promise<void> {
    const job = this.job;
    if (!job || job.state !== 'running') {
      return;
    }
    const child = this.child;
    this.finish(job, 'cancelled', 'Cancelled');
    child?.kill();
    // Killing wsl.exe does not always stop the Linux side.
    await this.wsl('pkill -f train_wake_word.py; pkill -f openwakeword/train.py; pkill -f download_data.py; true').catch(
      (error: unknown) => this.logger?.warn('Could not stop the training processes in WSL', { error: String(error) }),
    );
  }

  private handleLine(job: WakeWordTrainingJob, line: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // not a progress line
    }
    if (job.state !== 'running') {
      return;
    }
    if (event.type === 'progress') {
      const stage = STAGES.find((s) => s === event.stage) ?? job.stage;
      job.stage = stage;
      job.stageProgress = typeof event.progress === 'number' ? event.progress : 0;
      job.overall = typeof event.overall === 'number' ? event.overall : job.overall;
      job.message = typeof event.message === 'string' ? event.message : job.message;
      this.emitJob();
    } else if (event.type === 'done') {
      job.metrics = readMetrics(event.metrics);
      job.modelId = path.join(this.modelsDirectory, `${job.slug}.onnx`);
      job.overall = 1;
      this.finish(job, 'done', 'Finished');
      this.logger?.info('Wake word training finished', { phrase: job.phrase, metrics: job.metrics });
    } else if (event.type === 'error') {
      this.finish(job, 'failed', typeof event.message === 'string' ? event.message : 'Training failed.');
    }
  }

  private finish(job: WakeWordTrainingJob, state: WakeWordTrainingJob['state'], message: string): void {
    if (job.state !== 'running') {
      return;
    }
    job.state = state;
    job.message = message;
    job.finishedAt = this.now();
    if (state === 'failed') {
      job.error = message;
      this.logger?.error('Wake word training failed', { phrase: job.phrase, message });
    }
    this.child = null;
    this.emitJob();
  }

  private emitJob(): void {
    if (this.job) {
      this.emit('progress', { ...this.job });
    }
  }

  private wsl(script: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.execFileFn(
        'wsl.exe',
        ['-d', this.distro, '--', 'bash', '-lc', script],
        { timeout: 20_000, windowsHide: true },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout).replace(/\0/g, ''))),
      );
    });
  }
}

async function readMeta(file: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readMetrics(value: unknown): WakeWordMetrics | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const pick = (key: string) => (typeof raw[key] === 'number' ? (raw[key] as number) : undefined);
  return { recall: pick('recall'), falsePositivesPerHour: pick('falsePositivesPerHour'), accuracy: pick('accuracy') };
}

function titleCase(phrase: string): string {
  return phrase.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}
