import { context, propagation, trace, SpanStatusCode } from '@opentelemetry/api';
import type { Attributes, Span } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import type { ExportResult } from '@opentelemetry/core';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import type { Logger } from 'winston';

export type TraceAttributes = Attributes;

export function configureDiagnosticTracing(logger: Pick<Logger, 'info' | 'error'>): {
  shutdown(): Promise<void>;
} {
  const exporter: SpanExporter = {
    export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
      for (const span of spans) {
        const spanContext = span.spanContext();
        const attributes = { ...span.attributes };
        const outcomeAttribute = attributes.outcome;
        const outcome =
          typeof outcomeAttribute === 'string'
            ? outcomeAttribute
            : span.status.code === SpanStatusCode.ERROR
              ? 'failed'
              : 'succeeded';
        const error = outcome === 'failed' || span.status.code === SpanStatusCode.ERROR;
        const record = {
          component:
            typeof attributes['service.name'] === 'string' ? attributes['service.name'] : 'app',
          message: span.name,
          timestamp: milliseconds(span.startTime),
          durationMs: milliseconds(span.endTime) - milliseconds(span.startTime),
          traceId: spanContext.traceId,
          spanId: spanContext.spanId,
          parentSpanId: span.parentSpanContext?.spanId,
          activityId:
            typeof attributes['activity.id'] === 'string' ? attributes['activity.id'] : undefined,
          avatarId:
            typeof attributes['avatar.id'] === 'string' ? attributes['avatar.id'] : undefined,
          workflowId:
            typeof attributes['workflow.id'] === 'string' ? attributes['workflow.id'] : undefined,
          level: error ? 'error' : 'info',
          kind: attributes['activity.id'] ? 'activity' : 'span',
          outcome,
          ...(span.status.message ? { error: span.status.message } : {}),
          ...attributes,
        };
        if (error) logger.error('Observed operation completed', record);
        else logger.info('Observed operation completed', record);
      }
      callback({ code: 0 });
    },
    shutdown: async () => undefined,
  };
  const provider = new BasicTracerProvider({
    spanProcessors: [
      new BatchSpanProcessor(exporter, {
        maxQueueSize: 512,
        maxExportBatchSize: 64,
        scheduledDelayMillis: 1000,
      }),
    ],
    spanLimits: { attributeCountLimit: 32, attributeValueLengthLimit: 2000 },
  });
  // SDK 2 has no provider.register(): install the context manager, propagator and provider globally.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  return { shutdown: () => provider.shutdown() };
}

export function withDiagnosticSpan<T>(
  name: string,
  attributes: TraceAttributes,
  work: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer('aiembodied');
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      const result = await work(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      span.recordException(error instanceof Error ? error : { name: 'Error', message });
      span.setStatus({ code: SpanStatusCode.ERROR, message });
      throw error;
    } finally {
      span.end();
    }
  });
}

export function injectTraceHeaders(headers: Record<string, string> = {}): Record<string, string> {
  propagation.inject(context.active(), headers, {
    set(carrier, key, value) {
      carrier[key] = value;
    },
  });
  return headers;
}

export function withExtractedTraceContext<T>(
  carrier: Record<string, string | undefined>,
  work: () => T,
): T {
  const extracted = propagation.extract(context.active(), carrier, {
    get(values, key) {
      return values[key];
    },
    keys(values) {
      return Object.keys(values);
    },
  });
  return context.with(extracted, work);
}

function milliseconds([seconds, nanos]: [number, number]): number {
  return seconds * 1000 + nanos / 1_000_000;
}
