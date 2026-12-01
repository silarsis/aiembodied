import type { ServerProbe } from '../../../main/src/shared/config/model-server-probe-types.js';

export function StatusDot({ probe }: { probe?: ServerProbe | 'checking' }) {
  const state = !probe ? 'unknown' : probe === 'checking' ? 'checking' : probe.status;
  const label =
    state === 'up'
      ? 'Running'
      : state === 'down'
        ? 'Not reachable'
        : state === 'needs-key'
          ? 'Needs a key'
          : state === 'error'
            ? 'Not ready'
            : state === 'checking'
              ? 'Checking'
              : 'Not checked';
  return (
    <span className={`modelsDialog__dot is-${state}`} title={label} aria-label={label} role="img" />
  );
}

/** A rail entry's dot: its server's status, 'off' for a use with no server, 'none' for no dot. */
export type RailStatus = ServerProbe | 'checking' | 'off' | 'none' | undefined;

export function RailItem({
  current,
  onClick,
  label,
  chip,
  status,
}: {
  current: boolean;
  onClick(): void;
  label: string;
  chip?: string;
  status?: RailStatus;
}) {
  return (
    <button type="button" className="modelsDialog__item" aria-current={current} onClick={onClick}>
      {status === 'none' ? (
        <span className="modelsDialog__dot is-none" aria-hidden="true" />
      ) : status === 'off' ? (
        <span className="modelsDialog__dot is-off" title="Off" aria-label="Off" role="img" />
      ) : (
        <StatusDot probe={status} />
      )}
      <span>{label}</span>
      {chip ? <small>{chip}</small> : null}
    </button>
  );
}
