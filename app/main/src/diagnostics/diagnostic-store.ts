import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import Database, { type Database as SqliteDatabase } from 'better-sqlite3';
import type {
  DiagnosticCapturePolicy,
  DiagnosticCaptureSettings,
  DiagnosticFilter,
  DiagnosticHealth,
  DiagnosticIngestReceipt,
  DiagnosticPage,
  DiagnosticRecord,
  DiagnosticSnapshot,
  DiagnosticSource,
  DiagnosticSourceHealth,
  DiagnosticSourceUpdate,
  DiagnosticTrace,
} from '../shared/diagnostics/types.js';
import {
  defaultCapture,
  isOpenOutcome,
  levels,
  persistedCaptureSchema,
  sequence,
  storedRecordSchema,
  type QueuedRecord,
  type StoreOptions,
} from './diagnostic-protocol.js';
import { scrubText } from './diagnostic-record.js';

const DEFAULT_PAGE = 100;
const KIB = 1024;
const MIB = 1024 * KIB;
const SOURCE_STALE_MS = 90_000;
const MAX_SOURCES = 512;

type Origin = Required<DiagnosticSource>;
type Bindings = (number | string)[];
interface Rows {
  sequence: number;
  payload: string;
}
interface ActivityRow extends Rows {
  first_observed_at: number;
  has_start: number;
}
interface ValueRow {
  value: string;
}
interface SourceRow {
  node_id: string;
  source_id: string;
  process_instance_id: string;
  status: NonNullable<DiagnosticSourceUpdate['status']>;
  last_contact_at: number;
  last_received_at: number | null;
  last_checkpoint_at: number | null;
  last_source_sequence: number | null;
  backlog: number;
  dropped_records: number;
  rejected_records: number;
  coverage_gap: 0 | 1;
  error: string | null;
  checkpoint: string | null;
}
interface Cursor {
  generation: string;
  sequence: number;
  pruned: number;
  detailPruned: number;
}
interface Range {
  after: number;
  gapReason?: 'reset' | 'expired';
}
interface Pruned {
  sequence: number;
  verbose: 0 | 1;
}
interface Summary {
  count: number;
  oldest: number | null;
  latest: number | null;
}
interface Committed {
  receipt: DiagnosticIngestReceipt;
  changed: boolean;
}

const schema = `
  CREATE TABLE IF NOT EXISTS diagnostic_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS diagnostic_records (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    process_id TEXT NOT NULL,
    source_sequence INTEGER NOT NULL,
    occurred_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    level INTEGER NOT NULL,
    component TEXT NOT NULL,
    service TEXT,
    avatar_id TEXT,
    place_id TEXT,
    activity_id TEXT,
    trace_id TEXT,
    span_id TEXT,
    workflow_id TEXT,
    task_id TEXT,
    kind TEXT NOT NULL,
    event_name TEXT,
    outcome TEXT,
    duration_ms REAL,
    classification TEXT NOT NULL,
    verbose INTEGER NOT NULL,
    payload_bytes INTEGER NOT NULL,
    payload TEXT NOT NULL,
    UNIQUE(node_id, source_id, id)
  );
  CREATE INDEX IF NOT EXISTS diagnostics_received ON diagnostic_records(received_at);
  CREATE INDEX IF NOT EXISTS diagnostics_time ON diagnostic_records(occurred_at);
  CREATE INDEX IF NOT EXISTS diagnostics_avatar ON diagnostic_records(avatar_id, sequence);
  CREATE INDEX IF NOT EXISTS diagnostics_activity ON diagnostic_records(activity_id, sequence);
  CREATE INDEX IF NOT EXISTS diagnostics_trace ON diagnostic_records(trace_id, sequence);
  CREATE INDEX IF NOT EXISTS diagnostics_source ON diagnostic_records(source_id, sequence);
  CREATE INDEX IF NOT EXISTS diagnostics_level ON diagnostic_records(level, sequence);
  CREATE INDEX IF NOT EXISTS diagnostics_verbose ON diagnostic_records(verbose, sequence);
  CREATE TABLE IF NOT EXISTS diagnostic_sources (
    node_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    process_instance_id TEXT NOT NULL,
    status TEXT NOT NULL,
    last_contact_at INTEGER NOT NULL,
    last_received_at INTEGER,
    last_checkpoint_at INTEGER,
    last_source_sequence INTEGER,
    backlog INTEGER NOT NULL DEFAULT 0,
    dropped_records INTEGER NOT NULL DEFAULT 0,
    rejected_records INTEGER NOT NULL DEFAULT 0,
    coverage_gap INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    checkpoint TEXT,
    PRIMARY KEY(node_id, source_id)
  );
`;

