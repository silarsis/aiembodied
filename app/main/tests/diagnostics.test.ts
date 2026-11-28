import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiagnosticsService } from '../src/diagnostics/diagnostics-service.js';

const directories: string[] = [];
const services: DiagnosticsService[] = [];
const DAY_MS = 24 * 60 * 60 * 1000;

function temporaryDatabase(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'aiembodied-diagnostics-'));
  directories.push(directory);
  return path.join(directory, 'diagnostics.db');
}

function open(
  filePath = temporaryDatabase(),
  retention?: ConstructorParameters<typeof DiagnosticsService>[0]['retention'],
): DiagnosticsService {
  const service = new DiagnosticsService({ filePath, retention });
  services.push(service);
  return service;
}

function log(id: string, fields: Record<string, unknown> = {}) {
  return { id, level: 'info', component: 'voice', message: id, ...fields };
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('diagnostics worker API', () => {
  it('accepts the canonical Python service record fixture', async () => {
    const service = open();
    const fixtureUrl = new URL(
      '../../../services/diagnostics/tests/fixtures/record-v1.json',
      import.meta.url,
    );
    const fixture: unknown = JSON.parse(readFileSync(fixtureUrl, 'utf8'));
    const source = {
      sourceId: 'speech',
      processInstanceId: '87946606-2ceb-4481-ac82-9dd84bf681c3',
    };
    expect((await service.ingestBatch([fixture], source)).accepted).toBe(1);
    const trace = await service.trace('turn:60');
    expect(trace.records).toMatchObject([
      {
        sourceId: 'speech',
        sourceSequence: 12,
        kind: 'span',
        avatarId: 'echo',
        parentSpanId: '059c9add332cecff',
        durationMs: 25,
        classification: 'metadata',
      },
    ]);
    expect(trace.incomplete).toBe(false);
  });

  it('validates ingress, protects origin, and removes credentials and content before persistence', async () => {
    const filePath = temporaryDatabase();
    const service = open(filePath);
    const payload = log('one', {
      level: 'error',
      sourceId: 'spoofed',
      nodeId: 'spoofed',
      processInstanceId: 'spoofed',
      message: 'Failed Bearer abc123',
      timestamp: 1000,
      error: new Error('password="long secret phrase"'),
      txn: 'act-1',
      attributes: {
        context: { password: 'hiddenPassword', safe: 'ok', transcript: 'private transcript' },
      },
      prompt: 'private prompt',
      unused: () => {
        throw new Error('a function is never sent to the worker');
      },
    });
    expect(service.ingest(payload)).toBe(true);
    expect(service.ingest(log('bad', { schemaVersion: 9 }))).toBe(false);
    expect(service.ingest(log('bad', { level: 'emergency' }))).toBe(false);
    expect(service.ingest(log('bad', { occurredAt: Infinity }))).toBe(false);
    const page = await service.query({ level: 'warn' });
    expect(page.records).toMatchObject([
      {
        id: 'one',
        sourceId: 'app',
        sourceSequence: 1,
        occurredAt: 1000,
        transactionId: 'act-1',
        message: 'Failed Bearer [REDACTED]',
        classification: 'metadata',
        attributes: { context: { safe: 'ok' }, error: { message: 'password=[REDACTED]' } },
      },
    ]);
    expect(page.records[0]?.nodeId).not.toBe('spoofed');
    expect(page.records[0]?.processInstanceId).not.toBe('spoofed');
    expect(page.records[0]?.attributes.context).toEqual({ safe: 'ok' });
    expect((await service.health()).rejectedRecords).toBe(3);
    await service.close();
    const database = readFileSync(filePath);
    for (const secret of [
      'abc123',
      'long secret phrase',
      'hiddenPassword',
      'private transcript',
      'private prompt',
    ]) {
      expect(database.includes(Buffer.from(secret))).toBe(false);
    }
  });

  it('deduplicates per source and commits bounded acknowledgements and checkpoints across restarts', async () => {
    const filePath = temporaryDatabase();
    const room = { sourceId: 'renderer', nodeId: 'room-a', processInstanceId: 'initial-process' };
    const secondRoom = { ...room, nodeId: 'room-b' };
    const service = open(filePath);
    expect(
      await service.ingestBatch([log('one', { sourceSequence: 7 }), null], room, 'byte:241'),
    ).toEqual({
      accepted: 1,
      duplicates: 0,
      filtered: 0,
      rejected: 1,
      checkpoint: 'byte:241',
    });
    expect((await service.ingestBatch([log('one')], secondRoom)).accepted).toBe(1);
    expect((await service.query()).records.map((r) => r.sequence)).toEqual([1, 2]);
    const firstLocal = (await service.snapshot()).cursor;
    await service.close();

    const reopened = open(filePath);
    const restarted = { ...room, processInstanceId: 'new-process' };
    expect(await reopened.sourceCheckpoint(restarted)).toBe('byte:241');
    expect(
      await reopened.ingestBatch([log('one'), log('two')], restarted, 'byte:398'),
    ).toMatchObject({
      accepted: 1,
      duplicates: 1,
      checkpoint: 'byte:398',
    });
    const replay = await reopened.query({ nodeId: 'room-a' }, firstLocal);
    expect(replay.records).toMatchObject([
      { id: 'two', sequence: 3, processInstanceId: 'new-process' },
    ]);
    expect((await reopened.health()).sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'room-a',
          lastCheckpointAt: expect.any(Number),
          rejectedRecords: 1,
        }),
      ]),
    );
  });

  it('projects older active work separately from the recent page and intersects trace lookups with filters', async () => {
    const service = open();
    service.ingest(
      log('open-echo', { avatarId: 'echo', activityId: 'a1', traceId: 't1', outcome: 'started' }),
    );
    service.ingest(
      log('open-sage', { avatarId: 'sage', activityId: 'a1', traceId: 't1', outcome: 'started' }),
    );
    service.ingest(
      log('sage-complete', {
        avatarId: 'sage',
        activityId: 'a1',
        traceId: 't1',
        outcome: 'succeeded',
      }),
    );
    service.ingest(log('older-match', { avatarId: 'echo', message: 'Único signal' }));
    for (let i = 0; i < 110; i += 1) service.ingest(log(`more-${i}`, { avatarId: 'sage' }));
    const snapshot = await service.snapshot({ avatarId: 'echo', limit: 1 });
    expect(snapshot.records.map((r) => r.id)).toEqual(['older-match']);
    expect(snapshot.hasMore).toBe(true);
    expect(snapshot.activities).toMatchObject([
      { id: 'a1', latest: { id: 'open-echo' }, active: true, incomplete: true },
    ]);
    const search = await service.snapshot({ search: 'ÚNICO', limit: 1 });
    expect(search.records.map((r) => r.id)).toEqual(['older-match']);
    const trace = await service.trace('a1', 500, undefined, { avatarId: 'echo' });
    expect(trace.records.map((r) => r.id)).toEqual(['open-echo']);
    expect(trace.incomplete).toBe(true);
    expect((await service.trace('t1', 500, undefined, { avatarId: 'sage' })).incomplete).toBe(
      false,
    );
    expect((await service.watch({ avatarId: 'echo' }, snapshot.cursor, 1)).type).toBe('progress');
  });

  it('replays more than a page and delivers commits made during a watch exactly once per cursor', async () => {
    const service = open();
    const start = await service.snapshot();
    for (let i = 0; i < 525; i += 1) {
      service.ingest(log(`matching-${i}`, { avatarId: 'echo' }));
      service.ingest(log(`other-${i}`, { avatarId: 'sage' }));
    }
    const filter = { avatarId: 'echo', limit: 500 };
    const first = await service.watch(filter, start.cursor, 3000);
    expect(first.type === 'records' && first.records).toHaveLength(500);
    const second = await service.watch(filter, first.cursor, 3000);
    expect(second.type === 'records' && second.records.map((r) => r.id)).toEqual(
      Array.from({ length: 25 }, (_, i) => `matching-${i + 500}`),
    );
    const pending = service.watch(filter, second.cursor, 3000);
    await new Promise((resolve) => setTimeout(resolve, 15));
    service.ingest(log('live', { avatarId: 'echo' }));
    const third = await pending;
    expect(third.type === 'records' && third.records.map((r) => r.id)).toEqual(['live']);
    service.ingest(log('nonmatching', { avatarId: 'sage' }));
    const progress = await service.watch(filter, third.cursor, 3000);
    expect(progress.type).toBe('progress');
    expect(progress.cursor).not.toBe(third.cursor);
    const repeated = await service.watch(filter, progress.cursor, 1);
    expect(repeated).toMatchObject({ type: 'progress', cursor: progress.cursor });
  }, 15_000);

  it('reports expired and reset cursors, preserving surviving history after a selective prune', async () => {
    const filePath = temporaryDatabase();
    const service = open(filePath, { debugMaxBytes: 1 });
    await service.setDetailedCapture(5);
    const start = await service.snapshot();
    service.ingest(log('before-detail'));
    service.ingest(log('pruned-detail', { level: 'debug' }));
    service.ingest(log('after-detail', { timestamp: 1 }));
    await service.snapshot();
    const gap = await service.watch({}, start.cursor, 50);
    expect(gap.type === 'gap' && gap.reason).toBe('expired');
    const replay = await service.watch({}, gap.cursor, 50);
    expect(replay.type === 'records' && replay.records.map((r) => r.id)).toEqual([
      'before-detail',
      'after-detail',
    ]);
    const other = open();
    const reset = await other.watch({}, replay.cursor, 50);
    expect(reset.type === 'gap' && reset.reason).toBe('reset');
    const fresh = await other.watch({}, reset.cursor, 1);
    expect(fresh).toMatchObject({ type: 'progress', cursor: reset.cursor });
    const ahead = await service.watch({}, `${start.generation}:100000`, 50);
    expect(ahead.type === 'gap' && ahead.reason).toBe('reset');
  }, 15_000);

  it('persists the high watermark and gaps after age retention removes the entire database contents', async () => {
    const filePath = temporaryDatabase();
    const service = open(filePath);
    const start = await service.snapshot();
    service.ingest(log('late', { timestamp: Date.now() - 30 * DAY_MS }));
    const end = await service.snapshot();
    expect(end.records.map((r) => r.id)).toEqual(['late']);
    await service.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reopened = open(filePath, { maxAgeMs: 1 });
    expect((await reopened.snapshot()).records).toEqual([]);
    const expired = await reopened.watch({}, start.cursor, 50);
    expect(expired.type === 'gap' && expired.reason).toBe('expired');
    const empty = await reopened.watch({}, expired.cursor, 1);
    expect(empty.type).toBe('progress');
    expect(empty.cursor.split(':')[1]).toBe(end.cursor.split(':')[1]);
    const stillCurrent = await reopened.watch({}, end.cursor, 1);
    expect(stillCurrent.type).toBe('progress');
  }, 15_000);

  it('persists versioned capture rules, and records detail only when permitted', async () => {
    const filePath = temporaryDatabase();
    const service = open(filePath);
    service.ingest(log('filtered-debug', { level: 'debug' }));
    await service.setCapturePolicy({
      level: 'warn',
      overrides: [
        { level: 'debug', component: 'voice', avatarId: 'echo' },
        { level: 'off', component: 'other' },
      ],
      includeContent: true,
    });
    const detailed = await service.setDetailedCapture(5);
    service.ingest(
      log('scoped-debug', {
        level: 'debug',
        avatarId: 'echo',
        prompt: 'captured prompt',
        password: 'no-password',
      }),
    );
    service.ingest(log('temporary-detail', { level: 'debug', avatarId: 'sage' }));
    service.ingest(log('off', { component: 'other', level: 'error' }));
    await service.close();
    const reopened = open(filePath);
    expect((await reopened.health()).capture).toEqual(detailed.capture);
    expect((await reopened.query()).records.map((r) => r.id)).toEqual([
      'scoped-debug',
      'temporary-detail',
    ]);
    expect((await reopened.query({ classification: 'metadata' })).records.map((r) => r.id)).toEqual(
      ['temporary-detail'],
    );
    expect((await reopened.query({ classification: 'detail' })).records[0]?.attributes).toEqual({
      prompt: 'captured prompt',
    });
  }, 15_000);

  it('rejects malformed queries and aborts waits on caller cancellation and shutdown', async () => {
    const service = open();
    const snapshot = await service.snapshot();
    await expect(service.query({ limit: 501 })).rejects.toThrow();
    await expect(service.query({}, 'bogus')).rejects.toThrow();
    await expect(service.watch({}, undefined, Infinity)).rejects.toThrow();
    const abort = new AbortController();
    const cancelled = service.watch({}, snapshot.cursor, 30_000, abort.signal);
    abort.abort(new Error('observer disconnected'));
    await expect(cancelled).rejects.toThrow('observer disconnected');
    const active = service.watch({}, snapshot.cursor, 30_000);
    const waiting = expect(active).rejects.toThrow('closed');
    await Promise.all([service.close(), service.close(), waiting]);
    expect(service.ingest(log('after-close'))).toBe(false);
    expect((await service.health()).status).toBe('degraded');
  });

  it('bounds ingress under a burst, preserves priority, and keeps the physical database and WAL within budget', async () => {
    const budget = 1024 * 1024;
    const service = open(undefined, { maxBytes: budget });
    await service.setDetailedCapture(5);
    const baseline = await service.snapshot();
    for (let i = 0; i < 2200; i += 1) {
      service.ingest(log(`verbose-${i}`, { level: 'debug', message: 'X'.repeat(8000) }));
    }
    expect(service.ingest(log('priority-error', { level: 'error' }))).toBe(true);
    const health = await service.health();
    expect(health.droppedRecords).toBeGreaterThan(0);
    expect(health.queuedRecords).toBe(0);
    expect(health.storageBytes).toBeLessThanOrEqual(budget);
    expect((await service.query({ recordId: 'priority-error' })).records.map((r) => r.id)).toEqual([
      'priority-error',
    ]);
    expect((await service.watch({}, baseline.cursor, 1)).type).toBe('gap');
  }, 30_000);

  it('reports database write errors and retries the same producer batch without advancing its checkpoint', async () => {
    const filePath = temporaryDatabase();
    const service = open(filePath);
    const source = { sourceId: 'durable-source' };
    await service.ingestBatch([log('first')], source, '1');
    const lock = new Database(filePath);
    lock.exec('BEGIN IMMEDIATE');
    try {
      await expect(service.ingestBatch([log('second')], source, '2')).rejects.toThrow(/locked/i);
      expect((await service.health()).status).toBe('degraded');
      expect(await service.sourceCheckpoint(source)).toBe('1');
    } finally {
      lock.close();
    }
    expect((await service.ingestBatch([log('second')], source, '2')).accepted).toBe(1);
    expect((await service.query()).records.map((r) => r.id)).toEqual(['first', 'second']);
  }, 15_000);

  it('exposes startup failure independently of SQLite, rejects pending reads, and closes without hanging', async () => {
    const filePath = temporaryDatabase();
    writeFileSync(filePath, 'This path is a file.');
    const service = open(path.join(filePath, 'cannot-open.db'));
    service.ingest(log('abandoned'));
    await expect(service.snapshot()).rejects.toThrow();
    await expect(service.watch({}, undefined, 30_000)).rejects.toThrow();
    expect(service.ingest(log('after-failure'))).toBe(false);
    const health = await service.health();
    expect(health).toMatchObject({
      status: 'degraded',
      droppedRecords: 2,
      queuedRecords: 0,
      error: expect.any(String),
    });
    expect(health.sources[0]).toMatchObject({
      sourceId: 'app',
      status: 'unavailable',
      droppedRecords: 2,
    });
    await service.close();
  });

  it('reports source backlog, loss and availability separately from an empty history', async () => {
    const service = open();
    await service.reportSource(
      { sourceId: 'motion' },
      {
        status: 'unavailable',
        backlog: 12,
        droppedRecords: 2,
        rejectedRecords: 4,
        coverageGap: true,
        error: 'authorization: Bearer unavailableCredential',
      },
    );
    await vi.waitFor(async () => {
      const snapshot = await service.snapshot({ sourceId: 'motion' });
      expect(snapshot.records).toEqual([]);
      expect(snapshot.health.sources).toMatchObject([
        {
          sourceId: 'motion',
          status: 'unavailable',
          backlog: 12,
          droppedRecords: 2,
          rejectedRecords: 4,
          coverageGap: true,
          error: 'authorization: [REDACTED]',
        },
      ]);
    });
  });
});
