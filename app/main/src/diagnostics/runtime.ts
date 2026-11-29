import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { Logger } from 'winston';
import { KeytarSecretStore } from '../config/keytar-secret-store.js';
import { scrubText } from './diagnostic-record.js';
import { DiagnosticsService } from './diagnostics-service.js';
import { ObserverAccess } from './observer-access.js';
import { SpoolCollector } from './spool-collector.js';
import { SwitchboardSource } from './switchboard-source.js';
import { configureDiagnosticTracing } from './tracing.js';

export interface DiagnosticsRuntimeOptions {
  userData: string;
  logger: Logger;
  /** Where the owned Python services spool records (`AIEMBODIED_DIAGNOSTICS_SPOOL_DIR`). */
  spoolDirectory?: string;
}

/**
 * Owns app diagnostics for one main process: the store, Winston and trace collection, the Python
 * service spools, the Switchboard journal copy and observer credentials.
 */
export class DiagnosticsRuntime {
  readonly service: DiagnosticsService;
  readonly observers: ObserverAccess;
  private readonly logger: Logger;
  private readonly tracing: ReturnType<typeof configureDiagnosticTracing>;
  private readonly stopLogger: () => void;
  private readonly spool: SpoolCollector | undefined;
  private switchboard: SwitchboardSource | undefined;

  constructor(options: DiagnosticsRuntimeOptions) {
    this.logger = options.logger;
    this.service = new DiagnosticsService({
      filePath: path.join(options.userData, 'diagnostics', 'diagnostics.db'),
    });
    this.observers = new ObserverAccess(
      new KeytarSecretStore('aiembodied-diagnostics-observer'),
      this.service,
    );
    this.tracing = configureDiagnosticTracing(options.logger);
    const collect = (record: Record<string, unknown>) => {
      this.service.ingest(record);
    };
    options.logger.on('data', collect);
    this.stopLogger = () => options.logger.off('data', collect);
    if (options.spoolDirectory) {
      this.spool = new SpoolCollector(options.spoolDirectory, this.service, collectorFailed);
      this.spool.start();
    } else {
      options.logger.info(
        'Python service diagnostics are not collected: AIEMBODIED_DIAGNOSTICS_SPOOL_DIR is not set',
      );
    }
  }

  /** Reads observer settings from the key store. A failure leaves the observer tap disabled. */
  async initialize(): Promise<void> {
    try {
      await this.observers.initialize();
    } catch (error) {
      this.logger.warn('Diagnostics observer setup failed; the observer tap stays off', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Starts copying the Switchboard journal at `baseUrl` into diagnostics. */
  observeSwitchboard(baseUrl: string): void {
    this.switchboard ??= new SwitchboardSource({
      baseUrl,
      store: this.service,
      onError: collectorFailed,
    });
    this.switchboard.start();
  }

  /** The observer HTTP routes on the room hub; false when the request is not one of them. */
  observe(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    return this.observers.handle(req, res, url);
  }

  async close(): Promise<void> {
    await Promise.all([this.spool?.stop(), this.switchboard?.stop()]);
    this.stopLogger();
    try {
      await this.tracing.shutdown();
      await this.service.close();
    } catch (error) {
      this.logger.warn('Failed to close diagnostics collection', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** Not logged through Winston: the store that failed is the logger's own sink. */
function collectorFailed(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Diagnostics collection failed: ${scrubText(message, 1024)}\n`);
}
