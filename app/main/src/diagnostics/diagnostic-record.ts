import { randomUUID } from 'node:crypto';
import type { DiagnosticSource } from '../shared/diagnostics/types.js';
import { MAX_RECORD_BYTES, recordFields, type QueuedRecord } from './diagnostic-protocol.js';

const SECRET_KEY =
  /(?:access.?token|refresh.?token|id.?token|bearer|secret|authorization|password|passwd|api.?key|cookie|private.?key|credential|session.?token|^token$)/i;
const CONTENT_KEY =
  /^(?:content|body|input|output|data|arguments|args|result|payload|response|request|transcript|prompt|messages|completion|toolArguments|toolResult|audio|image)$/i;
const SECRET_VALUE =
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]+)\b/gi;
const SECRET_ASSIGNMENT =
  /(["']?(?:authorization|set-cookie|cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[^\s,;]+|[^\s,;]+)/gi;
const SECRET_URL = /(https?:\/\/[^/:\s]+:)[^/@\s]+(@)/gi;
const PEM = /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g;
const MAX_FIELDS = 160;
const NON_ATTRIBUTES = new Set([
  'schemaVersion',
  'id',
  'recordId',
  'sequence',
  'sourceId',
  'sourceSequence',
  'processInstanceId',
  'nodeId',
  'occurredAt',
  'receivedAt',
  'timestamp',
  'kind',
  'level',
  'component',
  'from',
  'service',
  'eventName',
  'message',
  'outcome',
  'durationMs',
  'activityId',
  'traceId',
  'spanId',
  'parentSpanId',
  'avatarId',
  'placeId',
  'workflowId',
  'workflowRunId',
  'workflowActivityId',
  'workflowAttempt',
  'requestId',
  'taskId',
  'transactionId',
  'txn',
  'eventId',
  'classification',
  'attributes',
  'truncated',
]);
const LEVEL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['warning', 'warn'],
  ['critical', 'error'],
  ['fatal', 'error'],
  ['verbose', 'debug'],
  ['trace', 'debug'],
  ['silly', 'debug'],
  ['http', 'info'],
]);

interface AttributeBudget {
  fields: number;
  characters: number;
  truncated: boolean;
}

export function scrubText(value: string, limit: number): string {
  return value
    .slice(0, limit)
    .replace(PEM, '[REDACTED]')
    .replace(SECRET_URL, '$1[REDACTED]$2')
    .replace(SECRET_ASSIGNMENT, '$1[REDACTED]')
    .replace(SECRET_VALUE, (_match, scheme: string | undefined) =>
      scheme ? `${scheme} [REDACTED]` : '[REDACTED]',
    );
}

export function normalizeRecord(
  raw: unknown,
  source: DiagnosticSource,
  sourceSequence: number,
): QueuedRecord | null {
  if (!isObject(raw)) return null;
  const get = (key: string): unknown => ownValue(raw, key);
  const rawMessage = get('message');
  const rawEvent = get('eventName');
  if (typeof rawMessage !== 'string' && typeof rawEvent !== 'string') return null;
  const rawLevel = get('level') ?? 'info';
  if (typeof rawLevel !== 'string' || rawLevel.length > 16) return null;
  const level = rawLevel.toLowerCase();
  const receivedTime = get('occurredAt') ?? get('timestamp');
  const occurredAt =
    typeof receivedTime === 'string' ? Date.parse(receivedTime.slice(0, 80)) : receivedTime;
  const mainBudget = { fields: MAX_FIELDS, characters: 24_000, truncated: false };
  const contentBudget = { fields: MAX_FIELDS, characters: 12_000, truncated: false };
  const attributes: Record<string, unknown> = {};
  const content: Record<string, unknown> = {};
  const customAttributes = get('attributes');
  if (customAttributes !== undefined && !isObject(customAttributes)) return null;
  if (isObject(customAttributes))
    addAttributes(customAttributes, attributes, content, mainBudget, contentBudget, false);
  addAttributes(raw, attributes, content, mainBudget, contentBudget, true);
  const id = get('id') ?? get('recordId') ?? randomUUID();
  const outcome = get('outcome');
  const activityId = get('activityId');
  const message = typeof rawMessage === 'string' ? rawMessage : rawEvent;
  if (typeof message !== 'string') return null;
  const parsed = recordFields.safeParse({
    schemaVersion: get('schemaVersion') ?? 1,
    id: safeLabel(id),
    sourceSequence: get('sourceSequence') ?? sourceSequence,
    occurredAt,
    kind: get('kind') ?? (activityId && outcome ? 'activity' : 'log'),
    level: LEVEL_ALIASES.get(level) ?? level,
    component: safeLabel(get('component') ?? get('service') ?? get('from') ?? 'app'),
    service: safeLabel(get('service')),
    eventName: safeLabel(rawEvent),
    message: scrubText(message, 16_000),
    outcome,
    durationMs: get('durationMs'),
    activityId: safeLabel(activityId),
    traceId: safeLabel(get('traceId')),
    spanId: safeLabel(get('spanId')),
    parentSpanId: safeLabel(get('parentSpanId')),
    avatarId: safeLabel(get('avatarId')),
    placeId: safeLabel(get('placeId')),
    workflowId: safeLabel(get('workflowId')),
    workflowRunId: safeLabel(get('workflowRunId')),
    workflowActivityId: safeLabel(get('workflowActivityId')),
    workflowAttempt: get('workflowAttempt'),
    requestId: safeLabel(get('requestId')),
    taskId: safeLabel(get('taskId')),
    transactionId: safeLabel(get('transactionId') ?? get('txn')),
    eventId: safeLabel(get('eventId')),
    classification: get('classification') ?? 'metadata',
    attributes,
    ...(mainBudget.truncated ||
    contentBudget.truncated ||
    message.length > 16_000 ||
    get('truncated') === true
      ? { truncated: true }
      : {}),
  });
  if (!parsed.success) return null;
  const data = parsed.data;
  const record: QueuedRecord = {
    data,
    source,
    ...(Object.keys(content).length && { content }),
    bytes: 0,
  };
  const size = () => Buffer.byteLength(JSON.stringify(record)) + 2048;
  record.bytes = size();
  if (record.bytes > MAX_RECORD_BYTES) {
    delete record.content;
    data.attributes = {};
    data.message = data.message.slice(0, 4000);
    data.truncated = true;
    record.bytes = size();
  }
  return record;
}

