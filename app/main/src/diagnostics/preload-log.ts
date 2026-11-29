import type { Logger } from 'winston';

interface PreloadLogPayload {
  level?: string;
  message?: string;
  meta?: Record<string, unknown>;
  ts?: number;
}

type PreloadLogListener = (event: unknown, payload: PreloadLogPayload) => void;

/**
 * The one owner of `diagnostics:preload-log`. main.ts registers it before any window loads so
 * renderer bootstrap messages are kept; the diagnostics store sees them through the logger.
 */
export function listenForPreloadLogs(
  on: (channel: string, listener: PreloadLogListener) => unknown,
  logger: Logger,
): void {
  on('diagnostics:preload-log', (_event, payload) => {
    const level = (typeof payload?.level === 'string' ? payload.level : 'info').toLowerCase();
    const message = typeof payload?.message === 'string' ? payload.message : 'preload-diagnostics';
    const meta: Record<string, unknown> = {
      from: 'preload',
      ...(payload?.meta ?? {}),
      ...(typeof payload?.ts === 'number' ? { ts: payload.ts } : {}),
    };
    if (level === 'debug') logger.debug(message, meta);
    else if (level === 'warn') logger.warn(message, meta);
    else if (level === 'error') logger.error(message, meta);
    else logger.info(message, meta);
  });
}
