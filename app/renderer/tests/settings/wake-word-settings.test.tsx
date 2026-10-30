import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from '../../../main/src/config/provider-settings.js';
import type { WakeWordModelInfo, WakeWordTrainingJob } from '../../../main/src/wake-word/training/types.js';
import type { WakeWordBridge } from '../../src/preload-api.js';
import { ProviderSettingsPanel } from '../../src/settings/provider-settings-panel.js';
import { describeMetrics } from '../../src/settings/wake-word-settings.js';

const models: WakeWordModelInfo[] = [
  { id: 'hey_echo', label: 'Hey Echo', source: 'bundled' },
  { id: 'hey_jarvis', label: 'Hey Jarvis', source: 'bundled' },
  {
    id: 'C:\\data\\wake-words\\hey_computer.onnx',
    label: 'Hey Computer',
    source: 'trained',
    phrase: 'hey computer',
    metrics: { recall: 0.52, falsePositivesPerHour: 0.8 },
  },
];

function job(overrides: Partial<WakeWordTrainingJob>): WakeWordTrainingJob {
  return {
    phrase: 'hey robot',
    slug: 'hey_robot',
    state: 'running',
    stage: 'generate',
    stageProgress: 0.5,
    overall: 0.25,
    message: 'Synthesizing positive clips for training',
    startedAt: 0,
    ...overrides,
  };
}

function bridge(statusOverrides: Partial<Awaited<ReturnType<NonNullable<WakeWordBridge['trainingStatus']>>>> = {}) {
  let progress: ((job: WakeWordTrainingJob) => void) | null = null;
  const api: WakeWordBridge = {
    onWake: vi.fn(() => () => undefined),
    listModels: vi.fn(async () => models),
    trainingStatus: vi.fn(async () => ({ available: true, installed: true, dataReady: true, job: null, ...statusOverrides })),
    train: vi.fn(async (request) => job({ phrase: request.phrase.toLowerCase(), stage: null, overall: 0 })),
    cancelTraining: vi.fn(async () => undefined),
    onTrainingProgress: vi.fn((listener) => {
      progress = listener;
      return () => undefined;
    }),
  };
  return { api, emit: (next: WakeWordTrainingJob) => act(() => progress?.(next)) };
}

function renderPanel(api: WakeWordBridge, onSave = vi.fn().mockResolvedValue(undefined)) {
  const settings: ProviderSettings = structuredClone(DEFAULT_PROVIDER_SETTINGS);
  render(
    <ProviderSettingsPanel
      settings={settings}
      hasApiKey={false}
      voiceStatus={null}
      motionStatus={null}
      onSave={onSave}
      wakeWordBridge={api}
      activeWakeWordModel="hey_echo"
    />,
  );
  return onSave;
}

describe('wake word settings', () => {
  it('lists the bundled and trained wake words, shows metrics, and saves the choice', async () => {
    const { api } = bridge();
    const onSave = renderPanel(api);

    const select = (await screen.findByLabelText('Wake word')) as HTMLSelectElement;
    await waitFor(() => expect(select.options).toHaveLength(4));
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      'Default (Hey Echo)',
      'Hey Echo',
      'Hey Jarvis',
      'Hey Computer (trained here)',
    ]);

    fireEvent.change(select, { target: { value: models[2]!.id } });
    expect(screen.getByText(/52% recall, 0.80 false wakes per hour/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ wakeWord: { model: models[2]!.id } }));
  });

  it('trains a new wake word with near-misses and shows its progress, then refreshes the list', async () => {
    const { api, emit } = bridge();
    renderPanel(api);

    fireEvent.change(await screen.findByLabelText('New wake phrase'), { target: { value: 'Hey Robot' } });
    fireEvent.change(screen.getByLabelText(/should not wake her/), { target: { value: 'the robot, robo cop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Train wake word' }));
    await waitFor(() => expect(api.train).toHaveBeenCalledWith({ phrase: 'Hey Robot', nearMisses: ['the robot', 'robo cop'] }));
    expect(screen.getByRole('button', { name: 'Cancel training' })).toBeInTheDocument();

    emit(job({}));
    expect(screen.getByText(/Synthesizing clips, 25% overall/)).toBeInTheDocument();

    emit(job({ state: 'done', overall: 1, finishedAt: 90 * 60_000, metrics: { recall: 0.6, falsePositivesPerHour: 0.5 } }));
    expect(screen.getByText(/Trained “hey robot” in 90 min: 60% recall/)).toBeInTheDocument();
    await waitFor(() => expect(api.listModels).toHaveBeenCalledTimes(2));
  });

  it('warns about the first-run download, and explains when training is unavailable', async () => {
    const first = bridge({ installed: false, dataReady: false });
    renderPanel(first.api);
    expect(await screen.findByText(/downloads about 20 GB/)).toBeInTheDocument();
  });

  it('says why training is unavailable', async () => {
    const { api } = bridge({ available: false, reason: 'Training runs in WSL, so it needs Windows.' });
    renderPanel(api);
    expect(await screen.findByText(/unavailable here: Training runs in WSL/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Train wake word' })).toBeNull();
  });

  it('describes metrics only when there are some', () => {
    expect(describeMetrics(undefined)).toBeNull();
    expect(describeMetrics({ recall: 0.834 })).toBe('83% recall (openWakeWord validation)');
  });
});
