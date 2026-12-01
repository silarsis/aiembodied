/**
 * The Mirage workspace for a terminal config: one disk mount per place, a scratch folder in
 * memory, no network, and one profile per character (see docs/features/terminal.md).
 */
import type {
  TerminalCharacter,
  TerminalConfig,
  TerminalPlace,
  TerminalPreset,
} from '../shared/terminal/types.js';

export const WORKSPACE_ID = 'aiembodied';
/** The session of a character whose profile this is: `avatar-<id>`. */
export const profileFor = (avatarId: string): string => `avatar-${avatarId}`;
/**
 * Where the container sees a place's host folder (services/mirage/scripts/start.ps1 mounts it
 * there). It ends in the mount path's own last name because Mirage 0.1.0 lists a disk mount's
 * root folder name beside the mount in the parent directory: `ls /home` showed `echo home-echo`.
 */
export const containerPathFor = (place: TerminalPlace): string =>
  `/places/${place.name}/${place.mountPath.slice(place.mountPath.lastIndexOf('/') + 1)}`;

const SCRATCH = '/scratch';
/** What a command may print before it is cut, so one `cat` can't flood the model's context. */
const OUTPUT_LIMIT = { max_lines: 200, max_bytes: 16_384 };
const LINE_TIMEOUT_SECONDS = 60;

/** The folder a character starts in: its own home place when it has one, else the scratch folder. */
function homeOf(character: TerminalCharacter, places: TerminalPlace[]): string {
  const own = new Set(character.places);
  const home = places.find(
    (place) => own.has(place.name) && !place.readOnly && place.name.startsWith('home-'),
  );
  return home?.mountPath ?? SCRATCH;
}

const DELETE_ASK = { decision: 'ask', reason: "Deleting files needs Kevin's OK" };
/** The commands a `look` character may run: they only read. */
const READ_ONLY_COMMANDS = [
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'find',
  'wc',
  'jq',
  'sort',
  'uniq',
  'cut',
  'tree',
  'stat',
  'file',
  'diff',
  'pwd',
  'echo',
  'date',
];

function commandsFor(preset: TerminalPreset): Record<string, unknown> {
  if (preset === 'look') {
    return {
      '*': 'deny',
      ...Object.fromEntries(READ_ONLY_COMMANDS.map((name) => [name, 'allow'])),
    };
  }
  const commands: Record<string, unknown> = {
    '*': 'allow',
    rm: DELETE_ASK,
    rmdir: DELETE_ASK,
    unlink: DELETE_ASK,
    // `find -exec rm` is judged as `rm`, but `find -delete` deletes with no `rm` on the line.
    find: { '-delete': DELETE_ASK },
    curl: 'deny',
    wget: 'deny',
  };
  if (preset === 'helper') {
    // Mirage has no git grammar yet, so push is an operand; git does not run at all today.
    commands.git = { operands: { push: { decision: 'ask', reason: "Pushing needs Kevin's OK" } } };
    commands.gh = { decision: 'ask', reason: "GitHub needs Kevin's OK" };
  }
  return commands;
}

function readOnlyMounts(
  character: TerminalCharacter,
  places: TerminalPlace[],
): Record<string, { mode: 'read' }> {
  const own = new Set(character.places);
  return Object.fromEntries(
    places
      .filter((place) => own.has(place.name) && !place.readOnly)
      .map((place) => [place.mountPath, { mode: 'read' }]),
  );
}

function profileOf(character: TerminalCharacter, places: TerminalPlace[]): Record<string, unknown> {
  const own = new Set(character.places);
  return {
    cwd: homeOf(character, places),
    paths: { hide: places.filter((place) => !own.has(place.name)).map((place) => place.mountPath) },
    commands: commandsFor(character.preset),
    // The command list alone doesn't make `look` read-only: `>` redirection, `sort -o` and
    // `find -delete` write through a writable mount, so the profile weakens the mounts to read.
    ...(character.preset === 'look' ? { mounts: readOnlyMounts(character, places) } : {}),
    vars: { hide: ['MIRAGE_*'] },
    processes: { max: 8 },
  };
}

export function buildWorkspace(config: TerminalConfig): Record<string, unknown> {
  const mounts: Record<string, unknown> = {};
  for (const place of config.places) {
    mounts[place.mountPath] = {
      vfs: 'disk',
      mode: place.readOnly ? 'read' : 'exec',
      config: { root: containerPathFor(place) },
    };
  }
  mounts[SCRATCH] = { vfs: 'ram', mode: 'exec' };
  const profiles: Record<string, unknown> = {
    // Whoever has no character profile can run nothing.
    nobody: { commands: { '*': 'deny' } },
  };
  for (const character of config.characters) {
    profiles[profileFor(character.avatarId)] = profileOf(character, config.places);
  }
  return {
    mounts,
    network: false,
    machines: { py: { provider: 'in_process', runtime: 'monty' } },
    command_limits: { '@all': OUTPUT_LIMIT, '@line': { timeout_seconds: LINE_TIMEOUT_SECONDS } },
    profiles,
    profile: 'nobody',
  };
}
