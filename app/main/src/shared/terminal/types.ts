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

export interface TerminalCharacter {
  avatarId: string;
  /** Names of the places this character can see. */
  places: string[];
}

/** The terminal settings kept in preferences.json (see terminal/config.ts). */
export interface TerminalConfig {
  enabled: boolean;
  places: TerminalPlace[];
  characters: TerminalCharacter[];
}
