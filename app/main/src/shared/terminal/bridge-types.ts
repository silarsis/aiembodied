/** The Terminal page's bridge from the renderer, shared by preload and renderer. Types only. */
import type { TerminalConfig, TerminalRecentCommand, TerminalView } from './types.js';

export type { TerminalConfig, TerminalRecentCommand, TerminalView };

export interface TerminalBridge {
  get(): Promise<TerminalView>;
  /** Save new terminal settings and apply them (a change of places restarts the terminal). */
  set(config: TerminalConfig): Promise<TerminalView>;
  /** Give a character a terminal with its own home folder, the Helper preset and the shared folder. */
  addCharacter(avatarId: string): Promise<TerminalView>;
  restart(): Promise<TerminalView>;
  /** Run a command as the character would. A delete or push still waits for Kevin's approval card. */
  tryCommand(avatarId: string, command: string): Promise<{ text: string; ok: boolean }>;
  /** The last command lines the terminal ran, newest first. */
  recent(): Promise<TerminalRecentCommand[]>;
  /** Opens a folder dialog; null if cancelled. */
  pickFolder(): Promise<string | null>;
}
