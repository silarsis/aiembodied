import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DiagnosticFrame,
  DiagnosticHealth,
  DiagnosticRecord,
  DiagnosticSnapshot,
  DiagnosticsBridge,
} from '../../../main/src/shared/diagnostics/types.js';
import type { ObserverBridge } from '../../../main/src/shared/diagnostics/observer-types.js';
import { ActivityDiagnosticsPanel } from '../../src/diagnostics/activity-diagnostics-panel.js';

const since = 1_735_000_000_000;

function record(
  id: string,
  sequence: number,
  patch: Partial<DiagnosticRecord> = {},
): DiagnosticRecord {
  return {
    id,
    schemaVersion: 1,
    sourceId: 'app',
    sourceSequence: sequence,
    nodeId: 'bija',
    processInstanceId: 'process',
    occurredAt: since,
    receivedAt: since,
    sequence,
    kind: 'log',
    component: 'voice',
    message: id,
    level: 'info',
    classification: 'metadata',
    attributes: {},
    ...patch,
  };
}

function health(): DiagnosticHealth {
  return {
    status: 'ready',
    storedRecords: 10,
    storageBytes: 1024,
    queuedRecords: 0,
    droppedRecords: 0,
    rejectedRecords: 0,
    oldestAt: since,
    lastReceivedAt: since,
    generation: 'current',
    detailedUntil: null,
    observerEnabled: false,
    capture: {
      level: 'info',
      includeContent: false,
      overrides: [],
      version: 1,
      detailedUntil: null,
    },
    sources: [],
  };
}

function snapshot(patch: Partial<DiagnosticSnapshot> = {}): DiagnosticSnapshot {
  return {
    records: [],
    cursor: 'current:10',
    gap: false,
    hasMore: false,
    generation: 'current',
    activities: [],
    hasMoreActivities: false,
    health: health(),
    ...patch,
  };
}

