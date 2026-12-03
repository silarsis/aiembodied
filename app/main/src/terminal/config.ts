/**
 * The terminal settings kept in preferences.json: which folders the avatars' virtual terminal can
 * reach, and which characters have a terminal (see docs/features/terminal.md).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  TERMINAL_PRESETS,
  TERMINAL_SYSTEM_KINDS,
  type TerminalCharacter,
  type TerminalConfig,
  type TerminalPlace,
  type TerminalPreset,
  type TerminalRepo,
  type TerminalSystem,
} from '../shared/terminal/types.js';

const PLACE_NAME_PATTERN = /^[a-z0-9-]+$/;
const DEFAULT_VAULT = 'bot';
const DEFAULT_FIELD = 'credential';
/** What GitHub allows in an owner or repository name; a ref may also have slashes (`feature/x`). */
const GITHUB_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const GITHUB_REF_PATTERN = /^[A-Za-z0-9._/-]+$/;
/** What Drive allows in a folder id. */
const DRIVE_FOLDER_PATTERN = /^[A-Za-z0-9_-]+$/;
const DEFAULT_DRIVE_MOUNT = '/drive';
const DEFAULT_MAIL_MOUNT = '/mail';
const DEFAULT_DISCORD_MOUNT = '/discord';
/** The terminal's own scratch memory. */
const RESERVED_MOUNT_PATHS = new Set(['/', '/scratch']);

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Preferences saved before presets existed have none: they got what the terminal did then. */
function presetOf(value: unknown): TerminalPreset {
  return TERMINAL_PRESETS.find((preset) => preset === value) ?? 'helper';
}

function isMountPath(value: string): boolean {
  return (
    value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.includes('//') &&
    !value.split('/').some((part) => part === '.' || part === '..') &&
    !RESERVED_MOUNT_PATHS.has(value)
  );
}

/** A vault or item title goes into an `op://vault/item` pointer, so it can't hold a slash. */
function isPointerPart(value: string): boolean {
  return !value.includes('/');
}

function isGithubName(value: string): boolean {
  return GITHUB_NAME_PATTERN.test(value) && !/^\.+$/.test(value);
}

function sanitizeRepos(input: unknown, taken: Set<string>): TerminalRepo[] {
  const repos: TerminalRepo[] = [];
  for (const entry of Array.isArray(input) ? input : []) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    const owner = text(item.owner);
    const repo = text(item.repo);
    const ref = text(item.ref);
    const mountPath = text(item.mountPath);
    if (!owner || !isGithubName(owner) || !repo || !isGithubName(repo)) continue;
    if (ref !== undefined && (!GITHUB_REF_PATTERN.test(ref) || ref.includes('..'))) continue;
    if (!mountPath || !isMountPath(mountPath) || taken.has(mountPath)) continue;
    taken.add(mountPath);
    repos.push({ owner, repo, ...(ref === undefined ? {} : { ref }), mountPath });
  }
  return repos;
}

/** The fields one kind of system has beside its name and item; undefined drops the system. */
function sanitizeSystem(
  kind: (typeof TERMINAL_SYSTEM_KINDS)[number],
  name: string,
  title: string,
  item: Record<string, unknown>,
  mountPaths: Set<string>,
): TerminalSystem | undefined {
  if (kind === 'github') {
    const field = text(item.field) ?? DEFAULT_FIELD;
    return { name, kind, item: title, field, repos: sanitizeRepos(item.repos, mountPaths) };
  }
  const mountPath =
    text(item.mountPath) ??
    (kind === 'gmail'
      ? DEFAULT_MAIL_MOUNT
      : kind === 'discord'
        ? DEFAULT_DISCORD_MOUNT
        : DEFAULT_DRIVE_MOUNT);
  if (!isMountPath(mountPath) || mountPaths.has(mountPath)) return undefined;
  if (kind === 'discord') {
    mountPaths.add(mountPath);
    return { name, kind, item: title, field: text(item.field) ?? DEFAULT_FIELD, mountPath };
  }
  if (kind === 'gmail') {
    mountPaths.add(mountPath);
    return { name, kind, item: title, mountPath };
  }
  const folderId = text(item.folderId);
  if (folderId !== undefined && !DRIVE_FOLDER_PATTERN.test(folderId)) return undefined;
  mountPaths.add(mountPath);
  return { name, kind, item: title, mountPath, ...(folderId === undefined ? {} : { folderId }) };
}

