import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ZodError } from 'zod';
import type { SecretStore } from '../config/secret-store.js';
import { scrubText } from './diagnostic-record.js';
import type {
  DiagnosticFilter,
  DiagnosticFrame,
  DiagnosticHealth,
  DiagnosticSnapshot,
  DiagnosticTrace,
} from '../shared/diagnostics/types.js';
import type { ObserverScope, ObserverSummary } from '../shared/diagnostics/observer-types.js';

const MANIFEST_KEY = 'diagnostics.observers.manifest';
const TOKEN_PREFIX = 'diagnostics.observers.token.';
const ENABLED_KEY = 'diagnostics.observers.enabled';
const MAX_OBSERVERS = 20;
const MAX_WATCHES = 8;

type ObserverEntry = ObserverSummary;

interface ObservationReadApi {
  query(filter?: DiagnosticFilter, cursor?: string): Promise<unknown>;
  snapshot(filter?: DiagnosticFilter): Promise<DiagnosticSnapshot>;
  trace(
    id: string,
    limit?: number,
    cursor?: string,
    filter?: DiagnosticFilter,
  ): Promise<DiagnosticTrace>;
  watch(
    filter: DiagnosticFilter,
    cursor?: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<DiagnosticFrame>;
  health(): Promise<DiagnosticHealth>;
  setObserverEnabled(enabled: boolean): Promise<void>;
}

/** Independent read-only credentials for local agents observing retained diagnostic evidence. */
export class ObserverAccess {
  private enabled = false;
  private activeWatches = 0;
  private readonly enabledListeners = new Set<() => void>();

  constructor(
    private readonly secrets: SecretStore,
    private readonly api: ObservationReadApi,
  ) {}

  async initialize(): Promise<void> {
    this.enabled = (await this.secrets.getSecret(ENABLED_KEY)) === 'true';
    await this.api.setObserverEnabled(this.enabled);
  }

  async create(
    name: string,
    scope: ObserverScope,
  ): Promise<{ observer: ObserverSummary; token: string }> {
    const normalized = validateScope(scope);
    const entries = await this.readManifest();
    if (entries.length >= MAX_OBSERVERS)
      throw new Error(`At most ${MAX_OBSERVERS} observer credentials may be active.`);
    const id = randomBytes(16).toString('hex');
    const token = randomBytes(32).toString('base64url');
    const observer: ObserverEntry = {
      id,
      name: name.trim().slice(0, 80) || 'Observer',
      scope: normalized,
      createdAt: Date.now(),
    };
    await this.secrets.setSecret(TOKEN_PREFIX + id, hashToken(token));
    await this.writeManifest([...entries, observer]);
    return { observer, token };
  }

  async list(): Promise<ObserverSummary[]> {
    return this.readManifest();
  }

  async isEnabled(): Promise<boolean> {
    return (await this.secrets.getSecret(ENABLED_KEY)) === 'true';
  }

  async revoke(id: string): Promise<boolean> {
    const entries = await this.readManifest();
    if (!entries.some((item) => item.id === id)) return false;
    await this.secrets.deleteSecret(TOKEN_PREFIX + id);
    await this.writeManifest(entries.filter((item) => item.id !== id));
    return true;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    await this.secrets.setSecret(ENABLED_KEY, String(enabled));
    await this.api.setObserverEnabled(enabled);
    for (const listener of this.enabledListeners) listener();
  }

  /** Whether requests are served now: the saved setting after `initialize`, then each `setEnabled`. */
  accepting(): boolean {
    return this.enabled;
  }

