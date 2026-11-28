import { useState } from 'react';
import type {
  DiagnosticRecord,
  DiagnosticsBridge,
} from '../../../main/src/shared/diagnostics/types.js';

interface TraceView {
  lookup: string;
  kind: 'Activity' | 'Trace';
  records: DiagnosticRecord[];
  cursor?: string;
  incomplete: boolean;
  more: boolean;
  clipped: boolean;
  error: string | null;
  busy: boolean;
}

export function useDiagnosticTrace(api: DiagnosticsBridge | undefined) {
  const [trace, show] = useState<TraceView | null>(null);

  async function fetchTrace(next: TraceView) {
    if (!api) return;
    try {
      const page = await api.trace(next.lookup, 100, next.cursor);
      show((current) => {
        if (current !== next) return current;
        const entries = new Map(
          [...current.records, ...page.records].map((record) => [record.sequence, record]),
        );
        return {
          ...current,
          records: [...entries.values()].slice(-500),
          cursor: page.cursor,
          incomplete: current.incomplete || page.incomplete || page.gap,
          more: page.hasMore,
          clipped: current.clipped || entries.size > 500,
          error: page.gap ? 'Some trace history has expired.' : null,
          busy: false,
        };
      });
    } catch (error) {
      show((current) =>
        current === next
          ? {
              ...current,
              busy: false,
              error: error instanceof Error ? error.message : String(error),
            }
          : current,
      );
    }
  }

  function open(lookup: string, kind: TraceView['kind']) {
    const next: TraceView = {
      lookup,
      kind,
      records: [],
      incomplete: false,
      more: false,
      clipped: false,
      error: null,
      busy: true,
    };
    show(next);
    void fetchTrace(next);
  }

  function loadMore() {
    if (!trace || trace.busy) return;
    const next = { ...trace, busy: true, error: null };
    show(next);
    void fetchTrace(next);
  }

  return { trace, open, loadMore, close: () => show(null) };
}
