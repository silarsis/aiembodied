import { useCallback, useEffect, useState } from 'react';
import type {
  TerminalBridge,
  TerminalRecentCommand,
  TerminalView,
} from '../../../main/src/shared/terminal/bridge-types.js';

const TERMINAL_STATUS_POLL_MS = 3000;

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/** Loads the Terminal page's view, keeps the service status fresh, and runs a change as one saved step. */
export function useTerminalView(api: TerminalBridge) {
  const [view, setView] = useState<TerminalView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      Promise.resolve()
        .then(() => api.get())
        .then((next) => {
          if (!cancelled) setView(next);
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(messageOf(err, 'Could not load the terminal settings.'));
        });
    void load();
    const timer = window.setInterval(() => {
      void Promise.resolve()
        .then(() => api.get())
        .then((next) => {
          if (!cancelled)
            setView((current) => (current ? { ...current, status: next.status } : next));
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(messageOf(err, 'Could not read the terminal status.'));
        });
    }, TERMINAL_STATUS_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api]);

  const run = useCallback(async (change: () => Promise<TerminalView>, done?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setView(await change());
      if (done) setNotice(done);
    } catch (err) {
      setError(messageOf(err, 'That change could not be saved.'));
    } finally {
      setBusy(false);
    }
  }, []);

  return { view, error, notice, busy, run };
}

/** The latest command lines, read when the page opens and again on `refresh`. */
export function useRecentCommands(api: TerminalBridge) {
  const [recent, setRecent] = useState<TerminalRecentCommand[]>([]);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setRecent(await api.recent());
      setError(null);
    } catch (err) {
      setError(messageOf(err, 'Could not read the recent commands.'));
    }
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(() => api.recent())
      .then((lines) => {
        if (!cancelled) setRecent(lines);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(messageOf(err, 'Could not read the recent commands.'));
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  return { recent, error, refresh };
}
