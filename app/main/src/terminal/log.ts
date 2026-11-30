/**
 * Every terminal log line goes through here, so `?component=terminal` in the diagnostics store
 * finds all of them (docs/features/terminal.md, Debugging).
 */
export type TerminalLogger = {
  info: (message: string, data?: Record<string, unknown>) => void;
  warn: (message: string, data?: Record<string, unknown>) => void;
  error: (message: string, data?: Record<string, unknown>) => void;
};

export function terminalLog<L extends keyof TerminalLogger>(
  logger: Pick<TerminalLogger, L>,
  level: L,
  message: string,
  fields: Record<string, unknown> = {},
): void {
  logger[level](`Terminal: ${message}`, { ...fields, component: 'terminal' });
}
