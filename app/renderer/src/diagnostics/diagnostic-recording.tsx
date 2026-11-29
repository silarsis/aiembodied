import { useEffect, useState, type FormEvent } from 'react';
import type {
  DiagnosticCaptureSettings,
  DiagnosticHealth,
  DiagnosticSourceHealth,
  DiagnosticsBridge,
} from '../../../main/src/shared/diagnostics/types.js';

const LEVELS = ['debug', 'info', 'warn', 'error', 'off'] as const;

export function DiagnosticRecording({
  api,
  health,
  update,
}: {
  api: DiagnosticsBridge;
  health: DiagnosticHealth;
  update(health: DiagnosticHealth): void;
}) {
  const [draft, setDraft] = useState<DiagnosticCaptureSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const settings = draft ?? health.capture;
  const running = useDetailedCaptureActive(health.detailedUntil);

  async function submit(action: Promise<DiagnosticHealth>, clearDraft = false) {
    setBusy(true);
    setError(null);
    try {
      const updated = await action;
      if (clearDraft) setDraft(null);
      update(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  function addRule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const level = LEVELS.find((value) => value === data.get('overrideLevel'));
    const sourceId = readLabel(data, 'sourceId');
    const component = readLabel(data, 'component');
    const avatarId = readLabel(data, 'avatarId');
    if (!level || (!sourceId && !component && !avatarId)) {
      setError('Choose a source, component or agent for the override.');
      return;
    }
    setDraft({
      ...settings,
      overrides: [...settings.overrides, { level, sourceId, component, avatarId }],
    });
    setError(null);
    form.reset();
  }

  return (
    <div className="diagnostics__recording">
      <section aria-label="Capture settings">
        <h3>Capture settings</h3>
        <div className="diagnostics__fields">
          <label>
            Default recording level
            <select
              value={settings.level}
              disabled={busy}
              onChange={(event) => {
                const level = LEVELS.find((item) => item === event.target.value);
                if (level) setDraft({ ...settings, level });
              }}
            >
              {LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
          <label className="diagnostics__checkbox">
            <input
              type="checkbox"
              checked={settings.includeContent}
              disabled={busy}
              onChange={(event) => {
                setDraft({ ...settings, includeContent: event.target.checked });
              }}
            />
            Record supplied prompt, transcript and tool content
          </label>
          <button
            type="button"
            disabled={busy || !draft}
            onClick={() => {
              const { level, overrides, includeContent } = settings;
              void submit(api.setCapturePolicy({ level, overrides, includeContent }), true);
            }}
          >
            Save recording settings
          </button>
        </div>
        {settings.overrides.length > 0 && (
          <ul className="diagnostics__compact">
            {settings.overrides.map((rule, index) => (
              <li key={JSON.stringify([index, rule])}>
                <span>
                  {[rule.sourceId, rule.component, rule.avatarId].filter(Boolean).join(' / ')} ·{' '}
                  {rule.level}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    setDraft({
                      ...settings,
                      overrides: settings.overrides.filter((_, current) => current !== index),
                    })
                  }
                >
                  Remove rule
                </button>
              </li>
            ))}
          </ul>
        )}
        <form className="diagnostics__fields" onSubmit={addRule}>
          <label>
            Source override <input name="sourceId" maxLength={256} />
          </label>
          <label>
            Component override <input name="component" maxLength={256} />
          </label>
          <label>
            Agent override <input name="avatarId" maxLength={256} />
          </label>
          <label>
            Override level
            <select name="overrideLevel">
              {LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={busy || settings.overrides.length >= 64}>
            Add rule
          </button>
        </form>
        <div className="diagnostics__fields">
          <button
            type="button"
            disabled={busy}
            onClick={() => void submit(api.setDetailedCapture(running ? 0 : 5))}
          >
            {running ? 'Stop detailed capture' : 'Capture detail for 5 minutes'}
          </button>
          {running && health.detailedUntil && (
            <span>
              Detail recording ends at {new Date(health.detailedUntil).toLocaleTimeString()}.
            </span>
          )}
        </div>
        {error && (
          <p role="alert" className="diagnostics__error">
            {error}
          </p>
        )}
      </section>
      <section aria-label="Source health">
        <h3>Source health</h3>
        <p className="diagnostics__muted">
          {health.storedRecords.toLocaleString()} records · {formatBytes(health.storageBytes)}{' '}
          stored · {health.queuedRecords.toLocaleString()} queued
        </p>
        {health.sources.length === 0 ? (
          <p>No source has reported yet.</p>
        ) : (
          <ul className="diagnostics__sources">
            {health.sources.map((source) => (
              <SourceStatus key={`${source.nodeId}/${source.sourceId}`} source={source} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function SourceStatus({ source }: { source: DiagnosticSourceHealth }) {
  return (
    <li>
      <strong>{source.sourceId}</strong> · {source.status} · collector level{' '}
      {source.requestedCaptureLevel}
      {source.coverageGap && (
        <div className="diagnostics__error">Source reported missing records</div>
      )}
      <div className="diagnostics__muted">
        {source.nodeId} · Received {showTime(source.lastReceivedAt)} · Saved position{' '}
        {showTime(source.lastCheckpointAt)}
      </div>
      {Boolean(source.backlog || source.droppedRecords || source.rejectedRecords) && (
        <div>
          {source.backlog} queued · {source.droppedRecords} dropped · {source.rejectedRecords}{' '}
          rejected
        </div>
      )}
      {source.error && <p className="diagnostics__error">{source.error}</p>}
    </li>
  );
}

function useDetailedCaptureActive(until: number | null) {
  const [observed, setObserved] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(() => setObserved(Date.now()), Math.max(0, until - Date.now() + 10));
    return () => clearTimeout(timer);
  }, [until]);
  return until !== null && until > observed && until > Date.now();
}

function readLabel(data: FormData, key: string): string | undefined {
  const value = data.get(key);
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function showTime(value: number | null) {
  return value === null ? 'never' : new Date(value).toLocaleString();
}

function formatBytes(bytes: number) {
  return `${(bytes / (1024 * 1024)).toLocaleString(undefined, { maximumFractionDigits: 1 })} MiB`;
}