function sanitizeSystems(input: unknown, mountPaths: Set<string>): TerminalSystem[] {
  const names = new Set<string>();
  const systems: TerminalSystem[] = [];
  for (const entry of Array.isArray(input) ? input : []) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    const name = text(item.name);
    const kind = TERMINAL_SYSTEM_KINDS.find((known) => known === item.kind);
    const title = text(item.item);
    if (!name || !PLACE_NAME_PATTERN.test(name) || names.has(name)) continue;
    if (!kind || !title || !isPointerPart(title)) continue;
    const system = sanitizeSystem(kind, name, title, item, mountPaths);
    if (!system) continue;
    names.add(name);
    systems.push(system);
  }
  return systems;
}

/** Keep only well-formed places, systems and characters; duplicates are dropped. Returns undefined when there is no terminal section. */
export function sanitizeTerminalConfig(input: unknown): TerminalConfig | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const names = new Set<string>();
  const mountPaths = new Set<string>();
  const places: TerminalPlace[] = [];
  for (const entry of Array.isArray(record.places) ? record.places : []) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    const name = text(item.name);
    const hostPath = text(item.hostPath);
    const mountPath = text(item.mountPath);
    if (!name || !PLACE_NAME_PATTERN.test(name) || names.has(name)) continue;
    if (!hostPath || !mountPath || !isMountPath(mountPath) || mountPaths.has(mountPath)) continue;
    names.add(name);
    mountPaths.add(mountPath);
    places.push({ name, hostPath, mountPath, readOnly: item.readOnly === true });
  }
  const vault = text(record.vault);
  const systems = sanitizeSystems(record.systems, mountPaths);
  const systemNames = new Set(systems.map((system) => system.name));
  const avatarIds = new Set<string>();
  const characters: TerminalCharacter[] = [];
  for (const entry of Array.isArray(record.characters) ? record.characters : []) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    const avatarId = text(item.avatarId);
    if (!avatarId || avatarIds.has(avatarId)) continue;
    avatarIds.add(avatarId);
    const own = Array.isArray(item.places) ? item.places.map(text) : [];
    const granted = Array.isArray(item.systems) ? item.systems.map(text) : [];
    characters.push({
      avatarId,
      preset: presetOf(item.preset),
      places: [...new Set(own.filter((name): name is string => !!name && names.has(name)))],
      systems: [
        ...new Set(granted.filter((name): name is string => !!name && systemNames.has(name))),
      ],
    });
  }
  return {
    enabled: record.enabled === true,
    places,
    vault: vault !== undefined && isPointerPart(vault) ? vault : DEFAULT_VAULT,
    systems,
    characters,
  };
}

/** No terminal section yet: off, with nothing configured. */
export function emptyTerminalConfig(): TerminalConfig {
  return { enabled: false, places: [], vault: DEFAULT_VAULT, systems: [], characters: [] };
}

export interface TerminalSeedOptions {
  /** The person's Documents folder, where the terminal's own folders are made. */
  documentsPath: string;
  /** The app's own checkout: its docs and main-process code are offered read-only when it is a git checkout. */
  repoRoot?: string;
  platform: string;
  exists?: (file: string) => boolean;
}

/** The first run: Echo gets a home, a shared folder and a read-only look at the repository. */
export function seedTerminalConfig(options: TerminalSeedOptions): TerminalConfig {
  const base = path.join(options.documentsPath, 'aiembodied-terminal');
  const places: TerminalPlace[] = [
    {
      name: 'home-echo',
      hostPath: path.join(base, 'home', 'echo'),
      mountPath: '/home/echo',
      readOnly: false,
    },
    { name: 'shared', hostPath: path.join(base, 'shared'), mountPath: '/shared', readOnly: false },
  ];
  if (options.repoRoot && (options.exists ?? existsSync)(path.join(options.repoRoot, '.git'))) {
    places.push(
      {
        name: 'repo-docs',
        hostPath: path.join(options.repoRoot, 'docs'),
        mountPath: '/repo/docs',
        readOnly: true,
      },
      {
        name: 'repo-main-src',
        hostPath: path.join(options.repoRoot, 'app', 'main', 'src'),
        mountPath: '/repo/app-main-src',
        readOnly: true,
      },
    );
  }
  return {
    enabled: options.platform === 'win32',
    places,
    vault: DEFAULT_VAULT,
    systems: [],
    characters: [
      {
        avatarId: 'echo',
        preset: 'helper',
        places: places.map((place) => place.name),
        systems: [],
      },
    ],
  };
}

/** TERMINAL_ENABLED=0 switches the terminal off whatever the saved settings say. */
export function terminalForcedOff(env: NodeJS.ProcessEnv): boolean {
  return env.TERMINAL_ENABLED?.trim() === '0';
}
