import { createHash } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DiagnosticsService } from './diagnostics-service.js';
import { MAX_BATCH_RECORDS } from './diagnostic-protocol.js';

/** Rotated files the Python recorder keeps (services/diagnostics spool.py), oldest first. */
const SPOOL_FILES = [
  'diagnostics.jsonl.4',
  'diagnostics.jsonl.3',
  'diagnostics.jsonl.2',
  'diagnostics.jsonl.1',
  'diagnostics.jsonl',
];
const READ_BUDGET_BYTES = 1024 * 1024;
const FINGERPRINT_BYTES = 4096;
const NEWLINE = 0x0a;

type Ingest = Pick<DiagnosticsService, 'ingestBatch' | 'sourceCheckpoint' | 'reportSource'>;

interface SpoolFile {
  path: string;
  identity: string;
  size: number;
}

interface Line {
  record: unknown;
  process: string | undefined;
  end: number;
}

/**
 * Follows each owned Python service's JSONL spool (`<directory>/<service>/diagnostics.jsonl`) into
 * the diagnostics store. The checkpoint (file identity and byte offset) commits with each batch,
 * so a restart resumes where it stopped; rotation keeps the file identity (inode plus a
 * first-line fingerprint), and a checkpointed file
 * that has rotated away is reported as a coverage gap.
 */
export class SpoolCollector {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly directory: string,
    private readonly store: Ingest,
    /** A pass that could not even record its own failure (the store is down). */
    private readonly onError: (error: unknown) => void,
    private readonly intervalMs = 2000,
  ) {}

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

  /** One pass over every service spool. Concurrent calls share the pass in progress. */
  collect(): Promise<void> {
    this.running ??= this.collectAll().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async collectAll(): Promise<void> {
    let services: string[];
    try {
      const entries = await readdir(this.directory, { withFileTypes: true });
      services = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const service of services) {
      const sourceId = `service:${service}`;
      try {
        await this.collectService(path.join(this.directory, service), sourceId);
      } catch (error) {
        await this.store.reportSource(
          { sourceId },
          { status: 'unavailable', error: error instanceof Error ? error.message : String(error) },
        );
      }
    }
  }

  private async collectService(folder: string, sourceId: string): Promise<void> {
    const files = await spoolFiles(folder);
    if (files.length === 0) return;
    const stored = await this.store.sourceCheckpoint({ sourceId });
    const saved = parseCheckpoint(stored);
    let index = 0;
    let offset = 0;
    let gap = stored !== null && saved === null;
    if (saved) {
      index = files.findIndex((file) => file.identity === saved.file);
      if (index < 0) {
        index = 0;
        gap = true;
      } else if (saved.offset > files[index].size) {
        gap = true;
      } else {
        offset = saved.offset;
      }
    }
    if (gap) await this.store.reportSource({ sourceId }, { coverageGap: true });

    let budget = READ_BUDGET_BYTES;
    for (; index < files.length && budget > 0; index += 1, offset = 0) {
      const file = files[index];
      if (offset >= file.size) continue;
      const length = Math.min(file.size - offset, budget);
      const final = index < files.length - 1 && offset + length === file.size;
      const lines = await readLines(file.path, offset, length, final);
      budget -= length;
      await this.ingest(lines, sourceId, file.identity);
      if (offset + length < file.size) return;
    }
  }

  private async ingest(lines: Line[], sourceId: string, identity: string): Promise<void> {
    // A batch shares one producer process so its records keep that process identity.
    for (let start = 0; start < lines.length;) {
      const process = lines[start].process;
      let end = start;
      while (
        end < lines.length &&
        end - start < MAX_BATCH_RECORDS &&
        lines[end].process === process
      )
        end += 1;
      const batch = lines.slice(start, end);
      await this.store.ingestBatch(
        batch.map((line) => line.record),
        { sourceId, ...(process && { processInstanceId: process }) },
        checkpoint(identity, batch[batch.length - 1].end),
      );
      start = end;
    }
  }
}

async function spoolFiles(folder: string): Promise<SpoolFile[]> {
  const found: SpoolFile[] = [];
  for (const name of SPOOL_FILES) {
    const file = path.join(folder, name);
    try {
      const info = await stat(file, { bigint: true });
      const size = Number(info.size);
      const identity = `${info.ino.toString()}:${await fingerprint(file, size)}`;
      found.push({ path: file, identity, size });
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return found;
}

/**
 * A hash of the file's first line, or of its first FINGERPRINT_BYTES when that line is longer.
 * The inode alone is not enough: a deleted file's inode is reused at once (rotation drops the
 * oldest backup), so a new file could take over an old checkpoint. Records carry unique ids, so
 * the first line tells files apart, and it survives rotation's renames. A file with no complete
 * first line yet has an empty fingerprint; nothing can have been checkpointed against it.
 */
async function fingerprint(file: string, size: number): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(size, FINGERPRINT_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const newline = buffer.subarray(0, bytesRead).indexOf(NEWLINE);
    if (newline < 0 && bytesRead < FINGERPRINT_BYTES) return '';
    const head = buffer.subarray(0, newline < 0 ? bytesRead : newline);
    return createHash('sha256').update(head).digest('hex').slice(0, 16);
  } finally {
    await handle.close();
  }
}

/**
 * Complete lines from `offset`. The live file may end mid-write, so its partial tail waits for the
 * next pass; the end of a rotated file is final, so a partial tail there is passed on (and rejected).
 */
async function readLines(
  file: string,
  offset: number,
  length: number,
  final: boolean,
): Promise<Line[]> {
  const handle = await open(file, 'r');
  const buffer = Buffer.alloc(length);
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    const lines: Line[] = [];
    let start = 0;
    for (let i = 0; i < bytesRead; i += 1) {
      if (buffer[i] !== NEWLINE) continue;
      lines.push(parseLine(buffer.subarray(start, i), offset + i + 1));
      start = i + 1;
    }
    if (final && start < bytesRead)
      lines.push(parseLine(buffer.subarray(start, bytesRead), offset + bytesRead));
    return lines;
  } finally {
    await handle.close();
  }
}

function parseLine(bytes: Buffer, end: number): Line {
  const text = bytes.toString('utf8');
  try {
    const record: unknown = JSON.parse(text);
    const process =
      record && typeof record === 'object' && 'processInstanceId' in record
        ? record.processInstanceId
        : undefined;
    return { record, end, process: typeof process === 'string' ? process : undefined };
  } catch {
    // The store counts a non-object record as rejected for this source, so the loss stays visible.
    return { record: text, end, process: undefined };
  }
}

function checkpoint(file: string, offset: number): string {
  return JSON.stringify({ file, offset });
}

/** The saved position, or null when there is none or it cannot be read (the caller reports a gap). */
function parseCheckpoint(value: string | null): { file: string; offset: number } | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    'file' in parsed &&
    'offset' in parsed &&
    typeof parsed.file === 'string' &&
    typeof parsed.offset === 'number'
  )
    return { file: parsed.file, offset: parsed.offset };
  return null;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
