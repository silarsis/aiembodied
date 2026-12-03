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
 * What the gdrive mount reads from (mirage/core/google/constants.py): the token endpoint, the
 * Drive API, and the Docs, Sheets and Slides APIs that render a Google document into JSON.
 * Not the upload host: the mount only reads.
 */
const GDRIVE_HOSTS = [
  'oauth2.googleapis.com',
  'www.googleapis.com',
  'docs.googleapis.com',
  'sheets.googleapis.com',
  'slides.googleapis.com',
];
/** What the gmail mount and `gws gmail` talk to: the token endpoint and the Gmail API (GMAIL_API_BASE). */
const GMAIL_HOSTS = ['oauth2.googleapis.com', 'gmail.googleapis.com'];
/**
 * What the discord mount and `discord` talk to: the REST API (DISCORD_API), and the CDN that
 * attachments are downloaded from (`url` is cdn.discordapp.com, `proxy_url` media.discordapp.net).
 */
const DISCORD_HOSTS = ['discord.com', 'cdn.discordapp.com', 'media.discordapp.net'];
const HOSTS: Record<TerminalSystem['kind'], string[]> = {
  github: GITHUB_HOSTS,
  gdrive: GDRIVE_HOSTS,
  gmail: GMAIL_HOSTS,
  discord: DISCORD_HOSTS,
};
/** The Google items' fields, as google_consent.py saves them. */
const GOOGLE_FIELDS = ['client_id', 'client_secret', 'refresh_token'] as const;
const GMAIL_ASK = { decision: 'ask', reason: "Email from pippina needs Kevin's OK" };
const GMAIL_READ_ONLY = { decision: 'deny', reason: 'This character may only read the mail' };
const NO_GMAIL = { decision: 'deny', reason: 'This character has no mail access' };
const GWS_ONLY_GMAIL = { decision: 'deny', reason: 'Only Gmail is available through gws' };
const DISCORD_ASK = {
  decision: 'ask',
  reason: "Editing or deleting a Discord message needs Kevin's OK",
};
const DISCORD_READ_ONLY = { decision: 'deny', reason: 'This character may only read Discord' };
const NO_DISCORD = { decision: 'deny', reason: 'This character has no Discord access' };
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

/**
 * The `gws gmail` commands that only read (Mirage's gws leaves without `write`: the helper verbs
 * `read` and `triage`, and the GET leaves of Discovery methods.py). Everything else under
 * `gws gmail`, such as send, reply, forward, trash and drafts changes, falls to the `*` rule.
 */
const GWS_GMAIL_READS = [
  'read',
  'triage',
  'users drafts get',
  'users drafts list',
  'users labels list',
  'users messages attachments get',
  'users messages get',
  'users messages list',
];

/** The `discord` subcommands that only read (Mirage's CLIHandlers without `write`). */
const DISCORD_READS = ['read', 'reactions', 'list-pins', 'search', 'members', 'server-info'];
/**
 * The `discord` subcommands that change Discord but that Kevin let the avatars run freely, as the
 * bot: they post and react. Editing, deleting, pinning and every other (or later) subcommand
 * falls to the `*` rule.
 */
const DISCORD_FREE_WRITES = ['send', 'react', 'thread-create', 'poll'];

interface ReadNode {
  [word: string]: ReadNode | 'allow';
}

