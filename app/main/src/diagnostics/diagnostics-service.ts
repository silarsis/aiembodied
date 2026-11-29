import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import type {
  DiagnosticCaptureSettings,
  DiagnosticFilter,
  DiagnosticFrame,
  DiagnosticHealth,
  DiagnosticIngestReceipt,
  DiagnosticPage,
  DiagnosticSnapshot,
  DiagnosticSource,
  DiagnosticSourceHealth,
  DiagnosticSourceUpdate,
  DiagnosticTrace,
} from '../shared/diagnostics/types.js';
import {
  captureSchema,
  checkpointSchema,
  cursorSchema,
  defaultCapture,
  filterSchema,
  lookupSchema,
  MAX_BATCH_RECORDS,
  MAX_PAGE,
  originSchema,
  sourceUpdateSchema,
  storeOptionsSchema,
  type QueuedRecord,
  type StoreConfiguration,
  type WorkerCommand,
  type WorkerReply,
  type WorkerRequest,
  type WorkerResult,
} from './diagnostic-protocol.js';
import { normalizeRecord, scrubText } from './diagnostic-record.js';

const MAX_RECORDS = 2000;
const MAX_QUEUE_BYTES = 16 * 1024 * 1024;
const MAX_REQUESTS = 48;
const MAX_WATCHERS = 32;
const MAX_TRACKED_SOURCES = 512;
const REQUEST_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 5000;
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_SOURCE = { sourceId: 'app' };
const WATCH_TIMEOUT = z.number().finite().min(0).max(30_000);
const CAPTURE_MINUTES = z.number().finite().min(0).max(5);

interface Job {
  command: WorkerCommand;
  records: number;
  bytes: number;
  complete?: (result: WorkerResult) => void;
  reject?: (error: Error) => void;
}
interface RunningJob {
  id: number;
  job: Job;
  timer: ReturnType<typeof setTimeout>;
}
interface Change {
  event: 'changed' | 'maintenance-error';
  error?: string;
}
interface SourceLoss {
  source: DiagnosticSource;
  droppedRecords: number;
  rejectedRecords: number;
}

type DiagnosticsOptions = Omit<StoreConfiguration, 'processInstanceId'>;

/** Shared query, subscription and recording control for the UI and observer tap. */
export class DiagnosticsService {
  private readonly events = new EventEmitter().setMaxListeners(MAX_WATCHERS);
  private readonly jobs: Job[] = [];
  private readonly processInstanceId = randomUUID();
  private readonly maxBatchBytes: number;
  private readonly sourceSequences = new Map<string, number>();
  private readonly sourceLoss = new Map<string, SourceLoss>();
  private worker: Worker | undefined;
  private running: RunningJob | undefined;
  private closeTask: Promise<void> | undefined;
  private termination: Promise<number> | undefined;
  private scheduled: ReturnType<typeof setImmediate> | undefined;
  private failure: Error | undefined;
  private closing = false;
  private nextId = 1;
  private queuedRecords = 0;
  private queuedBytes = 0;
  private queuedRequests = 0;
  private droppedRecords = 0;
  private rejectedRecords = 0;
  private lastHealth: DiagnosticHealth | undefined;
  private writeError: string | undefined;
  private lastErrorAt = 0;
  private changes = 0;
  private watchers = 0;

  constructor(options: DiagnosticsOptions) {
    const workerData = storeOptionsSchema.parse({
      ...options,
      processInstanceId: this.processInstanceId,
    });
    this.maxBatchBytes = Math.min(MAX_BATCH_BYTES, Math.floor(workerData.retention.maxBytes / 8));
    const sourceWorker = import.meta.url.endsWith('.ts');
    const url = new URL(
      sourceWorker ? './diagnostic-store-worker.ts' : './diagnostic-store-worker.js',
      import.meta.url,
    );
    try {
      this.worker = new Worker(url, {
        workerData,
        execArgv: sourceWorker ? ['--loader', 'ts-node/esm'] : [],
      });
      this.worker.on('message', (message: WorkerReply | Change) => this.onMessage(message));
      this.worker.on('messageerror', (error) => this.fail(error));
      this.worker.on('error', (error) => this.fail(error));
      this.worker.on('exit', (code) => {
        if (this.closing && this.running === undefined && this.jobs.length === 0) return;
        this.fail(new Error(`Diagnostics worker exited with code ${code}`));
      });
    } catch (error) {
      this.fail(error);
    }
  }

