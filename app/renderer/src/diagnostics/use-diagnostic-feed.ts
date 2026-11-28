import { useEffect, useRef, useState } from 'react';
import type {
  DiagnosticActivity,
  DiagnosticFilter,
  DiagnosticHealth,
  DiagnosticRecord,
  DiagnosticsBridge,
} from '../../../main/src/shared/diagnostics/types.js';

const PAGE_SIZE = 100;
const DISPLAY_LIMIT = 500;

interface Feed {
  filter: DiagnosticFilter;
  cursor: string;
  records: DiagnosticRecord[];
  activities: DiagnosticActivity[];
  hasMore: boolean;
  hasMoreActivities: boolean;
  health: DiagnosticHealth;
}

interface Connection {
  filter: DiagnosticFilter;
  error: string;
}

export function useDiagnosticFeed(
  api: DiagnosticsBridge | undefined,
  active: boolean,
  paused: boolean,
  filter: DiagnosticFilter,
) {
  const [feed, show] = useState<Feed | null>(null);
  const [failure, setFailure] = useState<Connection | null>(null);
  const [gap, setGap] = useState<{ filter: DiagnosticFilter; reason: 'expired' | 'reset' } | null>(
    null,
  );
  const [retry, setRetry] = useState(0);
  const [historyBusy, setHistoryBusy] = useState(false);
  const cache = useRef<Feed | null>(null);
  const previousApi = useRef<DiagnosticsBridge | undefined>(undefined);
  const pendingWatch = useRef<Promise<unknown> | null>(null);

  function updateHealth(health: DiagnosticHealth) {
    if (cache.current?.filter !== filter) return;
    const updated = { ...cache.current, health };
    cache.current = updated;
    show(updated);
  }

  useEffect(() => {
    if (!api || !active) return;
    let cancelled = false;
    const follow = async () => {
      const snapshot = async (): Promise<Feed | null> => {
        const page = await api.snapshot({ ...filter, limit: PAGE_SIZE });
        if (cancelled) return null;
        const updated = {
          filter,
          cursor: page.cursor,
          records: page.records,
          activities: page.activities,
          hasMore: page.hasMore,
          hasMoreActivities: page.hasMoreActivities,
          health: page.health,
        };
        cache.current = updated;
        show(updated);
        return updated;
      };

      try {
        if (previousApi.current !== api) {
          previousApi.current = api;
          cache.current = null;
        }
        const initial = cache.current?.filter === filter ? cache.current : await snapshot();
        if (!initial || cancelled) return;
        let current: Feed = initial;
        setFailure(null);
        if (paused) {
          const health = await api.health();
          if (!cancelled && cache.current?.filter === filter) {
            cache.current = { ...cache.current, health };
            show(cache.current);
          }
          return;
        }

        while (!cancelled) {
          const prior = pendingWatch.current;
          if (prior) {
            try {
              await prior;
            } catch (error) {
              if (!cancelled && cache.current?.filter === filter) {
                setFailure({ filter, error: message(error) });
              }
            }
            if (cancelled) return;
          }
          const waiting = api.watch({ ...filter, limit: PAGE_SIZE }, current.cursor, 5000);
          pendingWatch.current = waiting;
          const frame = await waiting.finally(() => {
            if (pendingWatch.current === waiting) pendingWatch.current = null;
          });
          if (cancelled) return;
          if (frame.type === 'gap') {
            setGap({ filter, reason: frame.reason });
            const reset = await snapshot();
            if (!reset) return;
            current = reset;
            continue;
          }
          const latest: Feed = cache.current?.filter === filter ? cache.current : current;
          current = { ...latest, cursor: frame.cursor };
          if (frame.type === 'records') {
            const updated = mergeRecords(latest.records, frame.records);
            current = {
              ...current,
              records: updated.slice(-DISPLAY_LIMIT),
              activities: updateActivities(latest.activities, frame.records),
              hasMore: latest.hasMore || updated.length > DISPLAY_LIMIT,
            };
          }
          cache.current = current;
          show(current);
          const health = await api.health();
          if (cancelled) return;
          const visible: Feed = cache.current?.filter === filter ? cache.current : current;
          current = { ...visible, health };
          cache.current = current;
          show(current);
        }
      } catch (error) {
        if (!cancelled) setFailure({ filter, error: message(error) });
      }
    };
    void follow();
    return () => {
      cancelled = true;
    };
  }, [active, api, filter, paused, retry]);

  async function loadOlder() {
    if (!api || historyBusy || cache.current?.filter !== filter) return;
    const earliest = cache.current.records[0]?.sequence;
    if (earliest === undefined) return;
    setHistoryBusy(true);
    try {
      const page = await api.snapshot({ ...filter, beforeSequence: earliest, limit: PAGE_SIZE });
      const latest = cache.current;
      if (!latest || latest.filter !== filter || previousApi.current !== api) return;
      if (page.records.length === 0 && latest.hasMore) setGap({ filter, reason: 'expired' });
      const updated = {
        ...latest,
        records: mergeRecords(page.records, latest.records).slice(0, DISPLAY_LIMIT),
        hasMore: page.hasMore,
        health: page.health,
      };
      cache.current = updated;
      show(updated);
    } catch (error) {
      if (cache.current?.filter === filter) setFailure({ filter, error: message(error) });
    } finally {
      setHistoryBusy(false);
    }
  }

  return {
    feed: feed?.filter === filter ? feed : null,
    error: failure?.filter === filter ? failure.error : null,
    gap: gap?.filter === filter ? gap.reason : null,
    reconnect: () => setRetry((value) => value + 1),
    updateHealth,
    historyBusy,
    loadOlder,
  };
}

function mergeRecords(before: DiagnosticRecord[], after: DiagnosticRecord[]): DiagnosticRecord[] {
  const records = new Map([...before, ...after].map((record) => [record.sequence, record]));
  return [...records.values()].sort((a, b) => a.sequence - b.sequence);
}

function updateActivities(
  before: DiagnosticActivity[],
  records: DiagnosticRecord[],
): DiagnosticActivity[] {
  const activities = new Map(before.map((item) => [activityKey(item.latest), item]));
  for (const record of records) {
    if (record.kind !== 'activity' || !record.activityId) continue;
    const key = activityKey(record);
    const previous = activities.get(key);
    if (previous && previous.latest.sequence >= record.sequence) continue;
    const open =
      record.outcome === 'accepted' ||
      record.outcome === 'queued' ||
      record.outcome === 'started' ||
      record.outcome === 'waiting';
    const hasObservedStart =
      (previous?.hasObservedStart ?? false) ||
      record.outcome === 'accepted' ||
      record.outcome === 'queued' ||
      record.outcome === 'started';
    activities.set(key, {
      id: record.activityId,
      latest: record,
      active: open,
      firstObservedAt: previous?.firstObservedAt ?? record.receivedAt,
      hasObservedStart,
      incomplete:
        open ||
        !hasObservedStart ||
        record.outcome === 'unknown' ||
        record.outcome === 'interrupted',
    });
  }
  return [...activities.values()]
    .sort((a, b) => Number(b.active) - Number(a.active) || b.latest.sequence - a.latest.sequence)
    .slice(0, DISPLAY_LIMIT);
}

function activityKey(record: DiagnosticRecord): string {
  return JSON.stringify([record.nodeId, record.activityId]);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
