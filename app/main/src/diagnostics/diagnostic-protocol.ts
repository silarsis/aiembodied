import { z } from 'zod';
import type {
  DiagnosticCapturePolicy,
  DiagnosticHealth,
  DiagnosticIngestReceipt,
  DiagnosticPage,
  DiagnosticRecord,
  DiagnosticSnapshot,
  DiagnosticTrace,
} from '../shared/diagnostics/types.js';

export const MAX_RECORD_BYTES = 64 * 1024;
export const MAX_PAGE = 500;
export const MAX_BATCH_RECORDS = 64;
export const DAY_MS = 24 * 60 * 60 * 1000;

const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
export const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.number().int().min(-8_640_000_000_000_000).max(8_640_000_000_000_000);
const duration = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const levels = ['debug', 'info', 'warn', 'error'] as const;
const level = z.enum(levels);
const captureLevel = z.enum([...levels, 'off']);
const kind = z.enum(['log', 'activity', 'span', 'source-health']);
const outcome = z.enum([
  'accepted',
  'queued',
  'started',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
  'timeout',
  'busy',
  'interrupted',
  'unknown',
]);
const classification = z.enum(['metadata', 'detail']);
const sourceStatus = z.enum(['connected', 'unavailable', 'unsupported']);
const captureOverride = z
  .strictObject({
    level: captureLevel,
    sourceId: identifier.optional(),
    component: identifier.optional(),
    avatarId: identifier.optional(),
  })
  .refine((rule) => Boolean(rule.sourceId || rule.component || rule.avatarId), {
    message: 'Capture overrides require a source, component or agent',
  });

export const originSchema = z.strictObject({
  sourceId: identifier,
  nodeId: identifier.optional(),
  processInstanceId: identifier.optional(),
});
export const sourceUpdateSchema = z.strictObject({
  status: sourceStatus.optional(),
  backlog: sequence.optional(),
  droppedRecords: sequence.optional(),
  rejectedRecords: sequence.optional(),
  coverageGap: z.boolean().optional(),
  error: z.string().max(16_384).optional(),
});
export const checkpointSchema = z.string().min(1).max(4096);
export const captureSchema = z.strictObject({
  level: captureLevel,
  overrides: z.array(captureOverride).max(64),
  includeContent: z.boolean(),
});
export const persistedCaptureSchema = captureSchema.extend({
  version: sequence,
  detailedUntil: timestamp.nullable(),
});
export const defaultCapture: DiagnosticCapturePolicy = {
  level: 'info',
  overrides: [],
  includeContent: false,
  version: 1,
  detailedUntil: null,
};

export const filterSchema = z.strictObject({
  after: sequence.optional(),
  afterTime: timestamp.optional(),
  before: timestamp.optional(),
  beforeSequence: sequence.optional(),
  recordId: identifier.optional(),
  avatarId: identifier.optional(),
  placeId: identifier.optional(),
  nodeId: identifier.optional(),
  sourceId: identifier.optional(),
  processInstanceId: identifier.optional(),
  service: identifier.optional(),
  component: identifier.optional(),
  kind: kind.optional(),
  eventName: identifier.optional(),
  level: level.optional(),
  activityId: identifier.optional(),
  traceId: identifier.optional(),
  workflowId: identifier.optional(),
  taskId: identifier.optional(),
  classification: classification.optional(),
  outcome: outcome.optional(),
  problems: z.boolean().optional(),
  minDurationMs: duration.optional(),
  search: z.string().max(256).optional(),
  limit: z.number().int().min(1).max(MAX_PAGE).optional(),
});
export const lookupSchema = identifier;
export const cursorSchema = z
  .string()
  .max(180)
  .regex(/^[^:]+:\d+(?::\d+:\d+)?$/);

export const recordFields = z.object({
  schemaVersion: z.literal(1),
  id: identifier,
  sourceSequence: sequence,
  occurredAt: timestamp.optional(),
  kind,
  level,
  component: identifier,
  service: identifier.optional(),
  eventName: identifier.optional(),
  message: z.string().max(20_000),
  outcome: outcome.optional(),
  durationMs: duration.optional(),
  activityId: identifier.optional(),
  traceId: identifier.optional(),
  spanId: identifier.optional(),
  parentSpanId: identifier.optional(),
  avatarId: identifier.optional(),
  placeId: identifier.optional(),
  workflowId: identifier.optional(),
  workflowRunId: identifier.optional(),
  workflowActivityId: identifier.optional(),
  workflowAttempt: sequence.optional(),
  requestId: identifier.optional(),
  taskId: identifier.optional(),
  transactionId: identifier.optional(),
  eventId: identifier.optional(),
  classification,
  attributes: z.record(z.string(), z.unknown()),
  truncated: z.literal(true).optional(),
});
export const storedRecordSchema = recordFields.extend({
  sourceId: identifier,
  nodeId: identifier,
  processInstanceId: identifier,
  occurredAt: timestamp,
  receivedAt: timestamp,
});

export const storeOptionsSchema = z.strictObject({
  filePath: z.string().min(1),
  processInstanceId: identifier,
  retention: z
    .strictObject({
      maxAgeMs: sequence.min(1).default(14 * DAY_MS),
      debugMaxAgeMs: sequence.min(1).default(DAY_MS),
      maxBytes: sequence.min(1024 * 1024).default(1024 * 1024 * 1024),
      debugMaxBytes: sequence.min(1).default(256 * 1024 * 1024),
    })
    .prefault({}),
});
export type StoreOptions = z.infer<typeof storeOptionsSchema>;
export type StoreConfiguration = z.input<typeof storeOptionsSchema>;

type Origin = z.infer<typeof originSchema>;
type Filters = z.infer<typeof filterSchema>;
type RecordData = z.infer<typeof recordFields>;
type CaptureSettings = z.infer<typeof captureSchema>;
type SourceUpdate = z.infer<typeof sourceUpdateSchema>;

export interface QueuedRecord {
  data: RecordData;
  source: Origin;
  content?: Record<string, unknown>;
  bytes: number;
}

export type WorkerCommand =
  | {
      op: 'append';
      records: QueuedRecord[];
      source?: Origin;
      checkpoint?: string;
      rejected: number;
    }
  | { op: 'query'; filter: Filters; cursor?: string }
  | { op: 'snapshot'; filter: Filters }
  | { op: 'trace'; lookup: string; filter: Filters; cursor?: string }
  | { op: 'health' }
  | { op: 'policy'; settings: CaptureSettings }
  | { op: 'detail'; minutes: number }
  | { op: 'observer'; enabled: boolean }
  | { op: 'source'; source: Origin; update: SourceUpdate }
  | { op: 'checkpoint'; source: Origin }
  | { op: 'close' };

export type WorkerRequest = WorkerCommand & { id: number };
export type WorkerResult =
  | { op: 'append'; result: DiagnosticIngestReceipt; changed: boolean }
  | { op: 'query'; result: DiagnosticPage }
  | { op: 'snapshot'; result: DiagnosticSnapshot }
  | { op: 'trace'; result: DiagnosticTrace }
  | { op: 'health' | 'policy' | 'detail'; result: DiagnosticHealth }
  | { op: 'checkpoint'; result: string | null }
  | { op: 'observer' | 'source' | 'close'; result: true };
export type WorkerReply =
  | (WorkerResult & { id: number })
  | { id: number; error: string; fatal: boolean; dropped: number; health?: DiagnosticHealth };

export function isOpenOutcome(outcome: DiagnosticRecord['outcome']): boolean {
  return (
    outcome === 'accepted' || outcome === 'queued' || outcome === 'started' || outcome === 'waiting'
  );
}
