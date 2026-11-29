type DiagnosticLevel = 'debug' | 'info' | 'warn' | 'error';

type DiagnosticKind = 'log' | 'activity' | 'span' | 'source-health';

type DiagnosticOutcome =
  | 'accepted'
  | 'queued'
  | 'started'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timeout'
  | 'busy'
  | 'interrupted'
  | 'unknown';

export interface DiagnosticSource {
  sourceId: string;
  nodeId?: string;
  processInstanceId?: string;
}

export interface DiagnosticRecord {
  schemaVersion: 1;
  id: string;
  sourceId: string;
  sourceSequence: number;
  sequence: number;
  nodeId: string;
  processInstanceId: string;
  occurredAt: number;
  receivedAt: number;
  kind: DiagnosticKind;
  level: DiagnosticLevel;
  component: string;
  service?: string;
  eventName?: string;
  message: string;
  outcome?: DiagnosticOutcome;
  durationMs?: number;
  activityId?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  avatarId?: string;
  placeId?: string;
  workflowId?: string;
  workflowRunId?: string;
  workflowActivityId?: string;
  workflowAttempt?: number;
  requestId?: string;
  taskId?: string;
  transactionId?: string;
  eventId?: string;
  classification: 'metadata' | 'detail';
  attributes: Record<string, unknown>;
  truncated?: boolean;
}

export interface DiagnosticFilter {
  after?: number;
  afterTime?: number;
  before?: number;
  beforeSequence?: number;
  recordId?: string;
  avatarId?: string;
  placeId?: string;
  nodeId?: string;
  sourceId?: string;
  processInstanceId?: string;
  service?: string;
  component?: string;
  kind?: DiagnosticKind;
  eventName?: string;
  level?: DiagnosticLevel;
  activityId?: string;
  traceId?: string;
  workflowId?: string;
  taskId?: string;
  classification?: DiagnosticRecord['classification'];
  outcome?: DiagnosticOutcome;
  problems?: boolean;
  minDurationMs?: number;
  search?: string;
  limit?: number;
}

export interface DiagnosticPage {
  records: DiagnosticRecord[];
  cursor: string;
  gap: boolean;
  gapReason?: 'expired' | 'reset';
  resumeCursor?: string;
  generation: string;
  hasMore: boolean;
}

export interface DiagnosticActivity {
  id: string;
  latest: DiagnosticRecord;
  firstObservedAt: number;
  hasObservedStart: boolean;
  active: boolean;
  incomplete: boolean;
}

export interface DiagnosticSnapshot extends DiagnosticPage {
  activities: DiagnosticActivity[];
  hasMoreActivities: boolean;
  health: DiagnosticHealth;
}

export interface DiagnosticTrace extends DiagnosticPage {
  incomplete: boolean;
}

interface DiagnosticCaptureOverride {
  level: DiagnosticLevel | 'off';
  sourceId?: string;
  component?: string;
  avatarId?: string;
}

export interface DiagnosticCaptureSettings {
  level: DiagnosticLevel | 'off';
  overrides: DiagnosticCaptureOverride[];
  includeContent: boolean;
}

export interface DiagnosticCapturePolicy extends DiagnosticCaptureSettings {
  version: number;
  detailedUntil: number | null;
}

export interface DiagnosticSourceUpdate {
  status?: 'connected' | 'unavailable' | 'unsupported';
  backlog?: number;
  droppedRecords?: number;
  rejectedRecords?: number;
  coverageGap?: boolean;
  error?: string;
}

export interface DiagnosticSourceHealth {
  sourceId: string;
  nodeId: string;
  processInstanceId: string;
  status: NonNullable<DiagnosticSourceUpdate['status']> | 'stale';
  lastReceivedAt: number | null;
  lastCheckpointAt: number | null;
  lastSourceSequence: number | null;
  backlog: number;
  droppedRecords: number;
  rejectedRecords: number;
  coverageGap: boolean;
  error?: string;
  requestedCaptureLevel: DiagnosticCaptureSettings['level'];
}

export interface DiagnosticIngestReceipt {
  accepted: number;
  duplicates: number;
  rejected: number;
  filtered: number;
  checkpoint: string | null;
}

export interface DiagnosticHealth {
  status: 'ready' | 'degraded';
  storedRecords: number;
  storageBytes: number;
  queuedRecords: number;
  droppedRecords: number;
  rejectedRecords: number;
  oldestAt: number | null;
  lastReceivedAt: number | null;
  generation: string;
  detailedUntil: number | null;
  observerEnabled: boolean;
  capture: DiagnosticCapturePolicy;
  sources: DiagnosticSourceHealth[];
  error?: string;
}

export type DiagnosticFrame =
  | { type: 'records'; records: DiagnosticRecord[]; cursor: string }
  | { type: 'progress'; cursor: string; at: number }
  | { type: 'gap'; cursor: string; reason: 'expired' | 'reset' };

export interface DiagnosticsBridge {
  query(filter?: DiagnosticFilter, cursor?: string): Promise<DiagnosticPage>;
  snapshot(filter?: DiagnosticFilter): Promise<DiagnosticSnapshot>;
  trace(id: string, limit?: number, cursor?: string): Promise<DiagnosticTrace>;
  watch(filter: DiagnosticFilter, cursor?: string, timeoutMs?: number): Promise<DiagnosticFrame>;
  health(): Promise<DiagnosticHealth>;
  setCapturePolicy(settings: DiagnosticCaptureSettings): Promise<DiagnosticHealth>;
  setDetailedCapture(minutes: number): Promise<DiagnosticHealth>;
}