  ingest(record: unknown, source: DiagnosticSource = DEFAULT_SOURCE): boolean {
    const origin = originSchema.safeParse(source);
    if (!origin.success) {
      this.rejectedRecords += 1;
      return false;
    }
    if (this.closing || this.failure) {
      this.noteLoss(origin.data, 'droppedRecords');
      return false;
    }
    const item = this.normalize(record, origin.data);
    if (!item) {
      this.noteLoss(origin.data, 'rejectedRecords');
      return false;
    }
    if (!this.reserve(item)) {
      this.noteLoss(origin.data, 'droppedRecords');
      return false;
    }

    const tail = this.jobs.at(-1);
    if (
      tail?.command.op === 'append' &&
      !tail.complete &&
      tail.records < MAX_BATCH_RECORDS &&
      tail.bytes + item.bytes <= this.maxBatchBytes
    ) {
      tail.command.records.push(item);
      tail.records += 1;
      tail.bytes += item.bytes;
    } else {
      this.jobs.push({
        command: { op: 'append', records: [item], rejected: 0 },
        records: 1,
        bytes: item.bytes,
      });
    }
    this.queuedRecords += 1;
    this.queuedBytes += item.bytes;
    this.schedule();
    return true;
  }

  async ingestBatch(
    records: readonly unknown[],
    source: DiagnosticSource,
    checkpoint?: string,
  ): Promise<DiagnosticIngestReceipt> {
    this.checkAvailable();
    if (!Array.isArray(records) || records.length > MAX_BATCH_RECORDS) {
      throw new Error(`Diagnostic producer batches are limited to ${MAX_BATCH_RECORDS} records`);
    }
    const origin = originSchema.parse(source);
    const value = checkpointSchema.optional().parse(checkpoint);
    if (value && scrubText(value, 4096) !== value)
      throw new Error('Diagnostic checkpoint contains protected content');
    const items: QueuedRecord[] = [];
    let bytes = 0;
    for (const record of records) {
      const normalized = this.normalize(record, origin);
      if (!normalized) continue;
      items.push(normalized);
      bytes += normalized.bytes;
    }
    if (bytes > this.maxBatchBytes)
      throw new Error('Diagnostic producer batch exceeds the byte limit');
    if (
      this.queuedRecords + items.length > MAX_RECORDS ||
      this.queuedBytes + bytes > MAX_QUEUE_BYTES
    ) {
      throw new Error('Diagnostics ingestion is backpressured; retry the unacknowledged batch');
    }
    const command: WorkerCommand = {
      op: 'append',
      records: items,
      source: origin,
      checkpoint: value,
      rejected: records.length - items.length,
    };
    const reply = await this.request(command, items.length, bytes);
    if (reply.op !== 'append') throw new Error('Invalid diagnostics writer reply');
    return reply.result;
  }

  async reportSource(source: DiagnosticSource, update: DiagnosticSourceUpdate): Promise<void> {
    await this.request({
      op: 'source',
      source: originSchema.parse(source),
      update: sourceUpdateSchema.parse(update),
    });
  }

  async sourceCheckpoint(source: DiagnosticSource): Promise<string | null> {
    const reply = await this.request({ op: 'checkpoint', source: originSchema.parse(source) });
    if (reply.op !== 'checkpoint') throw new Error('Invalid diagnostics checkpoint reply');
    return reply.result;
  }

  async query(filter: DiagnosticFilter = {}, cursor?: string): Promise<DiagnosticPage> {
    const reply = await this.request({
      op: 'query',
      filter: filterSchema.parse(filter),
      cursor: cursorSchema.optional().parse(cursor),
    });
    if (reply.op !== 'query') throw new Error('Invalid diagnostics history reply');
    return reply.result;
  }

  async snapshot(filter: DiagnosticFilter = {}): Promise<DiagnosticSnapshot> {
    const reply = await this.request({ op: 'snapshot', filter: filterSchema.parse(filter) });
    if (reply.op !== 'snapshot') throw new Error('Invalid diagnostics snapshot reply');
    return { ...reply.result, health: this.mergeHealth(reply.result.health) };
  }

