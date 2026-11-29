import { describe, expect, it, vi } from 'vitest';
import {
  configureDiagnosticTracing,
  injectTraceHeaders,
  withDiagnosticSpan,
  withExtractedTraceContext,
} from '../src/diagnostics/tracing.js';

describe('diagnostic tracing', () => {
  it('continues a W3C trace, propagates it to child calls, and logs each finished span', async () => {
    const info = vi.fn();
    const error = vi.fn();
    const tracing = configureDiagnosticTracing({ info, error });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    let headers: Record<string, string> = {};

    await withExtractedTraceContext({ traceparent: `00-${traceId}-00f067aa0ba902b7-01` }, () =>
      withDiagnosticSpan('agent.act', { 'service.name': 'agent-time', 'activity.id': 'a1' }, () =>
        withDiagnosticSpan('speech.request', { 'service.name': 'speech' }, async () => {
          headers = injectTraceHeaders({ Accept: 'application/json' });
        }),
      ),
    );
    await expect(
      withDiagnosticSpan('voice.turn', { 'service.name': 'local-voice' }, async () => {
        throw new Error('model down');
      }),
    ).rejects.toThrow('model down');
    await tracing.shutdown();

    expect(headers.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    const spans = info.mock.calls.map(([, record]) => record);
    const act = spans.find((span) => span.message === 'agent.act');
    const child = spans.find((span) => span.message === 'speech.request');
    expect(act).toMatchObject({
      traceId,
      parentSpanId: '00f067aa0ba902b7',
      kind: 'activity',
      activityId: 'a1',
      outcome: 'succeeded',
    });
    expect(child).toMatchObject({ traceId, parentSpanId: act.spanId, kind: 'span' });
    expect(error).toHaveBeenCalledWith(
      'Observed operation completed',
      expect.objectContaining({ message: 'voice.turn', outcome: 'failed', error: 'model down' }),
    );
  });
});
