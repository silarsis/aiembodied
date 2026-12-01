import type { ConfigManager } from '../config/config-manager.js';
import type { DiagnosticsService } from '../diagnostics/diagnostics-service.js';
import type { SecretStore } from '../config/secret-store.js';
import type { HandleIpc } from '../ipc/handle-ipc.js';
import type { ApprovalBroker } from '../tools/approvals.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { registerTerminalIpc } from './ipc.js';
import { terminalLog, type TerminalLogger } from './log.js';
import { TerminalService } from './terminal-service.js';
import { createTerminalTool } from './tool.js';

export interface StartTerminalDeps {
  config: Pick<ConfigManager, 'getTerminal' | 'setTerminal'>;
  secretStore: SecretStore;
  userDataPath: string;
  documentsPath: string;
  repoRoot: string;
  logger: TerminalLogger;
  registry: Pick<ToolRegistry, 'register' | 'execute'>;
  approvals: ApprovalBroker;
  handle: HandleIpc;
  avatars: () => { id: string; name: string }[];
  diagnostics: Pick<DiagnosticsService, 'snapshot'> | null;
}

/**
 * Register the terminal tool and the Terminal page's IPC, and bring the Mirage daemon up behind
 * the tool without holding up the app: until it is ready the tool says the terminal is not
 * available. The tool is registered even while the terminal is off (it is offered to no one
 * then), so turning it on from the page only has to start the service.
 */
export function startTerminal(deps: StartTerminalDeps): void {
  const service = new TerminalService({
    config: () => deps.config.getTerminal(),
    secretStore: deps.secretStore,
    userDataPath: deps.userDataPath,
    repoRoot: deps.repoRoot,
    logger: deps.logger,
  });
  deps.registry.register(
    createTerminalTool({
      config: () => deps.config.getTerminal(),
      client: () => service.client(),
      unavailableReason: () => service.unavailableReason(),
      generation: () => service.generation(),
      recover: (cause) => service.recover(cause),
      approvals: deps.approvals,
      logger: deps.logger,
    }),
  );
  registerTerminalIpc({
    handle: deps.handle,
    manager: deps.config,
    service,
    registry: deps.registry,
    avatars: deps.avatars,
    diagnostics: deps.diagnostics,
    documentsPath: deps.documentsPath,
  });
  if (!deps.config.getTerminal().enabled) {
    terminalLog(deps.logger, 'info', 'off');
    return;
  }
  void service.start();
}