  async trace(
    id: string,
    limit = MAX_PAGE,
    cursor?: string,
    filter: DiagnosticFilter = {},
  ): Promise<DiagnosticTrace> {
    const parsed = filterSchema.parse(filter);
    const reply = await this.request({
      op: 'trace',
      lookup: lookupSchema.parse(id),
      filter: filterSchema.parse({ ...parsed, limit: Math.min(limit, parsed.limit ?? MAX_PAGE) }),
      cursor: cursorSchema.optional().parse(cursor),
    });
    if (reply.op !== 'trace') throw new Error('Invalid diagnostics trace reply');
    return reply.result;
  }

  async health(): Promise<DiagnosticHealth> {
    if (this.failure || this.closing)
      return this.mergeHealth(this.lastHealth ?? this.initialHealth());
    try {
      const reply = await this.request({ op: 'health' });
      return this.captureHealth(reply);
    } catch (error) {
      this.noteError(error);
      return this.mergeHealth(this.lastHealth ?? this.initialHealth());
    }
  }

  async setCapturePolicy(settings: DiagnosticCaptureSettings): Promise<DiagnosticHealth> {
    return this.captureHealth(
      await this.request({ op: 'policy', settings: captureSchema.parse(settings) }),
    );
  }

  async setDetailedCapture(minutes: number): Promise<DiagnosticHealth> {
    return this.captureHealth(
      await this.request({ op: 'detail', minutes: CAPTURE_MINUTES.parse(minutes) }),
    );
  }

  async setObserverEnabled(enabled: boolean): Promise<void> {
    await this.request({ op: 'observer', enabled: z.boolean().parse(enabled) });
  }

  async watch(
    filter: DiagnosticFilter,
    cursor?: string,
    timeoutMs = 5000,
    signal?: AbortSignal,
  ): Promise<DiagnosticFrame> {
    this.checkAvailable();
    const timeout = WATCH_TIMEOUT.parse(timeoutMs);
    const selected = filterSchema.parse(filter);
    const resume = cursorSchema.optional().parse(cursor);
    if (this.watchers >= MAX_WATCHERS)
      throw new Error('Diagnostics observation is backpressured; resume from the last cursor');
    this.watchers += 1;
    const deadline = Date.now() + timeout;
    try {
      while (true) {
        signal?.throwIfAborted();
        this.checkAvailable();
        const observed = this.changes;
        const page = await abortable(this.query(selected, resume), signal);
        signal?.throwIfAborted();
        this.checkAvailable();
        if (page.gapReason && page.resumeCursor) {
          return { type: 'gap', cursor: page.resumeCursor, reason: page.gapReason };
        }
        if (page.records.length)
          return { type: 'records', records: page.records, cursor: page.cursor };
        const remaining = deadline - Date.now();
        if (remaining <= 0 || page.cursor !== resume)
          return { type: 'progress', cursor: page.cursor, at: Date.now() };
        if (this.changes !== observed) continue;
        await this.waitForChange(remaining, signal);
      }
    } finally {
      this.watchers -= 1;
    }
  }

  close(): Promise<void> {
    this.closeTask ??= this.drainAndClose();
    return this.closeTask;
  }

  private async drainAndClose(): Promise<void> {
    this.closing = true;
    this.notifyChange();
    const timer = setTimeout(
      () => this.fail(new Error('Diagnostics shutdown timed out')),
      CLOSE_TIMEOUT_MS,
    );
    try {
      if (!this.failure) await this.request({ op: 'close' }, 0, 0, true);
    } catch (error) {
      this.fail(error);
    } finally {
      clearTimeout(timer);
      await this.terminateWorker();
    }
  }

  private normalize(raw: unknown, source: DiagnosticSource): QueuedRecord | null {
    try {
      const key = sourceKey(source) + ':' + (source.processInstanceId ?? this.processInstanceId);
      const next = (this.sourceSequences.get(key) ?? 0) + 1;
      const record = normalizeRecord(raw, source, next);
      setBounded(this.sourceSequences, key, Math.max(next, record?.data.sourceSequence ?? 0));
      return record;
    } catch (error) {
      this.logFallback(error);
      return null;
    }
  }

