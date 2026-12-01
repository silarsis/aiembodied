import path from 'node:path';
import { BrowserWindow, dialog } from 'electron';
import type { ConfigManager } from '../config/config-manager.js';
import type { DiagnosticsService } from '../diagnostics/diagnostics-service.js';
import type { HandleIpc } from '../ipc/handle-ipc.js';
import type {
  TerminalConfig,
  TerminalRecentCommand,
  TerminalView,
} from '../shared/terminal/types.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { TerminalService } from './terminal-service.js';

const TOOL_ID = 'terminal:terminal';
const AVATAR_ID_PATTERN = /^[a-z0-9-]+$/;
const SHARED_PLACE = 'shared';
const RECENT_COMMANDS = 30;
/** More than the page shows, because the same search also finds refusals and other command lines. */
const RECENT_SEARCH_LIMIT = 200;

export interface TerminalIpcOptions {
  handle: HandleIpc;
  manager: Pick<ConfigManager, 'getTerminal' | 'setTerminal'>;
  service: Pick<TerminalService, 'status' | 'apply' | 'restart' | 'vaultTokenSet'>;
  registry: Pick<ToolRegistry, 'execute'>;
  avatars: () => { id: string; name: string }[];
  /** Null in a process that has no diagnostics store. */
  diagnostics: Pick<DiagnosticsService, 'snapshot'> | null;
  /** The person's Documents folder: each character's home is made under it. */
  documentsPath: string;
}

function systemsOf(value: unknown): { systems?: string[] } {
  const names = Array.isArray(value)
    ? value.filter((name): name is string => typeof name === 'string')
    : [];
  return names.length > 0 ? { systems: names } : {};
}

export function registerTerminalIpc(options: TerminalIpcOptions): void {
  const { handle, manager, service, registry, avatars, diagnostics, documentsPath } = options;
  const homeBase = path.join(documentsPath, 'aiembodied-terminal', 'home');

  const view = (): TerminalView => ({
    config: manager.getTerminal(),
    status: service.status(),
    avatars: avatars().map(({ id, name }) => ({ id, name })),
    homeBase,
    vaultToken: service.vaultTokenSet(),
  });
  const save = async (next: unknown): Promise<TerminalView> => {
    await manager.setTerminal(next);
    await service.apply();
    return view();
  };

  handle('terminal:get', () => view());
  handle('terminal:set', (_event, config: unknown) => save(config));
  handle('terminal:add-character', (_event, avatarId: unknown) => {
    if (typeof avatarId !== 'string' || !AVATAR_ID_PATTERN.test(avatarId)) {
      throw new Error('That character has no usable id for a terminal.');
    }
    const config: TerminalConfig = manager.getTerminal();
    if (config.characters.some((character) => character.avatarId === avatarId)) return view();
    const home = `home-${avatarId}`;
    const places = [...config.places];
    if (!places.some((place) => place.name === home)) {
      places.push({
        name: home,
        hostPath: path.join(homeBase, avatarId),
        mountPath: `/home/${avatarId}`,
        readOnly: false,
      });
    }
    const visible = places.some((place) => place.name === SHARED_PLACE) ? [SHARED_PLACE] : [];
    return save({
      ...config,
      places,
      characters: [
        ...config.characters,
        { avatarId, preset: 'helper', places: [home, ...visible], systems: [] },
      ],
    });
  });
  handle('terminal:restart', async () => {
    await service.restart();
    return view();
  });
  handle('terminal:try', async (_event, request: unknown) => {
    const { avatarId, command } = (request ?? {}) as { avatarId?: unknown; command?: unknown };
    if (typeof avatarId !== 'string' || typeof command !== 'string') {
      throw new Error('Choose a character and type a command.');
    }
    const result = await registry.execute(TOOL_ID, { command }, { avatarId });
    return result.success
      ? { text: String(result.data), ok: true }
      : { text: result.error ?? 'The command failed.', ok: false };
  });
  handle('terminal:recent', async (): Promise<TerminalRecentCommand[]> => {
    if (!diagnostics) return [];
    const { records } = await diagnostics.snapshot({
      component: 'terminal',
      search: 'terminal: command',
      limit: RECENT_SEARCH_LIMIT,
    });
    return records
      .filter((record) => record.message.startsWith('Terminal: command'))
      .slice(-RECENT_COMMANDS)
      .reverse()
      .map((record) => ({
        at: record.occurredAt,
        avatarId: record.avatarId ?? '',
        command: String(record.attributes.command ?? ''),
        commandOutcome: String(record.attributes.commandOutcome ?? ''),
        ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
        ...systemsOf(record.attributes.systems),
      }));
  });
  handle('terminal:pick-folder', async () => {
    const dialogOptions = {
      title: 'Choose a folder for the terminal',
      properties: ['openDirectory' as const],
    };
    const parent = BrowserWindow.getFocusedWindow();
    const result = parent
      ? await dialog.showOpenDialog(parent, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
}
