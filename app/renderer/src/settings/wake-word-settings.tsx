/**
 * The Settings page's wake word group: pick one of the known wake words (bundled or trained here)
 * and train new ones. Training runs in WSL through the main process (wake-word-trainer.ts).
 */
import { useCallback, useEffect, useState } from 'react';
import type { WakeWordBridge } from '../preload-api.js';
import type {
  WakeWordMetrics,
  WakeWordModelInfo,
  WakeWordTrainingJob,
  WakeWordTrainingStage,
  WakeWordTrainingStatus,
} from '../../../main/src/wake-word/training/types.js';

const STAGE_LABELS: Record<WakeWordTrainingStage, string> = {
  setup: 'Installing the training tools',
  download: 'Downloading training data',
  generate: 'Synthesizing clips',
  extra: 'Synthesizing near-miss clips',
  augment: 'Adding noise and reverb',
  train: 'Training',
};

export function describeMetrics(metrics: WakeWordMetrics | undefined): string | null {
  if (!metrics || typeof metrics.recall !== 'number') {
    return null;
  }
  const recall = `${Math.round(metrics.recall * 100)}% recall`;
  const falseWakes =
    typeof metrics.falsePositivesPerHour === 'number'
      ? `, ${metrics.falsePositivesPerHour.toFixed(2)} false wakes per hour`
      : '';
  return `${recall}${falseWakes} (openWakeWord validation)`;
}

export interface WakeWordModelPickerProps {
  /** The saved setting: a model id, or '' for WAKE_WORD_MODEL / the default. */
  value: string;
  onChange(value: string): void;
  /** The model running now, which '' resolves to. */
  activeModel: string | null;
  models: WakeWordModelInfo[];
  disabled: boolean;
}

export function WakeWordModelPicker({ value, onChange, activeModel, models, disabled }: WakeWordModelPickerProps) {
  const known = models.some((model) => model.id === value);
  const selected = models.find((model) => model.id === (value || activeModel));
  const defaultLabel = models.find((model) => model.id === activeModel)?.label;
  const metrics = describeMetrics(selected?.metrics);
  return (
    <div className="control">
      <label htmlFor="settings-wake-word-model">Wake word</label>
      <select id="settings-wake-word-model" value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
        <option value="">{defaultLabel && !value ? `Default (${defaultLabel})` : 'Default (WAKE_WORD_MODEL or Hey Echo)'}</option>
        {value && !known ? <option value={value}>{value} (missing)</option> : null}
        {models.map((model) => (
          <option key={model.id} value={model.id}>
            {model.label}
            {model.source === 'trained' ? ' (trained here)' : ''}
          </option>
        ))}
      </select>
      {metrics ? <p className="kiosk__helper">{metrics}</p> : null}
    </div>
  );
}

export interface WakeWordTrainingPanelProps {
  bridge: WakeWordBridge | undefined;
  /** A model finished training: refresh the list. */
  onTrained(job: WakeWordTrainingJob): void;
  now?: () => number;
}

export function WakeWordTrainingPanel({ bridge, onTrained, now = Date.now }: WakeWordTrainingPanelProps) {
  const [status, setStatus] = useState<WakeWordTrainingStatus | null>(null);
  const [job, setJob] = useState<WakeWordTrainingJob | null>(null);
  const [phrase, setPhrase] = useState('');
  const [nearMisses, setNearMisses] = useState('');
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!bridge?.trainingStatus) {
      return;
    }
    try {
      const next = await bridge.trainingStatus();
      setStatus(next);
      setJob(next.job);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [bridge]);

  useEffect(() => {
    void refresh();
    return bridge?.onTrainingProgress?.((next) => {
      setJob(next);
      if (next.state === 'done') {
        onTrained(next);
        void refresh();
      }
    });
  }, [bridge, refresh, onTrained]);

  if (!bridge?.train) {
    return null;
  }
  if (status && !status.available) {
    return <p className="kiosk__helper">Training a new wake word is unavailable here: {status.reason}</p>;
  }

  const running = job?.state === 'running';
  const start = async () => {
    setError(null);
    try {
      const misses = nearMisses
        .split(/[,\n]/)
        .map((entry) => entry.trim())
        .filter(Boolean);
      setJob(await bridge.train!({ phrase, nearMisses: misses }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return (
    <div className="wakeWordTraining" aria-label="Train a new wake word">
      <p className="kiosk__helper">
        Train your own wake word. Training synthesizes thousands of spoken clips of the phrase and of near-misses, then trains a
        model in WSL. It takes about 1.5 hours on this machine.
        {status && (!status.installed || !status.dataReady)
          ? ' The first run also installs the training tools and downloads about 20 GB of training data.'
          : ''}
      </p>
      <div className="control">
        <label htmlFor="settings-wake-word-phrase">New wake phrase</label>
        <input
          id="settings-wake-word-phrase"
          type="text"
          value={phrase}
          placeholder="hey echo"
          onChange={(event) => setPhrase(event.target.value)}
          disabled={running}
        />
      </div>
      <div className="control">
        <label htmlFor="settings-wake-word-near-misses">Phrases that should not wake her (optional)</label>
        <input
          id="settings-wake-word-near-misses"
          type="text"
          value={nearMisses}
          placeholder="the echo, eco mode"
          onChange={(event) => setNearMisses(event.target.value)}
          disabled={running}
        />
      </div>
      <div className="secretCard__actions">
        <button type="button" onClick={() => void start()} disabled={running || phrase.trim().length < 3}>
          Train wake word
        </button>
        {running ? (
          <button type="button" onClick={() => void bridge.cancelTraining?.()}>
            Cancel training
          </button>
        ) : null}
      </div>
      {job ? <TrainingProgress job={job} now={now} /> : null}
      {error ? (
        <p className="kiosk__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function TrainingProgress({ job, now }: { job: WakeWordTrainingJob; now: () => number }) {
  const minutes = Math.round(((job.finishedAt ?? now()) - job.startedAt) / 60000);
  if (job.state === 'done') {
    const metrics = describeMetrics(job.metrics);
    return (
      <p role="status" className="kiosk__info">
        Trained “{job.phrase}” in {minutes} min{metrics ? `: ${metrics}` : ''}. Choose it above and save to use it.
      </p>
    );
  }
  if (job.state === 'failed' || job.state === 'cancelled') {
    return (
      <p role={job.state === 'failed' ? 'alert' : 'status'} className={job.state === 'failed' ? 'kiosk__error' : 'kiosk__info'}>
        {job.state === 'failed' ? `Training “${job.phrase}” failed: ${job.error ?? job.message}` : `Training “${job.phrase}” was cancelled.`}
      </p>
    );
  }
  const percent = Math.round(job.overall * 100);
  const stage = job.stage ? STAGE_LABELS[job.stage] : 'Starting';
  const counted = job.stage !== 'setup' && job.stage !== 'download';
  return (
    <div role="status" className="wakeWordTraining__progress">
      <progress max={100} value={counted ? percent : undefined} aria-label={`Training “${job.phrase}”`} />
      <p className="kiosk__helper">
        Training “{job.phrase}”: {stage}
        {counted ? `, ${percent}% overall` : ''} ({minutes} min so far). {job.message}
      </p>
    </div>
  );
}
