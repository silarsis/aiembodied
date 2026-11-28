import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiagnosticsService } from '../src/diagnostics/diagnostics-service.js';
import { SpoolCollector } from '../src/diagnostics/spool-collector.js';
import { SwitchboardSource } from '../src/diagnostics/switchboard-source.js';

const directories: string[] = [];
const services: DiagnosticsService[] = [];
const failures: unknown[] = [];
const onError = (error: unknown) => failures.push(error);

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'aiembodied-collectors-'));
  directories.push(directory);
  return directory;
}

function openStore(filePath: string): DiagnosticsService {
  const service = new DiagnosticsService({ filePath });
  services.push(service);
  return service;
}

function line(sequence: number, extra: Record<string, unknown> = {}): string {
  return (
    JSON.stringify({
      schemaVersion: 1,
      id: `proc-1:${sequence}`,
      sourceSequence: sequence,
      processInstanceId: 'proc-1',
      service: 'speech',
      component: 'speech_service',
      occurredAt: 1_735_000_000_000 + sequence,
      kind: 'log',
      level: 'info',
      classification: 'metadata',
      message: `line ${sequence}`,
      attributes: {},
      ...extra,
    }) + '\n'
  );
}

async function messages(service: DiagnosticsService): Promise<string[]> {
  const page = await service.query({ sourceId: 'service:speech', limit: 500 });
  return page.records.map((record) => record.message);
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
  failures.splice(0);
});

describe('SpoolCollector', () => {
  it('stores complete lines, waits for a partial tail, and resumes after a restart without duplicates', async () => {
    const root = temporaryDirectory();
    const spool = path.join(root, 'spool');
    const file = path.join(spool, 'speech', 'diagnostics.jsonl');
    mkdirSync(path.dirname(file), { recursive: true });
    const partial = line(3);
    writeFileSync(file, line(1) + line(2) + partial.slice(0, 20));
    const database = path.join(root, 'diagnostics.db');

    let service = openStore(database);
    await new SpoolCollector(spool, service, onError).collect();
    expect(await messages(service)).toEqual(['line 1', 'line 2']);
    const [record] = (await service.query({ sourceId: 'service:speech', limit: 1 })).records;
    expect(record).toMatchObject({ processInstanceId: 'proc-1', service: 'speech' });

    appendFileSync(file, partial.slice(20) + line(4));
    await service.close();
    service = openStore(database);
    const collector = new SpoolCollector(spool, service, onError);
    await collector.collect();
    await collector.collect();
    expect(await messages(service)).toEqual(['line 1', 'line 2', 'line 3', 'line 4']);
    expect(failures).toEqual([]);
  });

  it('follows a rotation, and reports a gap when the checkpointed file has rotated away', async () => {
    const root = temporaryDirectory();
    const spool = path.join(root, 'spool');
    const file = path.join(spool, 'speech', 'diagnostics.jsonl');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, line(1));
    const service = openStore(path.join(root, 'diagnostics.db'));
    const collector = new SpoolCollector(spool, service, onError);
    await collector.collect();

    appendFileSync(file, line(2));
    renameSync(file, `${file}.1`);
    writeFileSync(file, line(3));
    await collector.collect();
    expect(await messages(service)).toEqual(['line 1', 'line 2', 'line 3']);
    let source = (await service.health()).sources.find((s) => s.sourceId === 'service:speech');
    expect(source?.coverageGap).toBe(false);

    // The file the checkpoint names is gone before it was read to the end: line 4 is lost.
    appendFileSync(file, line(4));
    rmSync(file);
    writeFileSync(file, line(5));
    await collector.collect();
    source = (await service.health()).sources.find((s) => s.sourceId === 'service:speech');
    expect(source?.coverageGap).toBe(true);
    expect(await messages(service)).toEqual(['line 1', 'line 2', 'line 3', 'line 5']);
  });

  it('counts unreadable lines as rejected and moves past them', async () => {
    const root = temporaryDirectory();
    const spool = path.join(root, 'spool');
    const file = path.join(spool, 'speech', 'diagnostics.jsonl');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, line(1) + '{not json\n' + line(2));
    const service = openStore(path.join(root, 'diagnostics.db'));
    const collector = new SpoolCollector(spool, service, onError);
    await collector.collect();
    await collector.collect();
    expect(await messages(service)).toEqual(['line 1', 'line 2']);
    const source = (await service.health()).sources.find((s) => s.sourceId === 'service:speech');
    expect(source?.rejectedRecords).toBe(1);
  });
});

describe('SwitchboardSource', () => {
  const event = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    v: 1,
    type: 'agent.act',
    at: '2026-11-29T01:00:00.000Z',
    producer: { kind: 'service', id: 'workflows' },
    to: ['service:app'],
    audience: 'private',
    payload: { avatarId: 'echo', workflowId: 'life-echo', args: { text: 'secret words' } },
    ...extra,
  });

  it('copies journal metadata without payload content and resumes after its checkpoint', async () => {
    const service = openStore(path.join(temporaryDirectory(), 'diagnostics.db'));
    const requests: string[] = [];
    let pages = [
      [
        event('01A'),
        event('01B', { txn: { id: 'act:1', state: 'failed' }, type: 'agent.act.result' }),
      ],
    ];
    const fetchFn: typeof fetch = async (input) => {
      requests.push(String(input));
      const events = pages.shift() ?? [];
      return new Response(JSON.stringify({ events }), { status: 200 });
    };
    const source = new SwitchboardSource({
      baseUrl: 'http://127.0.0.1:8196/',
      store: service,
      fetchFn,
      onError,
    });
    await source.collect();
    const { records } = await service.query({ sourceId: 'switchboard' });
    expect(records).toMatchObject([
      { eventName: 'agent.act', eventId: '01A', avatarId: 'echo', workflowId: 'life-echo' },
      {
        eventName: 'agent.act.result',
        transactionId: 'act:1',
        outcome: 'failed',
        level: 'warn',
        attributes: { producer: 'service:workflows', txnState: 'failed' },
      },
    ]);
    expect(JSON.stringify(records)).not.toContain('secret words');

    pages = [[event('01C')]];
    await source.collect();
    expect(requests.at(-1)).toContain('since=01B');
    expect((await service.query({ sourceId: 'switchboard' })).records).toHaveLength(3);
    expect(failures).toEqual([]);
  });

  it('marks the source unavailable when the switchboard does not answer', async () => {
    const service = openStore(path.join(temporaryDirectory(), 'diagnostics.db'));
    const source = new SwitchboardSource({
      baseUrl: 'http://127.0.0.1:8196',
      store: service,
      fetchFn: async () => {
        throw new Error('connect ECONNREFUSED');
      },
      onError,
    });
    await source.collect();
    const health = (await service.health()).sources.find((s) => s.sourceId === 'switchboard');
    expect(health).toMatchObject({ status: 'unavailable', error: 'connect ECONNREFUSED' });
  });
});