  /** Calls `listener` after each `setEnabled`; returns the unsubscribe. */
  onEnabledChanged(listener: () => void): () => void {
    this.enabledListeners.add(listener);
    return () => this.enabledListeners.delete(listener);
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith('/v1/diagnostics/')) return false;
    const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const text = JSON.stringify(body);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers,
      });
      res.end(text);
    };
    if (req.method !== 'GET') {
      reply(405, { error: 'method' }, { Allow: 'GET' });
      return true;
    }
    if (!isLoopback(req.socket.remoteAddress ?? '')) {
      reply(403, { error: 'loopback-only' });
      return true;
    }
    if (!this.enabled) {
      reply(503, { error: 'observer-disabled' });
      return true;
    }
    const identity = await this.authenticate(req.headers.authorization);
    if (!identity) {
      reply(401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return true;
    }
    const authorizedReply = async (body: unknown) => {
      const current = await this.authenticate(req.headers.authorization);
      if (!this.enabled || !current || current.id !== identity.id) reply(401, { error: 'revoked' });
      else reply(200, body);
    };
    try {
      const filter = scopedFilter(url, identity.scope);
      if (url.pathname === '/v1/diagnostics/capabilities') {
        await authorizedReply({
          version: 1,
          protocol: 1,
          filters: [
            'kind',
            'level',
            'outcome',
            'component',
            'avatarId',
            'sourceId',
            'placeId',
            'activityId',
            'traceId',
            'workflowId',
            'time',
            'cursor',
            'search',
          ],
          maxPage: 500,
          maxWatchMs: 10_000,
          scope: identity.scope,
        });
      } else if (url.pathname === '/v1/diagnostics/snapshot') {
        const snapshot = await this.api.snapshot(filter);
        await authorizedReply({
          ...snapshot,
          health: scopedHealth(snapshot.health, identity.scope),
        });
      } else if (url.pathname === '/v1/diagnostics/query') {
        await authorizedReply(
          await this.api.query(filter, url.searchParams.get('cursor') ?? undefined),
        );
      } else if (url.pathname === '/v1/diagnostics/trace') {
        const id = url.searchParams.get('id');
        if (!id) {
          reply(400, { error: 'trace-id-required' });
          return true;
        }
        const result = await this.api.trace(
          id,
          boundedInt(url.searchParams.get('limit'), 100, 500),
          url.searchParams.get('cursor') ?? undefined,
          filter,
        );
        await authorizedReply(result);
      } else if (url.pathname === '/v1/diagnostics/watch') {
        if (this.activeWatches >= MAX_WATCHES) {
          reply(429, { error: 'watch-limit' }, { 'Retry-After': '1' });
          return true;
        }
        this.activeWatches += 1;
        const controller = new AbortController();
        const abort = () => controller.abort();
        req.once('aborted', abort);
        res.once('close', abort);
        try {
          const result = await this.api.watch(
            filter,
            url.searchParams.get('cursor') ?? undefined,
            boundedInt(url.searchParams.get('timeoutMs'), 5000, 10_000),
            controller.signal,
          );
          if (!controller.signal.aborted) await authorizedReply(result);
        } finally {
          this.activeWatches -= 1;
          req.off('aborted', abort);
          res.off('close', abort);
        }
      } else if (url.pathname === '/v1/diagnostics/health') {
        const health = await this.api.health();
        await authorizedReply(scopedHealth(health, identity.scope));
      } else {
        reply(404, { error: 'not-found' });
      }
    } catch (error) {
      // Only the observer's own mistakes are described; internal failures stay on this PC.
      if (error instanceof ObserverScopeError)
        reply(403, { error: 'scope', message: error.message });
      else if (error instanceof ObserverRequestError || error instanceof ZodError)
        reply(400, { error: 'bad-request', message: error.message });
      else {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Diagnostics observer request failed: ${scrubText(message, 1024)}\n`);
        reply(503, { error: 'unavailable', message: 'Diagnostics could not answer this request.' });
      }
    }
    return true;
  }

  private async authenticate(header: string | undefined): Promise<ObserverEntry | null> {
    const token =
      typeof header === 'string' && /^Bearer /i.test(header) ? header.slice(7).trim() : '';
    if (!token) return null;
    const supplied = Buffer.from(hashToken(token));
    for (const observer of await this.readManifest()) {
      const saved = await this.secrets.getSecret(TOKEN_PREFIX + observer.id);
      if (!saved) continue;
      const expected = Buffer.from(saved);
      if (expected.length === supplied.length && timingSafeEqual(expected, supplied))
        return observer;
    }
    return null;
  }

  private async readManifest(): Promise<ObserverEntry[]> {
    const raw = await this.secrets.getSecret(MANIFEST_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('Observer credential manifest is invalid.');
      return parsed.filter(isObserverEntry);
    } catch (error) {
      throw new Error(
        `Could not read observer credentials: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async writeManifest(entries: ObserverEntry[]): Promise<void> {
    await this.secrets.setSecret(MANIFEST_KEY, JSON.stringify(entries));
  }
}

function validateScope(scope: ObserverScope): ObserverScope {
  const avatarId = scope.avatarId?.trim().slice(0, 80);
  const sourceId = scope.sourceId?.trim().slice(0, 160);
  // Neither means every source; both would be an empty intersection nobody means to ask for.
  if (avatarId && sourceId)
    throw new Error('Choose an avatar or a source for this observer, not both.');
  if (avatarId && !/^[a-zA-Z0-9_-]+$/.test(avatarId))
    throw new Error('Choose one valid avatar id for this observer.');
  if (sourceId && !/^[a-zA-Z0-9_.:-]+$/.test(sourceId))
    throw new Error('Choose one valid source id for this observer.');
  const placeId = scope.placeId?.trim().slice(0, 80);
  const component = scope.component?.trim().slice(0, 100);
  return {
    ...(avatarId ? { avatarId } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(placeId ? { placeId } : {}),
    ...(component ? { component } : {}),
    detail: scope.detail === true,
  };
}

function scopedFilter(url: URL, scope: ObserverScope): DiagnosticFilter {
  const avatarId = url.searchParams.get('avatarId');
  const placeId = url.searchParams.get('placeId');
  const component = url.searchParams.get('component');
  if (avatarId && scope.avatarId && avatarId !== scope.avatarId)
    throw new ObserverScopeError('Requested avatar is outside this observer credential.');
  const sourceId = url.searchParams.get('sourceId');
  if (sourceId && scope.sourceId && sourceId !== scope.sourceId)
    throw new ObserverScopeError('Requested source is outside this observer credential.');
  if (placeId && scope.placeId && placeId !== scope.placeId)
    throw new ObserverScopeError('Requested place is outside this observer credential.');
  if (component && scope.component && component !== scope.component)
    throw new ObserverScopeError('Requested component is outside this observer credential.');
  const classification = url.searchParams.get('classification');
  if (classification !== null && classification !== 'metadata' && classification !== 'detail')
    throw new ObserverRequestError('Unsupported classification filter.');
  if (classification === 'detail' && !scope.detail)
    throw new ObserverScopeError('This credential is limited to metadata.');
  const detail = scope.detail && classification === 'detail';
  const afterTime = numberParam(url, 'afterTime');
  const before = numberParam(url, 'before');
  const kind = strictOneOf(url.searchParams.get('kind'), [
    'log',
    'activity',
    'span',
    'source-health',
  ]);
  const level = strictOneOf(url.searchParams.get('level'), ['debug', 'info', 'warn', 'error']);
  const outcome = strictOneOf(url.searchParams.get('outcome'), [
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
  const problems = url.searchParams.get('problems');
  if (problems !== null && problems !== 'true' && problems !== 'false')
    throw new ObserverRequestError('Invalid problems filter.');
  const requestedLimit = url.searchParams.get('limit');
  if (
    requestedLimit !== null &&
    (!Number.isInteger(Number(requestedLimit)) || Number(requestedLimit) < 1)
  )
    throw new ObserverRequestError('Invalid page limit.');
  return {
    ...(scope.avatarId || avatarId ? { avatarId: scope.avatarId ?? avatarId ?? undefined } : {}),
    ...(scope.sourceId || sourceId ? { sourceId: scope.sourceId ?? sourceId ?? undefined } : {}),
    classification: detail ? 'detail' : 'metadata',
    ...(scope.placeId || placeId ? { placeId: scope.placeId ?? placeId ?? undefined } : {}),
    ...(scope.component || component
      ? { component: scope.component ?? component ?? undefined }
      : {}),
    ...(afterTime !== undefined ? { afterTime } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(url.searchParams.get('activityId')
      ? { activityId: url.searchParams.get('activityId') ?? undefined }
      : {}),
    ...(url.searchParams.get('traceId')
      ? { traceId: url.searchParams.get('traceId') ?? undefined }
      : {}),
    ...(url.searchParams.get('workflowId')
      ? { workflowId: url.searchParams.get('workflowId') ?? undefined }
      : {}),
    ...(url.searchParams.get('taskId')
      ? { taskId: url.searchParams.get('taskId') ?? undefined }
      : {}),
    ...(url.searchParams.get('eventName')
      ? { eventName: url.searchParams.get('eventName') ?? undefined }
      : {}),
    ...(url.searchParams.get('search')
      ? { search: url.searchParams.get('search') ?? undefined }
      : {}),
    ...(kind ? { kind } : {}),
    ...(level ? { level } : {}),
    ...(outcome ? { outcome } : {}),
    ...(problems !== null ? { problems: problems === 'true' } : {}),
    limit: boundedInt(url.searchParams.get('limit'), 100, 500),
  };
}

function isObserverEntry(value: unknown): value is ObserverEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!('id' in value) || !('name' in value) || !('createdAt' in value) || !('scope' in value))
    return false;
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.createdAt === 'number' &&
    isObserverScope(value.scope)
  );
}

function isObserverScope(value: unknown): value is ObserverScope {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('detail' in value))
    return false;
  const hasAvatar = 'avatarId' in value && typeof value.avatarId === 'string';
  const hasSource = 'sourceId' in value && typeof value.sourceId === 'string';
  return !(hasAvatar && hasSource) && typeof value.detail === 'boolean';
}

function isLoopback(address: string): boolean {
  return address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.');
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
function numberParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new ObserverRequestError(`Invalid ${name} filter.`);
  return value;
}

function strictOneOf<const T extends readonly string[]>(
  value: string | null,
  allowed: T,
): T[number] | undefined {
  if (value === null) return undefined;
  const found = allowed.find((item) => item === value);
  if (!found) throw new ObserverRequestError(`Unsupported filter value: ${value}`);
  return found;
}

function scopedHealth(health: DiagnosticHealth, scope: ObserverScope): Record<string, unknown> {
  const sources = scope.sourceId
    ? health.sources.filter((source) => source.sourceId === scope.sourceId)
    : scope.avatarId
      ? []
      : health.sources;
  return {
    status: health.status,
    sources,
    capture: {
      level: health.capture.level,
      includeContent: false,
      overrides: [],
      version: health.capture.version,
    },
  };
}
function boundedInt(value: string | null, fallback: number, max: number): number {
  if (value === null) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(1, Math.min(max, parsed)) : fallback;
}

class ObserverScopeError extends Error {}
class ObserverRequestError extends Error {}
