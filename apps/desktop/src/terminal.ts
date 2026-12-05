// Master's terminal in a chat's pane (#506): one shell per chat, run by this process with node-pty, talking to the
// Atlas window over IPC only (contract: packages/shared/src/terminal.ts). No Electron import here (tested apart).
//
// A deliberate exception to « agent commands are spawned only by spawnAgentCommand » (CLAUDE.md rule 5, design §10b):
// this is Master's own shell, not an agent's command. It is not sandboxed and gets Master's environment, so it stays out
// of every agent path: the engine never sees it (no route, no event, no tool, no « What the agent sees »), its output is
// kept in this process's memory only (to draw it again when the tab shows) and never written anywhere.
import { homedir } from 'node:os';
import { basename } from 'node:path';
import type { TerminalEvent, TerminalOpen, TerminalSession } from '@atlas/shared';

/** The part of node-pty's IPty used here. */
export interface Pty {
  onData(f: (data: string) => void): unknown;
  onExit(f: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export type SpawnPty = (file: string, args: string[], opts: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }) => Pty;

/** What the screen keeps to draw again (in memory only): the last 256 KB of output. */
export const SCREEN_MAX = 256 * 1024;

interface Shell {
  /** The tab's opening time: a tab closed and opened again (another time) gets a new shell. */
  openedAt: string;
  pty: Pty;
  shell: string;
  cwd: string;
  typed: boolean;
  exitCode: number | null;
  ended: boolean;
  restarted: boolean;
  screen: string;
}

/** Master's environment for their shell: the app's own, minus Electron's switches, as a terminal app sets it. */
export function shellEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !k.startsWith('ELECTRON_') && k !== 'NODE_OPTIONS') out[k] = v;
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  out.TERM_PROGRAM = 'Atlas';
  out.LANG ??= 'en_US.UTF-8';
  return out;
}

const clamp = (n: number, lo: number, hi: number) => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : lo);

export class Terminals {
  private shells = new Map<string, Shell>();

  constructor(
    private opts: {
      spawn: SpawnPty;
      /** $SHELL, else /bin/zsh. */
      shell: string;
      env: Record<string, string>;
      /** When this process started (ISO): a tab opened before it had a shell that ended with the last one. */
      bootAt: string;
      emit(e: TerminalEvent): void;
    },
  ) {}

  /** The tab shows: its shell, made now if it has none (after a restart: a new one, which says so). */
  open(o: TerminalOpen): TerminalSession {
    const had = this.shells.get(o.chatId);
    if (had && had.openedAt !== o.openedAt) this.close(o.chatId); // that tab was closed (maybe while no page watched)
    else if (had) {
      if (!had.ended) had.pty.resize(clamp(o.cols, 2, 1000), clamp(o.rows, 1, 500));
      return this.session(had);
    }
    return this.session(this.start(o, o.openedAt < this.opts.bootAt));
  }

  /** Restart: the current shell ends, a new one starts in the same place. */
  restart(o: TerminalOpen): TerminalSession {
    this.close(o.chatId);
    return this.session(this.start(o, false));
  }

  write(chatId: string, data: string): void {
    const s = this.shells.get(chatId);
    if (!s || s.ended) return;
    s.pty.write(data);
    if (!s.typed) {
      s.typed = true; // « New shell » until Master types
      this.opts.emit({ type: 'session', chatId, session: this.session(s) });
    }
  }

  resize(chatId: string, cols: number, rows: number): void {
    const s = this.shells.get(chatId);
    if (s && !s.ended) s.pty.resize(clamp(cols, 2, 1000), clamp(rows, 1, 500));
  }

  ack(chatId: string): void {
    const s = this.shells.get(chatId);
    if (!s?.restarted) return;
    s.restarted = false;
    this.opts.emit({ type: 'session', chatId, session: this.session(s) });
  }

  /** The tab closed: its shell ends with whatever runs in it. */
  close(chatId: string): void {
    const s = this.shells.get(chatId);
    if (!s) return;
    this.shells.delete(chatId);
    if (!s.ended) s.pty.kill('SIGHUP');
  }

  /** The app quits: every shell ends (nothing to keep: the next start opens new ones). */
  closeAll(): void {
    for (const id of [...this.shells.keys()]) this.close(id);
  }

  has(chatId: string): boolean {
    return this.shells.has(chatId);
  }

  private start(o: TerminalOpen, restarted: boolean): Shell {
    const cwd = o.cwd || homedir();
    const pty = this.opts.spawn(this.opts.shell, ['-l'], { name: 'xterm-256color', cols: clamp(o.cols, 2, 1000), rows: clamp(o.rows, 1, 500), cwd, env: this.opts.env });
    const s: Shell = { openedAt: o.openedAt, pty, shell: basename(this.opts.shell), cwd, typed: false, exitCode: null, ended: false, restarted, screen: '' };
    this.shells.set(o.chatId, s);
    pty.onData((data) => {
      if (this.shells.get(o.chatId) !== s) return;
      s.screen = (s.screen + data).slice(-SCREEN_MAX);
      this.opts.emit({ type: 'data', chatId: o.chatId, data });
    });
    pty.onExit(({ exitCode }) => {
      s.ended = true;
      s.exitCode = exitCode;
      if (this.shells.get(o.chatId) === s) this.opts.emit({ type: 'session', chatId: o.chatId, session: this.session(s) });
    });
    return s;
  }

  private session(s: Shell): TerminalSession {
    return { shell: s.shell, cwd: s.cwd, home: homedir(), state: s.ended ? 'ended' : s.typed ? 'running' : 'new', exitCode: s.exitCode, restarted: s.restarted, screen: s.screen };
  }
}

/** Only the Atlas page itself (its top frame, on the app's origin) may use the terminal: never a page in a frame or a view. */
export function fromAtlasPage(sender: { url: string; top: boolean }, appUrl: string): boolean {
  if (!sender.top) return false;
  try {
    return new URL(sender.url).origin === new URL(appUrl).origin;
  } catch {
    return false;
  }
}