function safeLabel(value: unknown): unknown {
  if (typeof value !== 'string' || value.length > 256) return value;
  return scrubText(value, 256);
}

function ownValue(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function addAttributes(
  raw: object,
  attributes: Record<string, unknown>,
  content: Record<string, unknown>,
  mainBudget: AttributeBudget,
  contentBudget: AttributeBudget,
  envelope: boolean,
): void {
  for (const key in raw) {
    if (!Object.hasOwn(raw, key) || (envelope && NON_ATTRIBUTES.has(key))) continue;
    if (mainBudget.fields <= 0 && contentBudget.fields <= 0) {
      mainBudget.truncated = true;
      break;
    }
    if (SECRET_KEY.test(key)) continue;
    const sensitive = CONTENT_KEY.test(key);
    const value = cleanAttribute(
      ownValue(raw, key),
      sensitive ? contentBudget : mainBudget,
      0,
      sensitive,
    );
    if (value !== undefined)
      Object.defineProperty(sensitive ? content : attributes, scrubText(key, 128), {
        value,
        enumerable: true,
        configurable: true,
      });
  }
}

function cleanAttribute(
  value: unknown,
  budget: AttributeBudget,
  depth: number,
  permitContent: boolean,
): unknown {
  budget.fields -= 1;
  if (budget.fields < 0 || budget.characters <= 0 || depth > 5) {
    budget.truncated = true;
    return undefined;
  }
  if (typeof value === 'string') {
    const max = Math.min(4000, budget.characters);
    budget.characters -= Math.min(value.length, max);
    if (value.length > max) budget.truncated = true;
    return scrubText(value, max);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean' || value === null) return value;
  if (value instanceof Error) {
    return cleanAttribute(
      {
        name: value.name,
        message: value.message,
        stack: value.stack,
      },
      budget,
      depth + 1,
      permitContent,
    );
  }
  if (Array.isArray(value)) {
    if (value.length > 50) budget.truncated = true;
    return value.slice(0, 50).flatMap((item: unknown) => {
      const clean = cleanAttribute(item, budget, depth + 1, permitContent);
      return clean === undefined ? [] : [clean];
    });
  }
  if (!isObject(value)) return undefined;
  const output: Record<string, unknown> = {};
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (budget.fields <= 0 || budget.characters <= 0) {
      budget.truncated = true;
      break;
    }
    if (SECRET_KEY.test(key) || (!permitContent && CONTENT_KEY.test(key))) continue;
    const clean = cleanAttribute(ownValue(value, key), budget, depth + 1, permitContent);
    if (clean !== undefined)
      Object.defineProperty(output, scrubText(key, 128), {
        value: clean,
        enumerable: true,
        configurable: true,
      });
  }
  return output;
}
