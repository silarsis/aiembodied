import type { FormEvent } from 'react';
import type { ObserverBridge } from '../../../main/src/shared/diagnostics/observer-types.js';
import { useDiagnosticObservers } from './use-diagnostic-observers.js';

export function DiagnosticObservers({ api, active }: { api: ObserverBridge; active: boolean }) {
  const observer = useDiagnosticObservers(api, active);

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void observer.create(value(data, 'name') ?? '', {
      avatarId: value(data, 'avatarId'),
      sourceId: value(data, 'sourceId'),
      placeId: value(data, 'placeId'),
      component: value(data, 'component'),
      detail: data.has('detail'),
    });
  }

  return (
    <details className="diagnostics__observers">
      <summary>Agent observation access</summary>
      <label className="diagnostics__checkbox">
        <input
          type="checkbox"
          checked={observer.enabled ?? false}
          disabled={observer.enabled === null || observer.busy}
          onChange={(event) => void observer.enable(event.target.checked)}
        />
        Allow local agents to connect
      </label>
      <form className="diagnostics__fields" onSubmit={create}>
        <label>
          Observer name <input name="name" required maxLength={80} />
        </label>
        <label>
          Agent ID <input name="avatarId" maxLength={256} />
        </label>
        <label>
          Source <input name="sourceId" maxLength={256} />
        </label>
        <label>
          Room <input name="placeId" maxLength={256} />
        </label>
        <label>
          Component <input name="component" maxLength={256} />
        </label>
        <label className="diagnostics__checkbox">
          <input type="checkbox" name="detail" /> Allow captured content
        </label>
        <button type="submit" disabled={observer.busy}>
          Create read-only credential
        </button>
      </form>
      {observer.error && (
        <p role="alert" className="diagnostics__error">
          {observer.error}{' '}
          <button type="button" onClick={observer.refresh}>
            Refresh access
          </button>
        </p>
      )}
      {observer.token && (
        <div role="status" className="diagnostics__token">
          <p>Copy this token now. It is shown once.</p>
          <code>{observer.token}</code>
          <button type="button" onClick={observer.hideToken}>
            Hide token
          </button>
        </div>
      )}
      <ul className="diagnostics__compact">
        {observer.observers.map((item) => (
          <li key={item.id}>
            <span>
              <strong>{item.name}</strong> ·{' '}
              {[item.scope.avatarId, item.scope.sourceId, item.scope.placeId, item.scope.component]
                .filter(Boolean)
                .join(' / ') || 'All sources'}{' '}
              · {item.scope.detail ? 'Captured content' : 'Metadata'}
            </span>
            <button
              type="button"
              aria-label={`Revoke ${item.name}`}
              disabled={observer.busy}
              onClick={() => void observer.revoke(item.id)}
            >
              Revoke
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

function value(data: FormData, key: string): string | undefined {
  const item = data.get(key);
  return typeof item === 'string' ? item.trim() || undefined : undefined;
}
