import { vi } from 'vitest';

/** Stands in for DiagnosticsRuntime in bootstrap tests: no SQLite worker, only its lifecycle calls. */
export class DiagnosticsRuntime {
  service = {};
  observers = {};
  initialize = vi.fn(async () => undefined);
  observeSwitchboard = vi.fn();
  observe = vi.fn(async () => false);
  close = vi.fn(async () => undefined);
}
