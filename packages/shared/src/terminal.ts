/**
 * Master's terminal in a chat's pane (#506): the contract between the desktop app's main process (which runs the
 * shell, apps/desktop/src/terminal.ts) and the page, over Electron IPC only. Nothing here goes through the engine's
 * HTTP or WebSocket API, so no agent (whose commands can reach the loopback API) can read or type into it, and nothing
 * from the shell is ever stored.
 */

/** What the page asks for when the terminal tab shows. */
export interface TerminalOpen {
  chatId: string;
  /** Where a new shell starts (the chat agent's workspace); null: the home folder. */
  cwd: string | null;
  /** The tab's opening time (the engine's): a tab older than this app's start had a shell that ended with it. */
  openedAt: string;
  cols: number;
  rows: number;
}

/** A chat's shell as the page shows it. */
export interface TerminalSession {
  /** The shell's name (« zsh »). */
  shell: string;
  /** The folder it started in. */
  cwd: string;
  /** Master's home folder, shown as ~. */
  home: string;
  /** new: nothing typed yet; running: typed into; ended: the shell exited (Restart makes a new one). */
  state: 'new' | 'running' | 'ended';
  exitCode: number | null;
  /** This shell replaces one that ended when Atlas restarted: the page says so until OK. */
  restarted: boolean;
  /** What the shell printed so far (kept in the app's memory only, capped), to draw it again when the tab shows. */
  screen: string;
}

export type TerminalEvent =
  | { type: 'data'; chatId: string; data: string }
  | { type: 'session'; chatId: string; session: TerminalSession };

/** `window.atlasTerminal`: present in the desktop app only (its preload), so the page shows a terminal there only. */
export interface TerminalBridge {
  open(o: TerminalOpen): Promise<TerminalSession>;
  write(chatId: string, data: string): void;
  resize(chatId: string, cols: number, rows: number): void;
  /** A new shell in place of the current one (Restart). */
  restart(o: TerminalOpen): Promise<TerminalSession>;
  /** The restart note's OK. */
  ack(chatId: string): void;
  /** The tab closed: its shell ends. */
  close(chatId: string): void;
  on(listener: (e: TerminalEvent) => void): () => void;
}

/** The IPC channels (invoke for open and restart, send for the rest, `terminal:event` back to the page). */
export const TERMINAL_CHANNELS = {
  open: 'terminal:open',
  restart: 'terminal:restart',
  write: 'terminal:write',
  resize: 'terminal:resize',
  ack: 'terminal:ack',
  close: 'terminal:close',
  event: 'terminal:event',
} as const;
