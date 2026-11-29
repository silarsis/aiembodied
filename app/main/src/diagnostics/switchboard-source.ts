import { makeEventId } from '../switchboard/client.js';
import type { DiagnosticsService } from './diagnostics-service.js';
import { DAY_MS, MAX_BATCH_RECORDS } from './diagnostic-protocol.js';

const SOURCE = { sourceId: 'switchboard' };
const PAGE = 200;
const PAGES_PER_PASS = 5;
const REQUEST_TIMEOUT_MS = 5000;
const OUTCOMES: Readonly<Record<string, string>> = {
  done: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
  expired: 'timeout',
};

type Ingest = Pick<DiagnosticsService, 'ingestBatch' | 'sourceCheckpoint' | 'reportSource'>;

export interface SwitchboardSourceOptions {
  baseUrl: string;
  store: Ingest;
  fetchFn?: typeof fetch;
  intervalMs?: number;
  now?: () => number;
  /** A pass that could not even record its own failure (the store is down). */
  onError: (error: unknown) => void;
}

/**
 * Read-only copy of the Switchboard journal into diagnostics: pages `GET /v1/events` after the last
 * event it stored, committing that id as the checkpoint with each batch. It never publishes or
 * subscribes, so watching the bus adds nothing to it. A fresh store starts a day back rather than
 * replaying the whole journal.
 */
export class SwitchboardSource {
  private readonly baseUrl: string;
  private readonly store: Ingest;
  private readonly fetchFn: typeof fetch;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly onError: (error: unknown) => void;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private reachable: boolean | undefined;

  constructor(options: SwitchboardSourceOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.store = options.store;
    this.fetchFn = options.fetchFn ?? fetch;
    this.intervalMs = options.intervalMs ?? 3000;
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
  }

  start(): void {
    if (this.timer) return;
    const pass = () => void this.collect().catch(this.onError);
    this.timer = setInterval(pass, this.intervalMs);
    this.timer.unref?.();
    pass();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** One pass of up to a few pages. Concurrent calls share the pass in progress. */
  collect(): Promise<void> {
    this.running ??= this.collectPages()
      .catch(async (error: unknown) => {
        this.reachable = false;
        await this.store.reportSource(SOURCE, {
          status: 'unavailable',
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async collectPages(): Promise<void> {
    let since = (await this.store.sourceCheckpoint(SOURCE)) ?? makeEventId(this.now() - DAY_MS);
    for (let page = 0; page < PAGES_PER_PASS; page += 1) {
      const url = `${this.baseUrl}/v1/events?since=${encodeURIComponent(since)}&limit=${PAGE}`;
      const response = await this.fetchFn(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`Switchboard history answered ${response.status}`);
      const body: unknown = await response.json();
      const events =
        body && typeof body === 'object' && 'events' in body && Array.isArray(body.events)
          ? body.events.filter(isEvent)
          : [];
      if (!this.reachable) {
        this.reachable = true;
        await this.store.reportSource(SOURCE, { status: 'connected' });
      }
      for (let start = 0; start < events.length; start += MAX_BATCH_RECORDS) {
        const batch = events.slice(start, start + MAX_BATCH_RECORDS);
        since = batch[batch.length - 1].id;
        await this.store.ingestBatch(batch.map(eventRecord), SOURCE, since);
      }
      if (events.length < PAGE) return;
    }
  }
}

interface JournalEvent {
  id: string;
  type: string;
  at?: unknown;
  producer?: unknown;
  to?: unknown;
  audience?: unknown;
  txn?: unknown;
  payload?: unknown;
}

function isEvent(value: unknown): value is JournalEvent {
  return (
    value !== null &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'type' in value &&
    typeof value.type === 'string'
  );
}

/** Metadata only: the payload can hold conversation and tool content, so it is not copied. */
function eventRecord(event: JournalEvent): Record<string, unknown> {
  const txn = record(event.txn);
  const payload = record(event.payload);
  const producer = record(event.producer);
  const state = text(txn.state);
  const outcome = state ? OUTCOMES[state] : undefined;
  const from = [text(producer.kind), text(producer.id)].filter(Boolean).join(':');
  return {
    id: `switchboard:${event.id}`,
    eventId: event.id,
    occurredAt: text(event.at),
    component: 'switchboard',
    service: 'switchboard',
    eventName: event.type,
    message: from ? `${event.type} from ${from}` : event.type,
    level: outcome === 'failed' || outcome === 'timeout' ? 'warn' : 'info',
    transactionId: text(txn.id),
    avatarId: text(payload.avatarId),
    workflowId: text(payload.workflowId),
    ...(outcome && { outcome }),
    attributes: {
      producer: from,
      to: Array.isArray(event.to) ? event.to.filter((item) => typeof item === 'string') : [],
      ...(text(event.audience) && { audience: text(event.audience) }),
      ...(state && { txnState: state }),
    },
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
