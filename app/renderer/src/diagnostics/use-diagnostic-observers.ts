import { useEffect, useState } from 'react';
import type {
  ObserverBridge,
  ObserverScope,
  ObserverSummary,
} from '../../../main/src/shared/diagnostics/observer-types.js';

export function useDiagnosticObservers(api: ObserverBridge, active: boolean) {
  const [observers, setObservers] = useState<ObserverSummary[]>([]);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void Promise.all([api.list(), api.isEnabled()]).then(
      ([entries, active]) => {
        if (cancelled) return;
        setObservers(entries);
        setEnabled(active);
        setError(null);
      },
      (reason: unknown) => {
        if (!cancelled) setError(errorMessage(reason));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active, api, refresh]);

  async function mutate(operation: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  function create(name: string, scope: ObserverScope) {
    if (!(scope.avatarId || scope.sourceId || scope.placeId || scope.component)) {
      setError('Choose at least one agent, source, room or component.');
      return Promise.resolve();
    }
    return mutate(async () => {
      const result = await api.create(name, scope);
      setToken(result.token);
      setObservers((previous) => [...previous, result.observer]);
    });
  }

  function revoke(id: string) {
    return mutate(async () => {
      await api.revoke(id);
      setObservers((previous) => previous.filter((item) => item.id !== id));
    });
  }

  function enable(next: boolean) {
    return mutate(async () => {
      await api.setEnabled(next);
      setEnabled(next);
    });
  }

  return {
    observers,
    enabled,
    token,
    error,
    busy,
    create,
    revoke,
    enable,
    refresh: () => setRefresh((value) => value + 1),
    hideToken: () => setToken(null),
  };
}

function errorMessage(value: unknown) {
  return value instanceof Error ? value.message : String(value);
}
