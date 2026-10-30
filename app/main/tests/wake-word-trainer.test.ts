import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  WakeWordTrainer,
  normalizePhrase,
  phraseToSlug,
  toWslPath,
} from '../src/wake-word/training/wake-word-trainer.js';
import type { WakeWordTrainingJob } from '../src/wake-word/training/types.js';

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

function setup(options: { platform?: NodeJS.Platform; wslOutput?: string; wslError?: Error } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'wake-word-trainer-'));
  const scripts = path.join(root, 'scripts');
  mkdirSync(scripts);
  writeFileSync(path.join(scripts, 'train.sh'), '#!/bin/bash\n');
  const models = path.join(root, 'wake-words');
  const child = fakeChild();
  const spawnFn = vi.fn(() => child);
  const execFileFn = vi.fn((_file: string, _args: string[], _options: unknown, callback: (e: Error | null, out: string, err: string) => void) =>
    callback(options.wslError ?? null, options.wslOutput ?? '', ''),
  );
  let clock = 1_000;
  const trainer = new WakeWordTrainer({
    modelsDirectory: models,
    scriptsDirectory: scripts,
    spawnFn: spawnFn as never,
    execFileFn,
    platform: options.platform ?? 'win32',
    now: () => (clock += 60_000),
  });
  const jobs: WakeWordTrainingJob[] = [];
  trainer.on('progress', (job: WakeWordTrainingJob) => jobs.push(job));
  return { trainer, child, spawnFn, execFileFn, models, jobs };
}

const line = (event: object) => `${JSON.stringify(event)}\n`;
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('wake word phrase helpers', () => {
  it('normalizes phrases and rejects ones that cannot be synthesized', () => {
    expect(normalizePhrase('  Hey   Echo ')).toBe('hey echo');
    expect(normalizePhrase("hey o'neil")).toBe("hey o'neil");
    expect(normalizePhrase('hi')).toBeNull();
    expect(normalizePhrase('hey echo 2')).toBeNull();
    expect(normalizePhrase('x'.repeat(41))).toBeNull();
    expect(phraseToSlug("hey o'neil")).toBe('hey_oneil');
  });

  it('maps Windows paths into WSL', () => {
    expect(toWslPath('C:\\Users\\kevin\\AppData\\wake-words')).toBe('/mnt/c/Users/kevin/AppData/wake-words');
    expect(toWslPath('/home/kevin')).toBe('/home/kevin');
  });
});

describe('WakeWordTrainer', () => {
  it('lists the bundled models, then trained ones with their metrics', async () => {
    const { trainer, models } = setup();
    mkdirSync(models);
    writeFileSync(path.join(models, 'hey_computer.onnx'), '');
    writeFileSync(
      path.join(models, 'hey_computer.json'),
      JSON.stringify({ phrase: 'hey computer', metrics: { recall: 0.52, falsePositivesPerHour: 0.8 }, trainedAt: '2026-10-30T00:00:00Z' }),
    );

    const list = await trainer.listModels();

    expect(list[0]).toEqual({ id: 'hey_echo', label: 'Hey Echo', source: 'bundled' });
    expect(list.at(-1)).toMatchObject({
      id: path.join(models, 'hey_computer.onnx'),
      label: 'Hey Computer',
      source: 'trained',
      metrics: { recall: 0.52, falsePositivesPerHour: 0.8 },
    });
  });

  it('runs train.sh in WSL and turns its JSON lines into progress, then the finished model', async () => {
    const { trainer, child, spawnFn, models, jobs } = setup();

    const started = trainer.start({ phrase: 'Hey Computer', nearMisses: ['the computer', '!!'] });

    expect(started).toMatchObject({ phrase: 'hey computer', slug: 'hey_computer', state: 'running' });
    const [command, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
    expect(command).toBe('wsl.exe');
    expect(args.slice(0, 4)).toEqual(['-d', 'Ubuntu-24.04', '--', 'bash']);
    expect(args[4]).toMatch(/scripts\/train\.sh$/);
    expect(args.slice(5)).toEqual(['hey computer', 'hey_computer', toWslPath(models), 'the computer']);

    child.stdout.write('some tool log line\n');
    child.stdout.write(line({ type: 'progress', stage: 'generate', progress: 0.5, overall: 0.25, message: 'Synthesizing' }));
    child.stdout.write(line({ type: 'done', metrics: { recall: 0.6, falsePositivesPerHour: 0.5, accuracy: 0.8 } }));
    await flush();
    child.emit('close', 0);

    expect(jobs.find((job) => job.stage === 'generate')).toMatchObject({ stageProgress: 0.5, overall: 0.25 });
    expect(jobs.at(-1)).toMatchObject({
      state: 'done',
      overall: 1,
      modelId: path.join(models, 'hey_computer.onnx'),
      metrics: { recall: 0.6, falsePositivesPerHour: 0.5, accuracy: 0.8 },
    });
  });

  it('reports a failure with the error line, and refuses a second run while one is going', async () => {
    const { trainer, child, jobs } = setup();
    trainer.start({ phrase: 'hey computer' });
    expect(() => trainer.start({ phrase: 'hey robot' })).toThrow('Already training');

    child.stdout.write(line({ type: 'error', message: 'disk full' }));
    await flush();
    child.emit('close', 1);

    expect(jobs.at(-1)).toMatchObject({ state: 'failed', error: 'disk full' });
    expect(() => trainer.start({ phrase: 'hey robot' })).not.toThrow();
  });

  it('treats an exit without a result as a failure', async () => {
    const { trainer, child, jobs } = setup();
    trainer.start({ phrase: 'hey computer' });
    child.stderr.write('Traceback...\nRuntimeError: boom\n');
    await flush();
    child.emit('close', 1);
    expect(jobs.at(-1)?.state).toBe('failed');
    expect(jobs.at(-1)?.error).toContain('RuntimeError: boom');
  });

  it('cancels: kills the process and stops the Linux side', async () => {
    const { trainer, child, execFileFn, jobs } = setup();
    trainer.start({ phrase: 'hey computer' });
    await trainer.cancel();
    expect(child.kill).toHaveBeenCalled();
    expect((execFileFn.mock.calls.at(-1)?.[1] as string[]).at(-1)).toContain('pkill -f train_wake_word.py');
    expect(jobs.at(-1)?.state).toBe('cancelled');
  });

  it('rejects a phrase that cannot be trained', () => {
    const { trainer } = setup();
    expect(() => trainer.start({ phrase: 'hi' })).toThrow('3–40 letters');
  });

  it('says whether WSL has the tools and data, or why training is unavailable', async () => {
    expect(await setup({ wslOutput: 'installed\n' }).trainer.status()).toMatchObject({
      available: true,
      installed: true,
      dataReady: false,
    });
    expect(await setup({ wslOutput: 'installed\ndata\n' }).trainer.status()).toMatchObject({ dataReady: true });
    expect(await setup({ platform: 'linux' }).trainer.status()).toMatchObject({ available: false });
    expect((await setup({ wslError: new Error('no distro') }).trainer.status()).reason).toContain('no distro');
  });
});