/** A list of read leaves as the nested `commands` node Mirage reads (`issue: { list: 'allow' }`). */
function readNode(leaves: string[]): ReadNode {
  const root: ReadNode = {};
  for (const leaf of leaves) {
    const words = leaf.split(' ');
    const last = words.pop() ?? leaf;
    let node = root;
    for (const word of words) {
      let next = node[word];
      if (next === undefined) {
        next = {};
        node[word] = next;
      }
      if (next === 'allow') throw new Error(`read ${leaf} sits under another read`);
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
    ...readNode(GH_READS),
    api: {
      '*': 'allow',
      '--method': { '*': write, values: { GET: 'allow' } },
      '--field': write,
      '-f': write,
      '--input': write,
    },
  };
}

/** The `gws` rules: only Gmail, whose reads are allowed and every other leaf gets `write`. */
function gwsRules(write: typeof GMAIL_ASK | typeof GMAIL_READ_ONLY): Record<string, unknown> {
  return { '*': GWS_ONLY_GMAIL, gmail: { '*': write, ...readNode(GWS_GMAIL_READS) } };
}

/** The `discord` rules: reads allowed (and the free writes, unless `look`), every other leaf gets `ask` or, for `look`, `deny`. */
function discordRules(preset: TerminalPreset): Record<string, unknown> {
  const look = preset === 'look';
  return {
    '*': look ? DISCORD_READ_ONLY : DISCORD_ASK,
    ...readNode(look ? DISCORD_READS : [...DISCORD_READS, ...DISCORD_FREE_WRITES]),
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

/** `gh`'s, `gws`'s or `discord`'s rule for a character; undefined while no system needs it (it isn't installed then). */
type CliRule = Record<string, unknown> | undefined;

function commandsFor(
  preset: TerminalPreset,
  gh: CliRule,
  gws: CliRule,
  discord: CliRule,
): Record<string, unknown> {
  if (preset === 'look') {
    return {
      '*': 'deny',
      ...Object.fromEntries(READ_ONLY_COMMANDS.map((name) => [name, 'allow'])),
      ...(gh ? { gh } : {}),
      ...(gws ? { gws } : {}),
      ...(discord ? { discord } : {}),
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
  if (gws) commands.gws = gws;
  if (discord) commands.discord = discord;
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

/** Where the daemon reads a credential: a pointer into the vault, never the value. */
function pointerFor(vault: string, item: string, key: string): Record<string, string> {
  return { from: 'op', ref: `op://${vault}/${item}`, key };
}

/** The three pointers of a Google item that google_consent.py saved. */
function googlePointers(vault: string, item: string): Record<string, Record<string, string>> {
  return Object.fromEntries(GOOGLE_FIELDS.map((key) => [key, pointerFor(vault, item, key)]));
}

/** The hosts the given systems need, without repeats. */
function hostsOf(systems: TerminalSystem[]): string[] {
  return [...new Set(systems.flatMap((system) => HOSTS[system.kind]))];
}

/** Where a system shows up in the terminal's file tree. */
function mountPathsOf(system: TerminalSystem): string[] {
  return system.kind === 'github' ? system.repos.map((repo) => repo.mountPath) : [system.mountPath];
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
  const ownSystems = used.filter((system) => granted.has(system.name));
  const hasGithub = ownSystems.some((system) => system.kind === 'github');
  const hasGmail = ownSystems.some((system) => system.kind === 'gmail');
  const hasDiscord = ownSystems.some((system) => system.kind === 'discord');
  const hiddenSystemPaths = used
    .filter((system) => !granted.has(system.name))
    .flatMap(mountPathsOf);
  const hosts = hostsOf(ownSystems);
  const gh: CliRule = !used.some((system) => system.kind === 'github')
    ? undefined
    : hasGithub
      ? ghRules(character.preset === 'look' ? GITHUB_READ_ONLY : GITHUB_ASK)
      : NO_GITHUB;
  const gws: CliRule = !used.some((system) => system.kind === 'gmail')
    ? undefined
    : hasGmail
      ? gwsRules(character.preset === 'look' ? GMAIL_READ_ONLY : GMAIL_ASK)
      : NO_GMAIL;
  const discord: CliRule = !used.some((system) => system.kind === 'discord')
    ? undefined
    : hasDiscord
      ? discordRules(character.preset)
      : NO_DISCORD;
  return {
    cwd: homeOf(character, places),
    paths: {
      hide: [
        ...places.filter((place) => !own.has(place.name)).map((place) => place.mountPath),
        ...hiddenSystemPaths,
      ],
    },
    commands: commandsFor(character.preset, gh, gws, discord),
    // The command list alone doesn't make `look` read-only: `>` redirection, `sort -o` and
    // `find -delete` write through a writable mount, so the profile weakens the mounts to read.
    ...(character.preset === 'look' ? { mounts: readOnlyMounts(character, places) } : {}),
    // The daemon holds the service account token in its environment while the vault is set up,
    // so a session must read OP_* as unset even when no system is in play.
    vars: { hide: ['MIRAGE_*', 'OP_*'] },
    // A profile's network only narrows the workspace's, so characters without a system get none.
    ...(active ? { network: hosts.length > 0 ? { allowed_domains: hosts } : false } : {}),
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
    if (system.kind === 'github') {
      for (const repo of system.repos) {
        mounts[repo.mountPath] = {
          vfs: 'github',
          mode: 'read',
          config: {
            owner: repo.owner,
            repo: repo.repo,
            ...(repo.ref === undefined ? {} : { ref: repo.ref }),
            token: pointerFor(config.vault, system.item, system.field),
          },
        };
      }
    } else if (system.kind === 'gdrive') {
      mounts[system.mountPath] = {
        vfs: 'gdrive',
        mode: 'read',
        config: {
          ...googlePointers(config.vault, system.item),
          ...(system.folderId === undefined ? {} : { folder_id: system.folderId }),
        },
      };
    } else if (system.kind === 'discord') {
      mounts[system.mountPath] = {
        vfs: 'discord',
        mode: 'read',
        config: { token: pointerFor(config.vault, system.item, system.field) },
      };
    } else {
      mounts[system.mountPath] = {
        vfs: 'gmail',
        mode: 'read',
        config: googlePointers(config.vault, system.item),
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
  const github = used.find((system) => system.kind === 'github');
  const firstRepo = github?.repos[0];
  const gmail = used.find((system) => system.kind === 'gmail');
  const discord = used.find((system) => system.kind === 'discord');
  const hosts = hostsOf(used);
  return {
    mounts,
    ...(used.length > 0 ? { secrets: { op: { source: '1password' } } } : {}),
    ...(github || gmail || discord
      ? {
          clis: {
            // One `gh`, one `gws` and one `discord` for now: the first system of each kind drives it.
            ...(github
              ? {
                  gh: {
                    cli: 'gh',
                    machine: 'in_process',
                    config: {
                      token: pointerFor(config.vault, github.item, github.field),
                      ...(firstRepo ? { repo: `${firstRepo.owner}/${firstRepo.repo}` } : {}),
                    },
                  },
                }
              : {}),
            ...(gmail
              ? {
                  gws: {
                    cli: 'gws',
                    machine: 'in_process',
                    config: googlePointers(config.vault, gmail.item),
                  },
                }
              : {}),
            ...(discord
              ? {
                  discord: {
                    cli: 'discord',
                    machine: 'in_process',
                    config: { token: pointerFor(config.vault, discord.item, discord.field) },
                  },
                }
              : {}),
          },
        }
      : {}),
    network: hosts.length > 0 ? { allowed_domains: hosts } : false,
    machines: { py: { provider: 'in_process', runtime: 'monty' } },
    command_limits: { '@all': OUTPUT_LIMIT, '@line': { timeout_seconds: LINE_TIMEOUT_SECONDS } },
    profiles,
    profile: 'nobody',
  };
}
