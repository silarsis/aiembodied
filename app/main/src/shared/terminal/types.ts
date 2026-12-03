/** A folder on this PC that an avatar's terminal can see, and where it shows up inside the terminal. */
export interface TerminalPlace {
  /** Lowercase letters, digits and hyphens; also the folder name inside the container (/places/<name>). */
  name: string;
  /** Absolute path on the host. */
  hostPath: string;
  /** Absolute posix path the avatar sees, such as /home/echo. */
  mountPath: string;
  readOnly: boolean;
}

/** What a character's terminal may run: read-only commands, every built-in command, or the same without the push and GitHub asks. */
export const TERMINAL_PRESETS = ['look', 'helper', 'trusted'] as const;
export type TerminalPreset = (typeof TERMINAL_PRESETS)[number];

/** The kinds of outside system a character can be given; each is reached through the 1Password vault. */
export const TERMINAL_SYSTEM_KINDS = ['github', 'gdrive', 'gmail', 'discord'] as const;

/** A GitHub repository shown read-only at `mountPath`, and what `gh` may be pointed at. */
export interface TerminalRepo {
  owner: string;
  repo: string;
  /** Branch, tag or commit; unset follows the repository's default branch. */
  ref?: string;
  /** Absolute posix path the avatar sees, such as /repos/aiembodied. */
  mountPath: string;
}

/**
 * A GitHub system. Its credential lives in the 1Password vault as the field `field` of the item
 * titled `item`; the app only ever holds that pointer, never the value.
 */
export interface TerminalGithubSystem {
  /** Lowercase letters, digits and hyphens; unique. */
  name: string;
  kind: 'github';
  /** The 1Password item's title. */
  item: string;
  /** The item's field label that holds the secret; `credential` on an API Credential item. */
  field: string;
  repos: TerminalRepo[];
}

/**
 * A read-only Google Drive shown at `mountPath`. The 1Password item titled `item` holds the fields
 * `client_id`, `client_secret` and `refresh_token` that services/mirage/scripts/google_consent.py saves.
 */
export interface TerminalGdriveSystem {
  /** Lowercase letters, digits and hyphens; unique. */
  name: string;
  kind: 'gdrive';
  /** The 1Password item's title. */
  item: string;
  /** Absolute posix path the avatar sees, such as /drive. */
  mountPath: string;
  /** A Drive folder to show as the root instead of My Drive. */
  folderId?: string;
}

/**
 * The agent account's Gmail mailbox, shown read-only at `mountPath` and reached with `gws gmail`.
 * The 1Password item titled `item` holds the fields `client_id`, `client_secret` and `refresh_token`
 * that services/mirage/scripts/google_consent.py saves.
 */
export interface TerminalGmailSystem {
  /** Lowercase letters, digits and hyphens; unique. */
  name: string;
  kind: 'gmail';
  /** The 1Password item's title. */
  item: string;
  /** Absolute posix path the avatar sees, such as /mail. */
  mountPath: string;
}

/**
 * A Discord bot's view of the servers it was invited to, shown read-only at `mountPath` and used
 * through `discord`. The field `field` of the 1Password item titled `item` is the bot token.
 */
export interface TerminalDiscordSystem {
  /** Lowercase letters, digits and hyphens; unique. */
  name: string;
  kind: 'discord';
  /** The 1Password item's title. */
  item: string;
  /** The item's field label that holds the bot token; `credential` on an API Credential item. */
  field: string;
  /** Absolute posix path the avatar sees, such as /discord. */
  mountPath: string;
}

/** An outside system a character can use. */
export type TerminalSystem =
  TerminalGithubSystem | TerminalGdriveSystem | TerminalGmailSystem | TerminalDiscordSystem;

export interface TerminalCharacter {
  avatarId: string;
  preset: TerminalPreset;
  /** Names of the places this character can see. */
  places: string[];
  /** Names of the systems this character may use. */
  systems: string[];
}

/** The terminal settings kept in preferences.json (see terminal/config.ts). */
export interface TerminalConfig {
  enabled: boolean;
  places: TerminalPlace[];
  /** The 1Password vault the systems' items are read from. */
  vault: string;
  systems: TerminalSystem[];
  characters: TerminalCharacter[];
}

export interface TerminalStatus {
  state: 'off' | 'starting' | 'ready' | 'unavailable';
  /** Why the terminal is unavailable. */
  reason?: string;
  url: string;
  /** The start script's output, once the app has launched the container. */
  logFile?: string;
}

/** What the Terminal page shows. */
export interface TerminalView {
  config: TerminalConfig;
  status: TerminalStatus;
  avatars: { id: string; name: string }[];
  /** The folder the characters' homes are made in; each home is `<homeBase>/<avatar id>`. */
  homeBase: string;
  /** Whether OP_SERVICE_ACCOUNT_TOKEN is set in the app's environment; never its value. */
  vaultToken: boolean;
}

/** One command line from the terminal's log. */
export interface TerminalRecentCommand {
  at: number;
  avatarId: string;
  command: string;
  commandOutcome: string;
  durationMs?: number;
  /** The character's granted systems the line touched. */
  systems?: string[];
}