type InsertRecord = Omit<DiagnosticRecord, 'sequence'> & {
  sequence: number;
  levelNumber: number;
  verbose: number;
  payloadBytes: number;
  payload: string;
};

export class DiagnosticStore {
  private readonly db: SqliteDatabase;
  private readonly generation: string;
  private readonly nodeId: string;
  private readonly pageSize: number;
  private readonly walBudget: number;
  private readonly databaseBudget: number;
  private readonly options: StoreOptions;
  private high: number;
  private received: number;
  private pruned: number;
  private detailPruned: number;
  private verboseBytes: number;
  private capture: DiagnosticCapturePolicy;
  private observerEnabled = false;
  private writeError: string | undefined;
  private failedWrites = 0;

  constructor(options: StoreOptions) {
    this.options = options;
    mkdirSync(path.dirname(options.filePath), { recursive: true });
    this.db = new Database(options.filePath, { timeout: 500 });
    try {
      this.db.pragma('auto_vacuum = INCREMENTAL');
      this.db.pragma('journal_mode = WAL');
      // Acknowledged producer checkpoints survive a process or machine restart.
      this.db.pragma('synchronous = FULL');
      this.pageSize = this.pragmaNumber('page_size');
      this.walBudget = Math.min(32 * MIB, Math.floor(options.retention.maxBytes / 4));
      this.databaseBudget = options.retention.maxBytes - this.walBudget;
      this.db.pragma(
        `wal_autocheckpoint = ${Math.max(16, Math.floor(this.walBudget / (2 * this.pageSize)))}`,
      );
      this.db.pragma(`journal_size_limit = ${Math.floor(this.walBudget / 2)}`);
      this.db.function('diagnostics_lower', { deterministic: true }, (value: string) =>
        value.toLowerCase(),
      );
      this.db.exec(schema);
      this.generation = this.metadata('generation') ?? randomUUID();
      this.nodeId = this.metadata('node') ?? randomUUID();
      this.high = this.readNumber('high');
      this.received = this.readNumber('received');
      this.pruned = this.readNumber('pruned');
      this.detailPruned = this.readNumber('detailPruned');
      const serialized = this.metadata('capture');
      this.capture = serialized
        ? persistedCaptureSchema.parse(JSON.parse(serialized))
        : defaultCapture;
      this.verboseBytes =
        this.db
          .prepare<[], { bytes: number }>(
            'SELECT COALESCE(SUM(payload_bytes), 0) AS bytes FROM diagnostic_records WHERE verbose = 1',
          )
          .get()?.bytes ?? 0;
      this.db.transaction(() => {
        this.setMetadata('generation', this.generation);
        this.setMetadata('node', this.nodeId);
      })();
      this.maintain();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  append(
    records: QueuedRecord[],
    source: DiagnosticSource | undefined,
    checkpoint: string | undefined,
    rejected: number,
  ): Committed {
    const changedByRetention = this.maintain(
      records.reduce((bytes, record) => bytes + record.bytes, 0),
    );
    const insert = this.db.prepare<InsertRecord>(`
      INSERT INTO diagnostic_records (
        sequence, id, node_id, source_id, process_id, source_sequence, occurred_at, received_at,
        level, component, service, avatar_id, place_id, activity_id, trace_id, span_id, workflow_id,
        task_id, kind, event_name, outcome, duration_ms, classification, verbose, payload_bytes, payload
      ) VALUES (
        @sequence, @id, @nodeId, @sourceId, @processInstanceId, @sourceSequence, @occurredAt, @receivedAt,
        @levelNumber, @component, @service, @avatarId, @placeId, @activityId, @traceId, @spanId, @workflowId,
        @taskId, @kind, @eventName, @outcome, @durationMs, @classification, @verbose, @payloadBytes, @payload
      ) ON CONFLICT(node_id, source_id, id) DO NOTHING
    `);
    const receipt: DiagnosticIngestReceipt = {
      accepted: 0,
      duplicates: 0,
      rejected,
      filtered: 0,
      checkpoint: null,
    };
    const contactAt = Date.now();
    const receivedAt = Math.max(this.received, contactAt);
    let high = this.high;
    let verboseBytes = this.verboseBytes;
    this.db.transaction(() => {
      for (const item of records) {
        const origin = this.origin(item.source);
        const current = item.data;
        const captureLevel = this.requestedLevel(
          origin.sourceId,
          current.component,
          current.avatarId,
        );
        if (
          (current.kind !== 'source-health' &&
            (captureLevel === 'off' ||
              (levels.indexOf(current.level) < levels.indexOf(captureLevel) &&
                !(
                  current.level === 'debug' &&
                  this.capture.detailedUntil &&
                  this.capture.detailedUntil > contactAt
                )))) ||
          (current.classification === 'detail' && !this.capture.includeContent)
        ) {
          receipt.filtered += 1;
          this.noteSource(origin, contactAt, { lastSourceSequence: current.sourceSequence });
          continue;
        }
        const content = this.capture.includeContent ? item.content : undefined;
        const record: Omit<DiagnosticRecord, 'sequence'> = {
          ...current,
          ...origin,
          occurredAt: current.occurredAt ?? receivedAt,
          receivedAt,
          ...(content && {
            attributes: { ...current.attributes, ...content },
            classification: 'detail',
          }),
        };
        const payload = JSON.stringify(record);
        const payloadBytes = Buffer.byteLength(payload);
        const verbose = record.level === 'debug' || record.classification === 'detail';
        const result = insert.run({
          ...record,
          sequence: high + 1,
          levelNumber: levels.indexOf(record.level),
          verbose: Number(verbose),
          payloadBytes,
          payload,
        });
        if (result.changes === 0) {
          receipt.duplicates += 1;
          this.noteSource(origin, contactAt, { lastSourceSequence: record.sourceSequence });
          continue;
        }
        high += 1;
        receipt.accepted += 1;
        if (verbose) verboseBytes += payloadBytes;
        this.noteSource(origin, contactAt, {
          lastReceivedAt: receivedAt,
          lastSourceSequence: record.sourceSequence,
        });
      }
      if (source) {
        const origin = this.origin(source);
        this.noteSource(origin, contactAt, { rejectedRecords: rejected, checkpoint });
        receipt.checkpoint = this.sourceCheckpoint(origin);
      }
      if (high !== this.high) {
        this.setMetadata('received', String(receivedAt));
        this.setMetadata('high', String(high));
      }
    })();
    this.high = high;
    if (receipt.accepted) this.received = receivedAt;
    this.verboseBytes = verboseBytes;
    this.writeError = undefined;
    // Keep the acknowledgement truthful if the durable write succeeded and retention subsequently fails.
    let changed = changedByRetention || receipt.accepted > 0;
    try {
      changed = this.maintain() || changed;
    } catch (error) {
      this.recordWriteFailure(error, 0);
    }
    return { receipt, changed };
  }

  query(filter: DiagnosticFilter, value?: string, lookup?: string): DiagnosticPage {
    const range = this.range(value, filter.after);
    const bindings: Bindings = [range.after, this.high];
    const where = this.conditions(filter, bindings, lookup);
    const limit = filter.limit ?? DEFAULT_PAGE;
    const rows = this.readRows(where, bindings, 'ASC', limit + 1);
    const selected = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const cursor = this.cursor(hasMore ? (selected.at(-1)?.sequence ?? range.after) : this.high);
    return {
      records: selected.map(recordFromRow),
      cursor,
      gap: Boolean(range.gapReason),
      ...(range.gapReason && {
        gapReason: range.gapReason,
        resumeCursor: this.cursor(range.after),
      }),
      generation: this.generation,
      hasMore,
    };
  }

  snapshot(filter: DiagnosticFilter): DiagnosticSnapshot {
    const bindings: Bindings = [Math.min(filter.after ?? 0, this.high), this.high];
    const where = this.conditions(filter, bindings);
    const limit = filter.limit ?? DEFAULT_PAGE;
    const rows = this.readRows(where, bindings, 'DESC', limit + 1);
    // Resolve the latest lifecycle record under the same visibility scope as the log query.
    // Log volume cannot hide an activity that started before the recent records page.
    const projects = this.db
      .prepare<Bindings, ActivityRow>(
        `
      WITH matching AS (
        SELECT activity_id, node_id, MAX(sequence) AS latest, MIN(received_at) AS first_observed_at,
          MAX(CASE WHEN outcome IN ('accepted', 'queued', 'started') THEN 1 ELSE 0 END) AS has_start
        FROM diagnostic_records WHERE ${where} AND activity_id IS NOT NULL AND kind = 'activity'
        GROUP BY node_id, activity_id
      )
      SELECT r.sequence, r.payload, m.first_observed_at, m.has_start
      FROM matching m JOIN diagnostic_records r ON r.sequence = m.latest
      ORDER BY CASE WHEN r.outcome IN ('accepted', 'queued', 'started', 'waiting') THEN 0 ELSE 1 END,
        r.sequence DESC LIMIT ?
    `,
      )
      .all(...bindings, limit + 1);
    const activities = projects.slice(0, limit).flatMap((row) => {
      const latest = recordFromRow(row);
      if (!latest.activityId) return [];
      const active = isOpenOutcome(latest.outcome);
      return [
        {
          id: latest.activityId,
          latest,
          firstObservedAt: row.first_observed_at,
          hasObservedStart: row.has_start !== 0,
          active,
          incomplete:
            active ||
            row.has_start === 0 ||
            latest.outcome === 'unknown' ||
            latest.outcome === 'interrupted',
        },
      ];
    });
    return {
      records: rows.slice(0, limit).reverse().map(recordFromRow),
      cursor: this.cursor(this.high),
      gap: false,
      generation: this.generation,
      hasMore: rows.length > limit,
      activities,
      hasMoreActivities: projects.length > limit,
      health: this.health(),
    };
  }

  trace(lookup: string, filter: DiagnosticFilter, cursor?: string): DiagnosticTrace {
    const page = this.query(filter, cursor, lookup);
    const bindings: Bindings = [0, this.high];
    const where = this.conditions(filter, bindings, lookup);
    const incomplete = this.db
      .prepare<Bindings, { value: number }>(
        `
      SELECT 1 AS value FROM diagnostic_records WHERE ${where} AND kind IN ('activity', 'span')
      GROUP BY node_id, kind, CASE kind WHEN 'activity' THEN activity_id ELSE span_id END
      HAVING COUNT(CASE WHEN outcome IN ('accepted', 'queued', 'started') OR (kind = 'span' AND duration_ms IS NOT NULL) THEN 1 END) = 0
        OR COUNT(CASE WHEN outcome IN ('succeeded', 'failed', 'cancelled', 'busy', 'timeout') THEN 1 END) = 0
      LIMIT 1
    `,
      )
      .get(...bindings);
    return { ...page, incomplete: page.gap || !page.records.length || Boolean(incomplete) };
  }

  health(): DiagnosticHealth {
    const counts = this.db
      .prepare<[], Summary>(
        `
      SELECT COUNT(*) AS count, MIN(received_at) AS oldest, MAX(received_at) AS latest FROM diagnostic_records
    `,
      )
      .get();
    const now = Date.now();
    const sources = this.db
      .prepare<[], SourceRow>('SELECT * FROM diagnostic_sources ORDER BY last_contact_at DESC')
      .all()
      .map<DiagnosticSourceHealth>((row) => ({
        sourceId: row.source_id,
        nodeId: row.node_id,
        processInstanceId: row.process_instance_id,
        status:
          row.status === 'connected' && now - row.last_contact_at > SOURCE_STALE_MS
            ? 'stale'
            : row.status,
        lastReceivedAt: row.last_received_at,
        lastCheckpointAt: row.last_checkpoint_at,
        lastSourceSequence: row.last_source_sequence,
        backlog: row.backlog,
        droppedRecords: row.dropped_records,
        rejectedRecords: row.rejected_records,
        coverageGap: row.coverage_gap === 1,
        ...(row.error && { error: row.error }),
        requestedCaptureLevel: this.requestedLevel(row.source_id),
      }));
    const droppedRecords = sources.reduce(
      (count, source) => count + source.droppedRecords,
      this.failedWrites,
    );
    const rejectedRecords = sources.reduce((count, source) => count + source.rejectedRecords, 0);
    const detailedUntil =
      this.capture.detailedUntil && this.capture.detailedUntil > now
        ? this.capture.detailedUntil
        : null;
    return {
      status:
        droppedRecords ||
        rejectedRecords ||
        this.writeError ||
        sources.some((s) => s.coverageGap || s.status === 'unavailable' || s.status === 'stale')
          ? 'degraded'
          : 'ready',
      storedRecords: counts?.count ?? 0,
      storageBytes:
        fileSize(this.options.filePath) +
        fileSize(`${this.options.filePath}-wal`) +
        fileSize(`${this.options.filePath}-shm`),
      queuedRecords: 0,
      droppedRecords,
      rejectedRecords,
      oldestAt: counts?.oldest ?? null,
      lastReceivedAt: counts?.latest ?? null,
      generation: this.generation,
      detailedUntil,
      observerEnabled: this.observerEnabled,
      capture: { ...this.capture, detailedUntil },
      sources,
      ...(this.writeError && { error: this.writeError }),
    };
  }

  setCapturePolicy(settings: DiagnosticCaptureSettings): DiagnosticHealth {
    return this.saveCapture({ ...this.capture, ...settings, version: this.capture.version + 1 });
  }

  setDetailedCapture(minutes: number): DiagnosticHealth {
    const detailedUntil = minutes > 0 ? Date.now() + Math.round(minutes * 60_000) : null;
    return this.saveCapture({ ...this.capture, detailedUntil, version: this.capture.version + 1 });
  }

  setObserverEnabled(enabled: boolean): void {
    this.observerEnabled = enabled;
  }

  reportSource(source: DiagnosticSource, update: DiagnosticSourceUpdate): void {
    this.noteSource(this.origin(source), Date.now(), update);
  }

  sourceCheckpoint(source: DiagnosticSource): string | null {
    const origin = this.origin(source);
    return (
      this.db
        .prepare<[string, string], { checkpoint: string | null }>(
          'SELECT checkpoint FROM diagnostic_sources WHERE node_id = ? AND source_id = ?',
        )
        .get(origin.nodeId, origin.sourceId)?.checkpoint ?? null
    );
  }

  recordWriteFailure(error: unknown, dropped: number): void {
    this.failedWrites += dropped;
    this.writeError = scrubText(error instanceof Error ? error.message : String(error), 1024);
  }

  maintain(incomingBytes = 0): boolean {
    const { maxAgeMs, debugMaxAgeMs, debugMaxBytes } = this.options.retention;
    const now = Date.now();
    let changed = false;
    // Keep an allocation margin for a batch and SQLite index page splits.
    const target = Math.floor(
      Math.min(this.databaseBudget * 0.85, this.databaseBudget - incomingBytes * 1.5 - 32 * KIB),
    );
    for (let i = 0; i < 16; i += 1) {
      const old = this.prune('received_at < ? OR (verbose = 1 AND received_at < ?)', [
        now - maxAgeMs,
        now - debugMaxAgeMs,
      ]);
      const largeDetail = this.verboseBytes > debugMaxBytes ? this.prune('verbose = 1', []) : 0;
      const allocated =
        (this.pragmaNumber('page_count') - this.pragmaNumber('freelist_count')) * this.pageSize;
      const tooLarge = allocated > target ? this.prune('1', []) : 0;
      if (!old && !largeDetail && !tooLarge) break;
      changed = true;
    }
    const freePages = this.pragmaNumber('freelist_count');
    const pageCount = this.pragmaNumber('page_count');
    if (freePages && (pageCount * this.pageSize > target || changed)) {
      this.db.pragma(`incremental_vacuum(${Math.min(4096, freePages)})`);
    }
    this.db.pragma(`max_page_count = ${Math.floor(this.databaseBudget / this.pageSize)}`);
    if (fileSize(`${this.options.filePath}-wal`) > this.walBudget / 2) {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    }
    return changed;
  }

  close(): void {
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      this.db.close();
    }
  }

  private prune(where: string, bindings: Bindings): number {
    const rows = this.db
      .prepare<Bindings, Pruned & { payload_bytes: number }>(
        `
      SELECT sequence, verbose, payload_bytes FROM diagnostic_records WHERE ${where} ORDER BY sequence ASC LIMIT 128
    `,
      )
      .all(...bindings);
    if (rows.length === 0) return 0;
    let pruned = this.pruned;
    let detailPruned = this.detailPruned;
    let bytes = this.verboseBytes;
    this.db.transaction(() => {
      const remove = this.db.prepare<[number]>('DELETE FROM diagnostic_records WHERE sequence = ?');
      for (const row of rows) {
        remove.run(row.sequence);
        if (row.verbose) {
          detailPruned = Math.max(detailPruned, row.sequence);
          bytes -= row.payload_bytes;
        } else {
          pruned = Math.max(pruned, row.sequence);
        }
      }
      this.setMetadata('pruned', String(pruned));
      this.setMetadata('detailPruned', String(detailPruned));
    })();
    this.pruned = pruned;
    this.detailPruned = detailPruned;
    this.verboseBytes = bytes;
    return rows.length;
  }

  private requestedLevel(
    sourceId: string,
    component?: string,
    avatarId?: string,
  ): DiagnosticCaptureSettings['level'] {
    let level = this.capture.level;
    let specificity = 0;
    for (const rule of this.capture.overrides) {
      if (
        (rule.sourceId && rule.sourceId !== sourceId) ||
        (rule.component && rule.component !== component) ||
        (rule.avatarId && rule.avatarId !== avatarId)
      )
        continue;
      const matches =
        Number(Boolean(rule.sourceId)) +
        Number(Boolean(rule.component)) +
        Number(Boolean(rule.avatarId));
      if (matches < specificity) continue;
      specificity = matches;
      level = rule.level;
    }
    return level;
  }

  private saveCapture(policy: DiagnosticCapturePolicy): DiagnosticHealth {
    this.setMetadata('capture', JSON.stringify(policy));
    this.capture = policy;
    return this.health();
  }

  private origin(source: DiagnosticSource): Origin {
    return {
      sourceId: source.sourceId,
      nodeId: source.nodeId ?? this.nodeId,
      processInstanceId: source.processInstanceId ?? this.options.processInstanceId,
    };
  }

  private noteSource(
    origin: Origin,
    at: number,
    update: DiagnosticSourceUpdate & {
      checkpoint?: string;
      lastReceivedAt?: number;
      lastSourceSequence?: number;
    },
  ): void {
    this.db
      .prepare<(string | number | null)[]>(
        `
      INSERT INTO diagnostic_sources (
        node_id, source_id, process_instance_id, status, last_contact_at, last_received_at, last_checkpoint_at,
        last_source_sequence, backlog, dropped_records, rejected_records, coverage_gap, error, checkpoint
      ) VALUES (?, ?, ?, COALESCE(?, 'connected'), ?, ?, ?, ?, COALESCE(?, 0), ?, ?, COALESCE(?, 0), ?, ?)
      ON CONFLICT(node_id, source_id) DO UPDATE SET
        process_instance_id = excluded.process_instance_id,
        status = COALESCE(?, 'connected'),
        last_contact_at = excluded.last_contact_at,
        last_received_at = COALESCE(excluded.last_received_at, last_received_at),
        last_checkpoint_at = COALESCE(excluded.last_checkpoint_at, last_checkpoint_at),
        last_source_sequence = CASE WHEN process_instance_id != excluded.process_instance_id
            THEN excluded.last_source_sequence ELSE
            COALESCE(MAX(last_source_sequence, excluded.last_source_sequence), last_source_sequence, excluded.last_source_sequence) END,
        backlog = COALESCE(?, backlog),
        dropped_records = MIN(dropped_records + excluded.dropped_records, 9007199254740991),
        rejected_records = MIN(rejected_records + excluded.rejected_records, 9007199254740991),
        coverage_gap = COALESCE(?, coverage_gap),
        error = excluded.error,
        checkpoint = COALESCE(excluded.checkpoint, checkpoint)
    `,
      )
      .run(
        origin.nodeId,
        origin.sourceId,
        origin.processInstanceId,
        update.status ?? null,
        at,
        update.lastReceivedAt ?? null,
        update.checkpoint !== undefined ? at : null,
        update.lastSourceSequence ?? null,
        update.backlog ?? null,
        update.droppedRecords ?? 0,
        update.rejectedRecords ?? 0,
        update.coverageGap !== undefined ? Number(update.coverageGap) : null,
        update.error ? scrubText(update.error, 1024) : null,
        update.checkpoint ?? null,
        update.status ?? null,
        update.backlog ?? null,
        update.coverageGap !== undefined ? Number(update.coverageGap) : null,
      );
    this.db
      .prepare<[number]>(
        `
      DELETE FROM diagnostic_sources WHERE rowid IN (
        SELECT rowid FROM diagnostic_sources ORDER BY last_contact_at DESC, rowid DESC LIMIT -1 OFFSET ?
      )
    `,
      )
      .run(MAX_SOURCES);
  }

  private conditions(filter: DiagnosticFilter, bindings: Bindings, lookup?: string): string {
    const where = ['sequence > ?', 'sequence <= ?'];
    const equal = (value: string | undefined, column: string) => {
      if (value === undefined) return;
      where.push(`${column} = ?`);
      bindings.push(value);
    };
    const range = (value: number | undefined, condition: string) => {
      if (value === undefined) return;
      where.push(condition);
      bindings.push(value);
    };
    equal(filter.recordId, 'id');
    equal(filter.avatarId, 'avatar_id');
    equal(filter.placeId, 'place_id');
    equal(filter.nodeId, 'node_id');
    equal(filter.sourceId, 'source_id');
    equal(filter.processInstanceId, 'process_id');
    equal(filter.service, 'service');
    equal(filter.component, 'component');
    equal(filter.kind, 'kind');
    equal(filter.eventName, 'event_name');
    equal(filter.activityId, 'activity_id');
    equal(filter.traceId, 'trace_id');
    equal(filter.workflowId, 'workflow_id');
    equal(filter.taskId, 'task_id');
    equal(filter.outcome, 'outcome');
    equal(filter.classification, 'classification');
    range(filter.afterTime, 'occurred_at >= ?');
    range(filter.before, 'occurred_at <= ?');
    range(filter.beforeSequence, 'sequence < ?');
    range(filter.minDurationMs, 'duration_ms >= ?');
    if (filter.level) range(levels.indexOf(filter.level), 'level >= ?');
    if (filter.problems)
      where.push("(level >= 2 OR outcome IN ('failed', 'timeout', 'interrupted'))");
    if (filter.search?.trim()) {
      where.push(
        "INSTR(diagnostics_lower(json_extract(payload, '$.message') || ' ' || component), ?) > 0",
      );
      bindings.push(filter.search.trim().toLowerCase());
    }
    if (lookup) {
      where.push('(trace_id = ? OR activity_id = ?)');
      bindings.push(lookup, lookup);
    }
    return where.join(' AND ');
  }

  private readRows(
    where: string,
    bindings: Bindings,
    order: 'ASC' | 'DESC',
    limit: number,
  ): Rows[] {
    return this.db
      .prepare<Bindings, Rows>(
        `
      SELECT sequence, payload FROM diagnostic_records WHERE ${where} ORDER BY sequence ${order} LIMIT ?
    `,
      )
      .all(...bindings, limit);
  }

  private range(value: string | undefined, after = 0): Range {
    if (value === undefined) return { after: Math.min(after, this.high) };
    const cursor = parseCursor(value);
    if (
      cursor.generation !== this.generation ||
      cursor.sequence > this.high ||
      cursor.pruned > this.pruned ||
      cursor.detailPruned > this.detailPruned
    ) {
      return { after: 0, gapReason: 'reset' };
    }
    if (
      (cursor.sequence < this.pruned && cursor.pruned < this.pruned) ||
      (cursor.sequence < this.detailPruned && cursor.detailPruned < this.detailPruned)
    ) {
      // Acknowledging a gap must keep any surviving records after the client's last safe sequence replayable.
      return { after: cursor.sequence, gapReason: 'expired' };
    }
    return { after: Math.min(this.high, Math.max(cursor.sequence, after)) };
  }

  private cursor(sequenceValue: number): string {
    return `${this.generation}:${sequenceValue}:${this.pruned}:${this.detailPruned}`;
  }

  private metadata(key: string): string | undefined {
    return this.db
      .prepare<[string], ValueRow>('SELECT value FROM diagnostic_metadata WHERE key = ?')
      .get(key)?.value;
  }

  private setMetadata(key: string, value: string): void {
    this.db
      .prepare<[string, string]>(
        `
      INSERT INTO diagnostic_metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `,
      )
      .run(key, value);
  }

  private readNumber(key: string): number {
    return sequence.parse(Number(this.metadata(key) ?? 0));
  }

  private pragmaNumber(pragma: string): number {
    const value: unknown = this.db.pragma(pragma, { simple: true });
    return sequence.parse(value);
  }
}

function parseCursor(value: string): Cursor {
  const [generation, high, pruned, detailPruned] = value.split(':');
  if (!generation || high === undefined) throw new Error('Invalid diagnostics cursor');
  return {
    generation,
    sequence: sequence.parse(Number(high)),
    pruned: sequence.parse(Number(pruned ?? 0)),
    detailPruned: sequence.parse(Number(detailPruned ?? 0)),
  };
}

function recordFromRow(row: Rows): DiagnosticRecord {
  return { ...storedRecordSchema.parse(JSON.parse(row.payload)), sequence: row.sequence };
}

function fileSize(filename: string): number {
  return statSync(filename, { throwIfNoEntry: false })?.size ?? 0;
}