function fakeBridge() {
  return {
    snapshot: vi.fn<DiagnosticsBridge['snapshot']>().mockResolvedValue(snapshot()),
    query: vi.fn<DiagnosticsBridge['query']>().mockResolvedValue(snapshot()),
    trace: vi
      .fn<DiagnosticsBridge['trace']>()
      .mockResolvedValue({ ...snapshot(), incomplete: false }),
    watch: vi.fn<DiagnosticsBridge['watch']>(() => new Promise<DiagnosticFrame>(() => undefined)),
    health: vi.fn<DiagnosticsBridge['health']>().mockResolvedValue(health()),
    setCapturePolicy: vi.fn<DiagnosticsBridge['setCapturePolicy']>().mockResolvedValue(health()),
    setDetailedCapture: vi
      .fn<DiagnosticsBridge['setDetailedCapture']>()
      .mockResolvedValue(health()),
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Activity & Diagnostics', () => {
  it('keeps an older open activity discoverable and pages its correlated trace', async () => {
    const api = fakeBridge();
    const older = record('Echo is waiting for approval', 1, {
      activityId: 'activity-1',
      avatarId: 'echo',
      outcome: 'waiting',
      kind: 'activity',
    });
    api.snapshot.mockResolvedValue(
      snapshot({
        records: [record('recent unrelated log', 10)],
        activities: [
          {
            id: 'activity-1',
            latest: older,
            firstObservedAt: since,
            hasObservedStart: true,
            active: true,
            incomplete: true,
          },
        ],
      }),
    );
    api.trace
      .mockResolvedValueOnce({
        ...snapshot({
          records: [record('Model request', 2, { kind: 'span', spanId: 'model-span' })],
          hasMore: true,
          cursor: 'current:2',
        }),
        incomplete: true,
      })
      .mockResolvedValueOnce({
        ...snapshot({
          records: [
            record('Tool approval', 3, {
              kind: 'span',
              spanId: 'tool-span',
              parentSpanId: 'model-span',
              durationMs: 42,
            }),
          ],
        }),
        incomplete: false,
      });
    render(<ActivityDiagnosticsPanel bridge={{ diagnostics: api }} active />);
    expect(await screen.findByText('Echo is waiting for approval')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect activity' }));
    expect(await screen.findByText('Model request')).toBeTruthy();
    expect(api.trace).toHaveBeenCalledWith('activity-1', 100, undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Load more trace records' }));
    expect(await screen.findByText('Tool approval')).toBeTruthy();
    expect(screen.getByText(/42 ms/)).toBeTruthy();
    expect(screen.getByText('Parent span')).toBeTruthy();
    expect(api.trace).toHaveBeenLastCalledWith('activity-1', 100, 'current:2');
    expect(screen.getByText('This trace has incomplete coverage.')).toBeTruthy();
  });

  it('applies Problems, source, agent, outcome and time filters and browses older matching logs', async () => {
    const api = fakeBridge();
    api.snapshot
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(
        snapshot({
          records: [record('Most recent selected failure', 12)],
          hasMore: true,
        }),
      )
      .mockResolvedValueOnce(snapshot({ records: [record('Earlier selected failure', 2)] }));
    render(<ActivityDiagnosticsPanel bridge={{ diagnostics: api }} active />);
    await screen.findByText('Following live');
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    fireEvent.change(screen.getByLabelText('Saved view'), { target: { value: 'problems' } });
    fireEvent.click(screen.getByText('More filters'));
    fireEvent.change(screen.getByLabelText('Agent ID'), { target: { value: 'sage' } });
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'speech' } });
    fireEvent.change(screen.getByLabelText('Outcome'), { target: { value: 'failed' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-28T09:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(await screen.findByText('Most recent selected failure')).toBeTruthy();
    expect(api.snapshot.mock.calls.at(-1)?.[0]).toMatchObject({
      problems: true,
      avatarId: 'sage',
      sourceId: 'speech',
      outcome: 'failed',
      afterTime: expect.any(Number),
    });
    expect(api.snapshot.mock.calls.at(-1)?.[0]?.level).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier logs' }));
    expect(await screen.findByText('Earlier selected failure')).toBeTruthy();
    expect(api.snapshot.mock.calls.at(-1)?.[0]).toMatchObject({
      beforeSequence: 12,
      avatarId: 'sage',
    });
    expect(screen.getByText('Following paused')).toBeTruthy();
  });

  it('resumes from the paused cursor and visibly handles expired history', async () => {
    const api = fakeBridge();
    const first = deferred<DiagnosticFrame>();
    api.watch.mockReturnValueOnce(first.promise).mockResolvedValueOnce({
      type: 'gap',
      cursor: 'current:10:15:0',
      reason: 'expired',
    });
    api.snapshot
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(snapshot({ cursor: 'current:18' }));
    render(<ActivityDiagnosticsPanel bridge={{ diagnostics: api }} active />);
    await waitFor(() => expect(api.watch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Pause following' }));
    await act(async () => {
      first.resolve({ type: 'progress', cursor: 'current:11', at: since });
    });
    expect(api.watch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Resume following' }));
    expect(
      await screen.findByText('Some retained history expired while you were away.'),
    ).toBeTruthy();
    await waitFor(() => expect(api.watch).toHaveBeenCalledTimes(3));
    expect(api.watch.mock.calls.map((call) => call[1])).toEqual([
      'current:10',
      'current:10',
      'current:18',
    ]);
  });

  it('preserves history when disconnected and reconnects from the last committed cursor', async () => {
    const api = fakeBridge();
    api.snapshot.mockResolvedValueOnce(snapshot({ records: [record('Retained record', 10)] }));
    api.watch.mockRejectedValueOnce(new Error('collector unavailable'));
    render(<ActivityDiagnosticsPanel bridge={{ diagnostics: api }} active />);
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Retained record')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(api.watch).toHaveBeenCalledTimes(2));
    expect(api.watch.mock.calls[1]?.[1]).toBe('current:10');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('reads and updates persisted capture settings, temporary detail and scoped observer access', async () => {
    const api = fakeBridge();
    const now = Date.now();
    const state = health();
    api.snapshot.mockResolvedValue(snapshot({ health: state }));
    api.setCapturePolicy.mockResolvedValue({
      ...state,
      capture: { ...state.capture, level: 'warn' },
    });
    api.setDetailedCapture.mockResolvedValue({ ...state, detailedUntil: now + 300_000 });
    const observer = {
      id: 'one',
      name: 'Monitor',
      createdAt: since,
      scope: { sourceId: 'speech', detail: false },
    };
    const observersApi = {
      list: vi.fn<ObserverBridge['list']>().mockResolvedValue([]),
      isEnabled: vi.fn<ObserverBridge['isEnabled']>().mockResolvedValue(true),
      create: vi
        .fn<ObserverBridge['create']>()
        .mockResolvedValue({ observer, token: 'copy-token' }),
      revoke: vi.fn<ObserverBridge['revoke']>().mockResolvedValue(true),
      setEnabled: vi.fn<ObserverBridge['setEnabled']>(),
    };
    render(
      <ActivityDiagnosticsPanel
        bridge={{ diagnostics: api, diagnosticObservers: observersApi }}
        active
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Recording' }));
    fireEvent.change(await screen.findByLabelText('Default recording level'), {
      target: { value: 'warn' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save recording settings' }));
    await waitFor(() =>
      expect(api.setCapturePolicy).toHaveBeenCalledWith({
        level: 'warn',
        overrides: [],
        includeContent: false,
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Capture detail for 5 minutes' }));
    expect(await screen.findByRole('button', { name: 'Stop detailed capture' })).toBeTruthy();
    fireEvent.click(screen.getByText('Agent observation access'));
    const access = screen.getByLabelText<HTMLInputElement>('Allow local agents to connect');
    await waitFor(() => expect(access.checked).toBe(true));
    fireEvent.change(screen.getByLabelText('Observer name'), { target: { value: 'Monitor' } });
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'speech' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create read-only credential' }));
    expect(await screen.findByText('copy-token')).toBeTruthy();
    expect(observersApi.create).toHaveBeenCalledWith(
      'Monitor',
      expect.objectContaining({ sourceId: 'speech', detail: false }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Hide token' }));
    expect(screen.queryByText('copy-token')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Monitor' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Revoke Monitor' })).toBeNull(),
    );
  });

  it('exports metadata through a bounded retained query and includes coverage', async () => {
    const api = fakeBridge();
    const createObjectURL = vi.fn<(blob: Blob) => string>().mockReturnValue('blob:metadata');
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = vi.fn();
      },
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    api.query.mockResolvedValue(
      snapshot({ records: [record('Exported metadata', 10)], hasMore: true }),
    );
    render(<ActivityDiagnosticsPanel bridge={{ diagnostics: api }} active />);
    await screen.findByText('Following live');
    fireEvent.click(screen.getByRole('button', { name: 'Export metadata' }));
    expect(await screen.findByText(/Exported 1 records/)).toBeTruthy();
    expect(api.query).toHaveBeenCalledWith({ classification: 'metadata', limit: 500 });
    const blob = createObjectURL.mock.calls[0]?.[0];
    if (!blob) throw new Error('No download was produced');
    const contents = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsText(blob);
    });
    expect(JSON.parse(contents)).toMatchObject({
      schemaVersion: 1,
      coverage: { limited: true, oldestAvailableAt: since, generation: 'current' },
      records: [{ message: 'Exported metadata' }],
    });
    expect(
      within(screen.getByRole('navigation', { name: 'Diagnostics sections' })).getByText('Logs'),
    ).toBeTruthy();
  });
});