  private reserve(item: QueuedRecord): boolean {
    const exceeds = () =>
      this.queuedRecords >= MAX_RECORDS || this.queuedBytes + item.bytes > MAX_QUEUE_BYTES;
    if (!exceeds()) return true;
    if (item.data.level === 'debug' && item.data.kind === 'log') return false;
    // Lifecycle and error evidence can displace queued debug logs that have not yet been sent to SQLite.
    for (const job of this.jobs) {
      if (job.command.op !== 'append' || job.complete) continue;
      const batch = job.command.records;
      for (let i = 0; i < batch.length;) {
        const candidate = batch[i];
        if (candidate.data.level !== 'debug' || candidate.data.kind !== 'log') {
          i += 1;
          continue;
        }
        batch.splice(i, 1);
        job.bytes -= candidate.bytes;
        job.records -= 1;
        this.queuedBytes -= candidate.bytes;
        this.queuedRecords -= 1;
        this.noteLoss(candidate.source, 'droppedRecords');
        if (!exceeds()) return true;
      }
    }
    return false;
  }

  private request(
    command: WorkerCommand,
    records = 0,
    bytes = 0,
    final = false,
  ): Promise<WorkerResult> {
    if (!final) {
      this.checkAvailable();
      if (this.queuedRequests >= MAX_REQUESTS)
        return Promise.reject(new Error('Diagnostics request queue is full'));
    }
    return new Promise((complete, reject) => {
      this.queuedRequests += 1;
      this.queuedRecords += records;
      this.queuedBytes += bytes;
      this.jobs.push({ command, records, bytes, complete, reject });
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.running || this.failure || this.scheduled || this.jobs.length === 0) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      const job = this.jobs.shift();
      if (!job) return;
      const id = this.nextId++;
      const timer = setTimeout(
        () => this.fail(new Error(`Diagnostics worker timed out during ${job.command.op}`)),
        REQUEST_TIMEOUT_MS,
      );
      this.running = { id, job, timer };
      const message: WorkerRequest = { id, ...job.command };
      try {
        if (!this.worker) throw new Error('Diagnostics worker is unavailable');
        this.worker.postMessage(message);
      } catch (error) {
        this.fail(error);
      }
    });
  }

  private onMessage(message: WorkerReply | Change): void {
    if ('event' in message) {
      if (message.event === 'changed') this.notifyChange();
      else this.noteError(message.error ?? 'Diagnostics maintenance failed');
      return;
    }
    const running = this.running;
    if (!running || running.id !== message.id) return;
    const { job, timer } = running;
    clearTimeout(timer);
    this.running = undefined;
    this.release(job);
    if ('error' in message) {
      const error = new Error(message.error);
      if (message.health) this.lastHealth = message.health;
      this.noteError(error);
      if (message.dropped && job.command.op === 'append') {
        // SQLite tracks the total. Retain attribution in memory without double counting it.
        for (const record of job.command.records)
          this.noteLoss(record.source, 'droppedRecords', false);
      }
      job.reject?.(error);
      if (message.fatal) this.fail(error);
    } else if (job.command.op !== message.op) {
      const error = new Error('Diagnostics worker returned an unexpected reply');
      job.reject?.(error);
      this.fail(error);
    } else {
      if (message.op === 'append') {
        this.writeError = undefined;
        if (message.changed) this.notifyChange();
      }
      job.complete?.(message);
    }
    this.schedule();
  }

  private release(job: Job): void {
    this.queuedRecords -= job.records;
    this.queuedBytes -= job.bytes;
    if (job.complete) this.queuedRequests -= 1;
  }

  private checkAvailable(): void {
    if (this.failure) throw this.failure;
    if (this.closing) throw new Error('Diagnostics collection is closed');
  }

  private fail(error: unknown): void {
    if (this.failure) return;
    this.noteError(error);
    const failure = new Error(this.writeError ?? 'Diagnostics worker failed');
    this.failure = failure;
    const abandoned = this.jobs.splice(0);
    if (this.running) {
      clearTimeout(this.running.timer);
      abandoned.push(this.running.job);
      this.running = undefined;
    }
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    for (const job of abandoned) {
      this.release(job);
      if (!job.complete && job.command.op === 'append') {
        for (const record of job.command.records) this.noteLoss(record.source, 'droppedRecords');
      }
      job.reject?.(failure);
    }
    this.notifyChange();
    void this.terminateWorker();
  }

  private terminateWorker(): Promise<number> | undefined {
    if (this.worker) {
      this.termination = this.worker.terminate().catch((error: unknown) => {
        this.logFallback(error);
        return 1;
      });
      this.worker = undefined;
    }
    return this.termination;
  }

  private noteLoss(
    source: DiagnosticSource,
    kind: 'droppedRecords' | 'rejectedRecords',
    count = true,
  ): void {
    if (count) this[kind] += 1;
    const key = sourceKey(source);
    const current = this.sourceLoss.get(key) ?? { source, droppedRecords: 0, rejectedRecords: 0 };
    setBounded(this.sourceLoss, key, { ...current, source, [kind]: current[kind] + 1 });
  }

  private noteError(error: unknown): void {
    this.writeError = scrubText(error instanceof Error ? error.message : String(error), 1024);
    this.logFallback(this.writeError);
  }

  private logFallback(error: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorAt < 30_000) return;
    this.lastErrorAt = now;
    const message = scrubText(error instanceof Error ? error.message : String(error), 1024);
    process.stderr.write(`Diagnostics collection degraded: ${message}\n`);
  }

  private initialHealth(): DiagnosticHealth {
    return {
      status: 'degraded',
      storedRecords: 0,
      storageBytes: 0,
      queuedRecords: 0,
      droppedRecords: 0,
      rejectedRecords: 0,
      oldestAt: null,
      lastReceivedAt: null,
      generation: '',
      observerEnabled: false,
      detailedUntil: null,
      capture: defaultCapture,
      sources: [],
    };
  }

  private captureHealth(reply: WorkerResult): DiagnosticHealth {
    if (reply.op !== 'health' && reply.op !== 'policy' && reply.op !== 'detail') {
      throw new Error('Invalid diagnostics health reply');
    }
    this.lastHealth = reply.result;
    return this.mergeHealth(reply.result);
  }

  private mergeHealth(health: DiagnosticHealth): DiagnosticHealth {
    const localNode =
      health.sources.find((source) => source.processInstanceId === this.processInstanceId)
        ?.nodeId ?? 'local';
    const active: DiagnosticSourceHealth[] = health.sources.map((source) =>
      this.closing || this.failure ? { ...source, status: 'unavailable' } : { ...source },
    );
    const index = new Map(active.map((source) => [sourceKey(source), source]));
    for (const loss of this.sourceLoss.values()) {
      const origin = loss.source;
      const source = index.get(sourceKey({ ...origin, nodeId: origin.nodeId ?? localNode }));
      if (source) {
        source.droppedRecords += loss.droppedRecords;
        source.rejectedRecords += loss.rejectedRecords;
      } else {
        active.push({
          sourceId: origin.sourceId,
          nodeId: origin.nodeId ?? localNode,
          processInstanceId: origin.processInstanceId ?? this.processInstanceId,
          status: this.failure || this.closing ? 'unavailable' : 'connected',
          lastReceivedAt: null,
          lastCheckpointAt: null,
          lastSourceSequence: null,
          backlog: 0,
          droppedRecords: loss.droppedRecords,
          rejectedRecords: loss.rejectedRecords,
          coverageGap: true,
          requestedCaptureLevel: health.capture.level,
        });
      }
    }
    const error = this.failure?.message ?? this.writeError ?? health.error;
    return {
      ...health,
      sources: active,
      queuedRecords: this.queuedRecords,
      droppedRecords: health.droppedRecords + this.droppedRecords,
      rejectedRecords: health.rejectedRecords + this.rejectedRecords,
      status:
        this.closing || this.droppedRecords || this.rejectedRecords || error
          ? 'degraded'
          : health.status,
      ...(error && { error }),
    };
  }

  private notifyChange(): void {
    this.changes += 1;
    this.events.emit('change');
  }

  private waitForChange(timeout: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = () => {
        clean();
        resolve();
      };
      const abort = () => {
        clean();
        reject(signal?.reason);
      };
      const timer = setTimeout(finish, timeout);
      const clean = () => {
        clearTimeout(timer);
        this.events.off('change', finish);
        signal?.removeEventListener('abort', abort);
      };
      this.events.once('change', finish);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
}

function sourceKey(source: DiagnosticSource): string {
  return JSON.stringify([source.nodeId ?? '', source.sourceId]);
}

function setBounded<T>(entries: Map<string, T>, key: string, value: T): void {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size <= MAX_TRACKED_SOURCES) return;
  const evicted = entries.keys().next().value;
  if (evicted !== undefined) entries.delete(evicted);
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
