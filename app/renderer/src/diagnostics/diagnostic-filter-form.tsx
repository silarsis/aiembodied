import type { FormEvent } from 'react';
import type {
  DiagnosticFilter,
  DiagnosticHealth,
} from '../../../main/src/shared/diagnostics/types.js';

const PRESETS = [
  { key: 'all', label: 'All activity', filter: {} },
  { key: 'echo', label: 'Echo', filter: { avatarId: 'echo' } },
  { key: 'problems', label: 'Problems', filter: { problems: true } },
  { key: 'voice', label: 'Voice', filter: { component: 'local-voice' } },
  { key: 'background', label: 'Background activity', filter: { component: 'agent-time' } },
] satisfies readonly { key: string; label: string; filter: DiagnosticFilter }[];

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
const OUTCOMES = [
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
] as const;
const KINDS = ['log', 'activity', 'span', 'source-health'] as const;

export function DiagnosticFilterForm({
  health,
  apply,
}: {
  health?: DiagnosticHealth;
  apply(filter: DiagnosticFilter): void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const preset = PRESETS.find((item) => item.key === fields.get('preset'))?.filter ?? {};
    const level = LEVELS.find((item) => item === fields.get('level'));
    const kind = KINDS.find((item) => item === fields.get('kind'));
    const outcome = OUTCOMES.find((item) => item === fields.get('outcome'));
    const agent = text(fields, 'avatarId');
    const component = text(fields, 'component');
    apply({
      ...preset,
      ...(agent && { avatarId: agent }),
      ...(component && { component }),
      sourceId: text(fields, 'sourceId'),
      nodeId: text(fields, 'nodeId'),
      placeId: text(fields, 'placeId'),
      service: text(fields, 'service'),
      workflowId: text(fields, 'workflowId'),
      kind,
      level,
      outcome,
      search: text(fields, 'search'),
      afterTime: time(fields, 'afterTime'),
      before: time(fields, 'before'),
    });
  }

  const sources = [...new Set(health?.sources.map((source) => source.sourceId))].sort();
  const nodes = [...new Set(health?.sources.map((source) => source.nodeId))].sort();
  return (
    <form className="diagnostics__filters" onSubmit={submit}>
      <div className="diagnostics__fields">
        <label>
          Saved view
          <select name="preset">
            {PRESETS.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="diagnostics__grow">
          Search messages
          <input type="search" name="search" maxLength={256} placeholder="Search logs" />
        </label>
        <button type="submit">Apply filters</button>
      </div>
      <details>
        <summary>More filters</summary>
        <div className="diagnostics__fields">
          <label>
            Agent ID <input name="avatarId" maxLength={256} />
          </label>
          <label>
            Component <input name="component" maxLength={256} />
          </label>
          <label>
            Source <input name="sourceId" maxLength={256} list="diagnostics-sources" />
          </label>
          <datalist id="diagnostics-sources">
            {sources.map((source) => (
              <option key={source} value={source} />
            ))}
          </datalist>
          <label>
            Machine <input name="nodeId" maxLength={256} list="diagnostics-machines" />
          </label>
          <datalist id="diagnostics-machines">
            {nodes.map((node) => (
              <option key={node} value={node} />
            ))}
          </datalist>
          <label>
            Room <input name="placeId" maxLength={256} />
          </label>
          <label>
            Service <input name="service" maxLength={256} />
          </label>
          <label>
            Workflow ID <input name="workflowId" maxLength={256} />
          </label>
          <Choice label="Severity" name="level" choices={LEVELS} />
          <Choice label="Outcome" name="outcome" choices={OUTCOMES} />
          <Choice label="Record kind" name="kind" choices={KINDS} />
          <label>
            From <input name="afterTime" type="datetime-local" />
          </label>
          <label>
            Until <input name="before" type="datetime-local" />
          </label>
        </div>
      </details>
    </form>
  );
}

function Choice({
  label,
  name,
  choices,
}: {
  label: string;
  name: string;
  choices: readonly string[];
}) {
  return (
    <label>
      {label}
      <select name={name}>
        <option value="">Any</option>
        {choices.map((choice) => (
          <option key={choice} value={choice}>
            {choice}
          </option>
        ))}
      </select>
    </label>
  );
}

function text(data: FormData, key: string): string | undefined {
  const item = data.get(key);
  return typeof item === 'string' ? item.trim() || undefined : undefined;
}

function time(data: FormData, key: string): number | undefined {
  const item = text(data, key);
  if (!item) return;
  const at = Date.parse(item);
  return Number.isFinite(at) ? at : undefined;
}
