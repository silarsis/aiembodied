import { vi } from 'vitest';

/** Stands in for DiagnosticsRuntime in bootstrap tests: no SQLite worker, only its lifecycle calls. */
export class DiagnosticsRuntime {
  service = {};
  observers = {
    handle: vi.fn(async () => false),
    accepting: () => false,
    onEnabledChanged: vi.fn(() => () => undefined),
  };
  initialize = vi.fn(async () => undefined);
  observeSwitchboard = vi.fn();
  close = vi.fn(async () => undefined);
}
