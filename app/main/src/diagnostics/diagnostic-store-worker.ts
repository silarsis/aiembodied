import { parentPort, workerData } from 'node:worker_threads';
import { DiagnosticStore } from './diagnostic-store.js';
import {
  storeOptionsSchema,
  type WorkerReply,
  type WorkerRequest,
  type WorkerResult,
} from './diagnostic-protocol.js';
import { scrubText } from './diagnostic-record.js';

const port = parentPort;
if (!port) throw new Error('Diagnostics store requires a worker message port');

const store = new DiagnosticStore(storeOptionsSchema.parse(workerData));
let maintenanceError: string | undefined;
const maintenance = setInterval(() => {
  try {
    if (store.maintain()) port.postMessage({ event: 'changed' });
    maintenanceError = undefined;
  } catch (error) {
    store.recordWriteFailure(error, 0);
    const message = errorMessage(error);
    if (message !== maintenanceError)
      port.postMessage({ event: 'maintenance-error', error: message });
    maintenanceError = message;
  }
}, 1000);
maintenance.unref();

port.on('message', (message: WorkerRequest) => {
  let reply: WorkerReply;
  try {
    reply = { id: message.id, ...execute(message) };
  } catch (error) {
    let health;
    const dropped =
      message.op === 'append' && message.source === undefined ? message.records.length : 0;
    const write =
      message.op === 'append' ||
      message.op === 'detail' ||
      message.op === 'policy' ||
      message.op === 'source';
    if (write) {
      store.recordWriteFailure(error, dropped);
      try {
        health = store.health();
      } catch (healthError) {
        port.postMessage({ event: 'maintenance-error', error: errorMessage(healthError) });
      }
    }
    reply = {
      id: message.id,
      error: errorMessage(error),
      fatal: message.op === 'close',
      dropped,
      health,
    };
  }
  port.postMessage(reply);
  if (message.op === 'close') {
    clearInterval(maintenance);
    port.close();
  }
});

function execute(message: WorkerRequest): WorkerResult {
  switch (message.op) {
    case 'append': {
      const { receipt, changed } = store.append(
        message.records,
        message.source,
        message.checkpoint,
        message.rejected,
      );
      return { op: message.op, result: receipt, changed };
    }
    case 'query':
      return { op: message.op, result: store.query(message.filter, message.cursor) };
    case 'snapshot':
      return { op: message.op, result: store.snapshot(message.filter) };
    case 'trace':
      return {
        op: message.op,
        result: store.trace(message.lookup, message.filter, message.cursor),
      };
    case 'health':
      return { op: message.op, result: store.health() };
    case 'detail':
      return { op: message.op, result: store.setDetailedCapture(message.minutes) };
    case 'policy':
      return { op: message.op, result: store.setCapturePolicy(message.settings) };
    case 'observer':
      store.setObserverEnabled(message.enabled);
      return { op: message.op, result: true };
    case 'source':
      store.reportSource(message.source, message.update);
      return { op: message.op, result: true };
    case 'checkpoint':
      return { op: message.op, result: store.sourceCheckpoint(message.source) };
    case 'close':
      store.close();
      return { op: message.op, result: true };
  }
}

function errorMessage(error: unknown): string {
  return scrubText(error instanceof Error ? error.message : String(error), 1024);
}
