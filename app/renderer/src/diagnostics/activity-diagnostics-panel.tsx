import { useState } from 'react';
import type {
  DiagnosticActivity,
  DiagnosticFilter,
  DiagnosticRecord,
} from '../../../main/src/shared/diagnostics/types.js';
import type { PreloadApi } from '../preload-api.js';
import { DiagnosticFilterForm } from './diagnostic-filter-form.js';
import { DiagnosticObservers } from './diagnostic-observers.js';
import { DiagnosticRecording } from './diagnostic-recording.js';
import { useDiagnosticFeed } from './use-diagnostic-feed.js';
import { useDiagnosticTrace } from './use-diagnostic-trace.js';
import './diagnostics.css';

type Section = 'Activity' | 'Logs' | 'Recording';
const SECTIONS: Section[] = ['Activity', 'Logs', 'Recording'];

export function ActivityDiagnosticsPanel({
  bridge,
  active,
}: {
  bridge?: Pick<PreloadApi, 'diagnostics' | 'diagnosticObservers'>;
  active: boolean;
}) {
  const api = bridge?.diagnostics;
  const observersApi = bridge?.diagnosticObservers;
  const [section, setSection] = useState<Section>('Activity');
  const [filter, setFilter] = useState<DiagnosticFilter>({});
  const [paused, setPaused] = useState(false);
  const [exportStatus, setExportStatus] = useState<{
    busy?: boolean;
    error?: string;
    description?: string;
  }>({});
  const { feed, gap, error, reconnect, historyBusy, loadOlder, updateHealth } = useDiagnosticFeed(
    api,
    active,
    paused,
    filter,
  );
  const { trace, open, loadMore, close } = useDiagnosticTrace(api);

  async function saveExport() {
    if (!api || !feed) return;
    setExportStatus({ busy: true });
    try {
      // Export is an explicit copy of retained metadata, with its own bounded page and coverage.
      const selection = {
        ...filter,
        classification: 'metadata',
        limit: 500,
      } satisfies DiagnosticFilter;
      const page = trace
        ? await api.query({
            ...selection,
            activityId: trace.kind === 'Activity' ? trace.lookup : undefined,
            traceId: trace.kind === 'Trace' ? trace.lookup : undefined,
          })
        : await api.query(selection);
      const { health } = feed;
      const document = {
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        filter: selection,
        ...(trace && { selection: { kind: trace.kind, id: trace.lookup } }),
        coverage: {
          generation: page.generation,
          cursor: page.cursor,
          gap: page.gapReason ?? gap,
          limited: page.hasMore,
          oldestAvailableAt: health.oldestAt,
          latestReceivedAt: health.lastReceivedAt,
          sources: health.sources,
        },
        capture: health.capture,
        records: page.records,
      };
      downloadExport(document);
      setExportStatus({
        description: `Exported ${page.records.length} records${page.hasMore ? ' (more matching records are retained)' : ''}.`,
      });
    } catch (reason) {
      setExportStatus({ error: reason instanceof Error ? reason.message : String(reason) });
    }
  }

  function choose(next: Section) {
    close();
    setSection(next);
  }

  function inspectRecord(record: DiagnosticRecord) {
    if (record.traceId) open(record.traceId, 'Trace');
    else if (record.activityId) open(record.activityId, 'Activity');
  }

  const health = feed?.health;
  return (
    <section
      className="diagnostics"
      aria-label="Activity and diagnostics"
      data-testid="activity-diagnostics"
    >
      <header className="diagnostics__header">
        <h2>Activity &amp; Diagnostics</h2>
        {api && (
          <div className="diagnostics__fields">
            <button type="button" onClick={() => setPaused(!paused)}>
              {paused ? 'Resume following' : 'Pause following'}
            </button>
            <button
              type="button"
              onClick={() => void saveExport()}
              disabled={!feed || exportStatus.busy}
            >
              Export metadata
            </button>
            <span className="diagnostics__muted">
              {paused
                ? 'Following paused'
                : error
                  ? 'Disconnected'
                  : feed
                    ? 'Following live'
                    : 'Connecting'}
            </span>
          </div>
        )}
      </header>
      {!api && <p>Diagnostics is unavailable on this screen.</p>}
      {api && (
        <>
          {error && (
            <div className="diagnostics__notice" role="alert">
              Could not connect to diagnostics. {error}{' '}
              <button type="button" onClick={reconnect}>
                Reconnect
              </button>
            </div>
          )}
          {gap && (
            <p className="diagnostics__notice" role="status">
              {gap === 'expired'
                ? 'Some retained history expired while you were away.'
                : 'The diagnostics store was reset. The timeline has been refreshed.'}
            </p>
          )}
          {health?.status === 'degraded' && (
            <p className="diagnostics__notice" role="status">
              Collection is degraded. {health.droppedRecords} dropped · {health.rejectedRecords}{' '}
              rejected
              {health.error && ` · ${health.error}`}
            </p>
          )}
          {exportStatus.error && (
            <p role="alert" className="diagnostics__error">
              {exportStatus.error}
            </p>
          )}
          {exportStatus.description && (
            <p role="status" className="diagnostics__muted">
              {exportStatus.description}
            </p>
          )}
          <nav className="diagnostics__sections" aria-label="Diagnostics sections">
            {SECTIONS.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={section === item && !trace}
                onClick={() => choose(item)}
              >
                {item}
              </button>
            ))}
          </nav>
          {!trace && section !== 'Recording' && (
            <DiagnosticFilterForm health={health} apply={setFilter} />
          )}
          {!trace && !feed && !error && (
            <p className="diagnostics__muted">Loading retained diagnostics…</p>
          )}

          {trace && (
            <section aria-label={`${trace.kind} details`}>
              <header className="diagnostics__header">
                <h3>{trace.kind} details</h3>
                <button type="button" onClick={close}>
                  Back to {section.toLowerCase()}
                </button>
              </header>
              <p className="diagnostics__muted">{trace.lookup}</p>
              {trace.incomplete && (
                <p className="diagnostics__notice">This trace has incomplete coverage.</p>
              )}
              {trace.clipped && (
                <p className="diagnostics__muted">Showing the last 500 loaded trace records.</p>
              )}
              {trace.error && (
                <p role="alert" className="diagnostics__error">
                  {trace.error}
                </p>
              )}
              <RecordList records={trace.records} chronological showParents />
              {trace.busy && <p className="diagnostics__muted">Loading related records…</p>}
              {!trace.busy && !trace.error && trace.records.length === 0 && (
                <p>No related records are retained.</p>
              )}
              {trace.more && (
                <button type="button" onClick={loadMore} disabled={trace.busy}>
                  Load more trace records
                </button>
              )}
              {trace.error && !trace.more && (
                <button type="button" onClick={loadMore} disabled={trace.busy}>
                  Retry trace
                </button>
              )}
            </section>
          )}
          {!trace && feed && section === 'Activity' && (
            <section aria-label="Activity timeline">
              <ActivityList
                items={feed.activities.filter((item) => item.active)}
                name="Open activities"
                open={open}
              />
              <ActivityList
                items={feed.activities.filter((item) => !item.active)}
                name="Completed and interrupted"
                open={open}
              />
              {feed.hasMoreActivities && (
                <p className="diagnostics__muted">
                  Use filters or Logs to find earlier activities.
                </p>
              )}
            </section>
          )}
          {!trace && feed && section === 'Logs' && (
            <section aria-label="Diagnostic logs">
              <RecordList records={feed.records} inspect={inspectRecord} />
              {feed.records.length === 0 && <p>No matching logs are retained.</p>}
              {feed.hasMore && (
                <button
                  type="button"
                  disabled={historyBusy}
                  onClick={() => {
                    setPaused(true);
                    void loadOlder();
                  }}
                >
                  {historyBusy ? 'Loading history…' : 'Load earlier logs'}
                </button>
              )}
            </section>
          )}
          {!trace && section === 'Recording' && health && (
            <>
              <DiagnosticRecording api={api} health={health} update={updateHealth} />
              {observersApi && <DiagnosticObservers api={observersApi} active={active} />}
            </>
          )}
        </>
      )}
    </section>
  );
}

