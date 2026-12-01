/**
 * The Mirage workspace for a terminal config: one disk mount per place, a scratch folder in
 * memory, one profile per character, and no network unless a character is given a system and
 * the 1Password service account token is set (see docs/features/terminal.md). Credentials
 * appear only as `op://` pointers that the daemon resolves; no value and no profile `env`.
 */
import type {
  TerminalCharacter,
  TerminalConfig,
  TerminalPlace,
  TerminalPreset,
  TerminalSystem,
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
const GITHUB_ASK = { decision: 'ask', reason: "GitHub changes need Kevin's OK" };
const GITHUB_READ_ONLY = { decision: 'deny', reason: 'This character may only read GitHub' };
const NO_GITHUB = { decision: 'deny', reason: 'This character has no GitHub access' };
/**
 * What `gh` and the github mounts talk to. With a token gh uses the REST API only; `gh repo
 * clone` reads from github.com. raw.githubusercontent.com is for anonymous mounts, which we never make.
 */
const GITHUB_HOSTS = ['api.github.com', 'github.com'];
/**
 * The gh commands that only read GitHub (Mirage's own list of leaves without `write`). Mirage's
 * policy tree can't address "writes", so every other leaf, including ones a later Mirage adds,
 * falls to the `*` rule of the gh node.
 */
const GH_READS = [
  'auth status',
  'auth token',
  'cache list',
  'gist list',
  'gist view',
  'help',
  'issue list',
  'issue status',
  'issue view',
  'label list',
  'org list',
  'pr checks',
  'pr diff',
  'pr list',
  'pr status',
  'pr view',
  'release list',
  'release view',
  'repo autolink list',
  'repo autolink view',
  'repo clone',
  'repo deploy-key list',
  'repo gitignore list',
  'repo gitignore view',
  'repo license list',
  'repo license view',
  'repo list',
  'repo view',
  'ruleset check',
  'ruleset list',
  'ruleset view',
  'run list',
  'run view',
  'run watch',
  'search code',
  'search commits',
  'search issues',
  'search prs',
  'search repos',
  'secret list',
  'variable get',
  'variable list',
  'version',
  'workflow list',
  'workflow view',
];

interface ReadNode {
  [word: string]: ReadNode | 'allow';
}

/** GH_READS as the nested `commands` node Mirage reads (`issue: { list: 'allow' }`). */
function readNode(): ReadNode {
  const root: ReadNode = {};
  for (const leaf of GH_READS) {
    const words = leaf.split(' ');
    const last = words.pop() ?? leaf;
    let node = root;
    for (const word of words) {
      let next = node[word];
      if (next === undefined) {
        next = {};
        node[word] = next;
      }
      if (next === 'allow') throw new Error(`gh read ${leaf} sits under another read`);
      node = next;
    }
    node[last] = 'allow';
  }
  return root;
}

/**
 * The `gh` rules: reads allowed, every other leaf gets `write`. `gh api` reads only with a plain
 * GET: `-f`, `-F` and `--input` make gh send a POST, and `-X` names the method.
 */
function ghRules(write: typeof GITHUB_ASK | typeof GITHUB_READ_ONLY): Record<string, unknown> {
  return {
    '*': write,
    ...readNode(),
    api: {
      '*': 'allow',
      '--method': { '*': write, values: { GET: 'allow' } },
      '--field': write,
      '-f': write,
      '--input': write,
    },
  };
}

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

/** `gh`'s rule for a character; undefined while no system is in play (`gh` isn't installed then). */
type GhRule = Record<string, unknown> | undefined;

function commandsFor(preset: TerminalPreset, gh: GhRule): Record<string, unknown> {
  if (preset === 'look') {
    return {
      '*': 'deny',
      ...Object.fromEntries(READ_ONLY_COMMANDS.map((name) => [name, 'allow'])),
      ...(gh ? { gh } : {}),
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
  if (gh) commands.gh = gh;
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

/** Where the daemon reads a system's credential: a pointer into the vault, never the value. */
function pointerFor(vault: string, system: TerminalSystem): Record<string, string> {
  return { from: 'op', ref: `op://${vault}/${system.item}`, key: system.field };
}

function profileOf(
  character: TerminalCharacter,
  places: TerminalPlace[],
  /** The systems mounted for anyone: the ones some character may use, and only while the vault token is set. */
  used: TerminalSystem[],
): Record<string, unknown> {
  const own = new Set(character.places);
  const active = used.length > 0;
  const granted = new Set(character.systems);
  const hasGithub = used.some((system) => granted.has(system.name));
  const hiddenRepos = used
    .filter((system) => !granted.has(system.name))
    .flatMap((system) => system.repos.map((repo) => repo.mountPath));
  const gh: GhRule = !active
    ? undefined
    : hasGithub
      ? ghRules(character.preset === 'look' ? GITHUB_READ_ONLY : GITHUB_ASK)
      : NO_GITHUB;
  return {
    cwd: homeOf(character, places),
    paths: {
      hide: [
        ...places.filter((place) => !own.has(place.name)).map((place) => place.mountPath),
        ...hiddenRepos,
      ],
    },
    commands: commandsFor(character.preset, gh),
    // The command list alone doesn't make `look` read-only: `>` redirection, `sort -o` and
    // `find -delete` write through a writable mount, so the profile weakens the mounts to read.
    ...(character.preset === 'look' ? { mounts: readOnlyMounts(character, places) } : {}),
    // The daemon holds the service account token in its environment while the vault is set up,
    // so a session must read OP_* as unset even when no system is in play.
    vars: { hide: ['MIRAGE_*', 'OP_*'] },
    // A profile's network only narrows the workspace's, so characters without GitHub get none.
    ...(active ? { network: hasGithub ? { allowed_domains: GITHUB_HOSTS } : false } : {}),
    processes: { max: 8 },
  };
}

export interface WorkspaceOptions {
  /** Whether OP_SERVICE_ACCOUNT_TOKEN is set for the daemon; without it no system is reachable. */
  vaultToken: boolean;
}

export function buildWorkspace(
  config: TerminalConfig,
  options: WorkspaceOptions,
): Record<string, unknown> {
  const granted = new Set(config.characters.flatMap((character) => character.systems));
  const used = options.vaultToken
    ? config.systems.filter((system) => granted.has(system.name))
    : [];
  const mounts: Record<string, unknown> = {};
  for (const place of config.places) {
    mounts[place.mountPath] = {
      vfs: 'disk',
      mode: place.readOnly ? 'read' : 'exec',
      config: { root: containerPathFor(place) },
    };
  }
  mounts[SCRATCH] = { vfs: 'ram', mode: 'exec' };
  for (const system of used) {
    for (const repo of system.repos) {
      mounts[repo.mountPath] = {
        vfs: 'github',
        mode: 'read',
        config: {
          owner: repo.owner,
          repo: repo.repo,
          ...(repo.ref === undefined ? {} : { ref: repo.ref }),
          token: pointerFor(config.vault, system),
        },
      };
    }
  }
  const profiles: Record<string, unknown> = {
    // Whoever has no character profile can run nothing.
    nobody: { commands: { '*': 'deny' } },
  };
  for (const character of config.characters) {
    profiles[profileFor(character.avatarId)] = profileOf(character, config.places, used);
  }
  const [first] = used;
  const firstRepo = first?.repos[0];
  return {
    mounts,
    ...(first
      ? {
          secrets: { op: { source: '1password' } },
          // One `gh` for now: the first system's token drives it.
          clis: {
            gh: {
              cli: 'gh',
              machine: 'in_process',
              config: {
                token: pointerFor(config.vault, first),
                ...(firstRepo ? { repo: `${firstRepo.owner}/${firstRepo.repo}` } : {}),
              },
            },
          },
        }
      : {}),
    network: first ? { allowed_domains: GITHUB_HOSTS } : false,
    machines: { py: { provider: 'in_process', runtime: 'monty' } },
    command_limits: { '@all': OUTPUT_LIMIT, '@line': { timeout_seconds: LINE_TIMEOUT_SECONDS } },
    profiles,
    profile: 'nobody',
  };
}
