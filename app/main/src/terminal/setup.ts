import type { SecretStore } from '../config/secret-store.js';
import type { ApprovalBroker } from '../tools/approvals.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { TerminalConfig } from '../shared/terminal/types.js';
import { TerminalService } from './terminal-service.js';
import { createTerminalTool } from './tool.js';

type Logger = ConstructorParameters<typeof TerminalService>[0]['logger'];

export interface StartTerminalDeps {
  config: { getTerminal(): TerminalConfig };
  secretStore: SecretStore;
  userDataPath: string;
  repoRoot: string;
  logger: Logger;
  registry: Pick<ToolRegistry, 'register'>;
  approvals: ApprovalBroker;
}

/**
 * Register the terminal tool and bring the Mirage daemon up behind it, without holding up the
 * app: until it is ready the tool says the terminal is not available. Does nothing when the
 * terminal is switched off.
 */
export function startTerminal(deps: StartTerminalDeps): void {
  if (!deps.config.getTerminal().enabled) {
    deps.logger.info('Terminal is off.');
    return;
  }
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
      approvals: deps.approvals,
      logger: deps.logger,
    }),
  );
  void service.start();
}