function ActivityList({
  items,
  name,
  open,
}: {
  items: DiagnosticActivity[];
  name: string;
  open(id: string, kind: 'Activity'): void;
}) {
  return (
    <>
      <h3>{name}</h3>
      {items.length === 0 ? (
        <p className="diagnostics__muted">No matching activities.</p>
      ) : (
        <ul className="diagnostics__list">
          {items.map((item) => (
            <li key={`${item.latest.nodeId}/${item.id}`} data-level={item.latest.level}>
              <div className="diagnostics__item">
                <div>
                  <strong>{item.latest.message}</strong>
                  <div className="diagnostics__muted">
                    {[item.latest.avatarId, item.latest.placeId, item.latest.outcome ?? 'unknown']
                      .filter(Boolean)
                      .join(' · ')}
                    {' · '}
                    {new Date(item.firstObservedAt).toLocaleString()}
                    {item.incomplete && !item.active && ' · incomplete'}
                  </div>
                </div>
                <button type="button" onClick={() => open(item.id, 'Activity')}>
                  Inspect activity
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function RecordList({
  records,
  inspect,
  chronological,
  showParents,
}: {
  records: DiagnosticRecord[];
  inspect?(record: DiagnosticRecord): void;
  chronological?: boolean;
  showParents?: boolean;
}) {
  const ordered = chronological ? records : [...records].reverse();
  const spans = showParents
    ? new Map(
        records.flatMap((row) =>
          row.kind === 'span' && row.spanId
            ? [[row.spanId, row] satisfies [string, DiagnosticRecord]]
            : [],
        ),
      )
    : undefined;
  return (
    <ol className="diagnostics__list">
      {ordered.map((record) => (
        <li
          key={record.sequence}
          data-level={record.level}
          style={{ marginInlineStart: `${spans ? depthFor(record, spans) : 0}rem` }}
        >
          <div className="diagnostics__item">
            <div>
              <strong>{record.message}</strong>
              <div className="diagnostics__muted">
                <time dateTime={new Date(record.occurredAt).toISOString()}>
                  {new Date(record.occurredAt).toLocaleString()}
                </time>
                {' · '}
                {[
                  record.avatarId,
                  record.sourceId,
                  record.component,
                  record.outcome ?? record.level,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                {record.durationMs !== undefined &&
                  ` · ${record.durationMs.toLocaleString(undefined, { maximumFractionDigits: 1 })} ms`}
                {record.truncated && ' · truncated'}
              </div>
            </div>
            {inspect && (record.traceId || record.activityId) && (
              <button type="button" onClick={() => inspect(record)}>
                Open trace
              </button>
            )}
          </div>
          <details>
            <summary>Record details</summary>
            <dl className="diagnostics__references">
              {record.eventName && (
                <>
                  <dt>Event</dt>
                  <dd>{record.eventName}</dd>
                </>
              )}
              {record.spanId && (
                <>
                  <dt>Span</dt>
                  <dd>{record.spanId}</dd>
                </>
              )}
              {record.parentSpanId && (
                <>
                  <dt>Parent span</dt>
                  <dd>{record.parentSpanId}</dd>
                </>
              )}
              {record.workflowId && (
                <>
                  <dt>Workflow</dt>
                  <dd>{record.workflowId}</dd>
                </>
              )}
              {record.workflowRunId && (
                <>
                  <dt>Workflow run</dt>
                  <dd>{record.workflowRunId}</dd>
                </>
              )}
              {record.workflowAttempt && (
                <>
                  <dt>Attempt</dt>
                  <dd>{record.workflowAttempt}</dd>
                </>
              )}
              {record.transactionId && (
                <>
                  <dt>Transaction</dt>
                  <dd>{record.transactionId}</dd>
                </>
              )}
            </dl>
            {Object.keys(record.attributes).length > 0 && (
              <pre>{JSON.stringify(record.attributes, null, 2)}</pre>
            )}
          </details>
        </li>
      ))}
    </ol>
  );
}

function depthFor(record: DiagnosticRecord, spans: Map<string, DiagnosticRecord>): number {
  const seen = new Set<string>();
  let parent = record.kind === 'span' ? record.parentSpanId : record.spanId;
  while (parent && !seen.has(parent) && seen.size < 5) {
    const span = spans.get(parent);
    if (!span) break;
    seen.add(parent);
    parent = span.parentSpanId;
  }
  return seen.size;
}

function downloadExport(data: object) {
  const file = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = window.document.createElement('a');
  link.href = url;
  link.download = 'aiembodied-diagnostics.json';
  window.document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
