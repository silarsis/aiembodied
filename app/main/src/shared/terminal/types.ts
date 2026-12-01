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

export interface TerminalCharacter {
  avatarId: string;
  preset: TerminalPreset;
  /** Names of the places this character can see. */
  places: string[];
}

/** The terminal settings kept in preferences.json (see terminal/config.ts). */
export interface TerminalConfig {
  enabled: boolean;
  places: TerminalPlace[];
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
}

/** One command line from the terminal's log. */
export interface TerminalRecentCommand {
  at: number;
  avatarId: string;
  command: string;
  commandOutcome: string;
  durationMs?: number;
}
