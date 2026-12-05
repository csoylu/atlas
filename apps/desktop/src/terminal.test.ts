// Master's terminal (#506): one shell per chat, the restart note, « New shell » until Master types, only the Atlas page.
// A fake pty: a real one can't open in the agents' sandbox, and the shell's behaviour is node-pty's, not ours.
import { describe, expect, it } from 'vitest';
import type { TerminalEvent, TerminalOpen } from '@atlas/shared';
import { fromAtlasPage, SCREEN_MAX, shellEnv, Terminals, type Pty, type SpawnPty } from './terminal.ts';

class FakePty implements Pty {
  written: string[] = [];
  size: [number, number];
  killed: string | null = null;
  private data: ((d: string) => void)[] = [];
  private exit: ((e: { exitCode: number }) => void)[] = [];
  constructor(
    public file: string,
    public args: string[],
    public opts: Parameters<SpawnPty>[2],
  ) {
    this.size = [opts.cols, opts.rows];
  }
  onData(f: (d: string) => void) {
    this.data.push(f);
  }
  onExit(f: (e: { exitCode: number }) => void) {
    this.exit.push(f);
  }
  write(d: string) {
    this.written.push(d);
  }
  resize(cols: number, rows: number) {
    this.size = [cols, rows];
  }
  kill(signal?: string) {
    this.killed = signal ?? 'SIGTERM';
  }
  print(d: string) {
    for (const f of this.data) f(d);
  }
  end(exitCode: number) {
    for (const f of this.exit) f({ exitCode });
  }
}

const BOOT = '2026-12-05T10:00:00.000Z';
function setup() {
  const ptys: FakePty[] = [];
  const events: TerminalEvent[] = [];
  const t = new Terminals({
    spawn: (file, args, opts) => {
      const p = new FakePty(file, args, opts);
      ptys.push(p);
      return p;
    },
    shell: '/bin/zsh',
    env: { PATH: '/usr/bin', HOME: '/Users/m' },
    bootAt: BOOT,
    emit: (e) => events.push(e),
  });
  return { t, ptys, events };
}
const open = (o: Partial<TerminalOpen> = {}): TerminalOpen => ({ chatId: 'c1', cwd: '/data/workspaces/paris', openedAt: '2026-12-05T10:05:00.000Z', cols: 80, rows: 24, ...o });

describe('Terminals', () => {
  it('opens one login shell per chat in the agent’s workspace; showing the tab again finds the same shell', () => {
    const { t, ptys } = setup();
    const s = t.open(open());
    expect(s).toMatchObject({ shell: 'zsh', cwd: '/data/workspaces/paris', state: 'new', restarted: false, screen: '' });
    expect(ptys[0]).toMatchObject({ file: '/bin/zsh', args: ['-l'], opts: { cwd: '/data/workspaces/paris', cols: 80, rows: 24, env: { PATH: '/usr/bin', HOME: '/Users/m' } } });
    ptys[0]!.print('paris % ');
    expect(t.open(open({ cols: 100, rows: 30 }))).toMatchObject({ screen: 'paris % ' });
    expect(ptys).toHaveLength(1);
    expect(ptys[0]!.size).toEqual([100, 30]);
    t.open(open({ chatId: 'c2' }));
    expect(ptys).toHaveLength(2);
  });

  it('no workspace: the home folder', () => {
    const { t, ptys } = setup();
    t.open(open({ cwd: null }));
    expect(ptys[0]!.opts.cwd).toBeTruthy();
    expect(ptys[0]!.opts.cwd).not.toBe('/data/workspaces/paris');
  });

  it('« New shell » until Master types, then Running; a shell that exits says Ended', () => {
    const { t, ptys, events } = setup();
    t.open(open());
    t.write('c1', 'l');
    t.write('c1', 's\r');
    expect(ptys[0]!.written).toEqual(['l', 's\r']);
    expect(events.filter((e) => e.type === 'session').map((e) => e.type === 'session' && e.session.state)).toEqual(['running']);
    ptys[0]!.end(1);
    expect(events.at(-1)).toMatchObject({ type: 'session', chatId: 'c1', session: { state: 'ended', exitCode: 1 } });
    t.write('c1', 'x');
    expect(ptys[0]!.written).toHaveLength(2);
  });

  it('after an Atlas restart, a tab opened before it gets a new blank shell with the note, until OK', () => {
    const { t, ptys, events } = setup();
    const s = t.open(open({ openedAt: '2026-12-04T18:00:00.000Z' }));
    expect(s).toMatchObject({ state: 'new', restarted: true, screen: '' });
    expect(ptys).toHaveLength(1);
    t.ack('c1');
    expect(events.at(-1)).toMatchObject({ type: 'session', session: { restarted: false, state: 'new' } });
    expect(t.open(open({ openedAt: '2026-12-04T18:00:00.000Z' }))).toMatchObject({ restarted: false });
    // A tab opened after the start: no note.
    expect(t.open(open({ chatId: 'c2' }))).toMatchObject({ restarted: false });
  });

  it('Restart ends the shell and starts a new one; closing the tab ends it; a tab opened again gets a new one', () => {
    const { t, ptys } = setup();
    t.open(open());
    ptys[0]!.print('old');
    expect(t.restart(open())).toMatchObject({ state: 'new', screen: '', restarted: false });
    expect(ptys[0]!.killed).toBe('SIGHUP');
    ptys[0]!.print('late'); // the old shell's last words don't reach the new screen
    expect(t.open(open()).screen).toBe('');
    t.close('c1');
    expect(ptys[1]!.killed).toBe('SIGHUP');
    expect(t.has('c1')).toBe(false);
    // Closed while no page watched: the next open (a new tab, another time) ends the old shell and starts a new one.
    t.open(open());
    t.open(open({ openedAt: '2026-12-05T11:00:00.000Z' }));
    expect(ptys[2]!.killed).toBe('SIGHUP');
    expect(ptys).toHaveLength(4);
    t.closeAll();
    expect(ptys[3]!.killed).toBe('SIGHUP');
  });

  it('keeps only the last SCREEN_MAX characters, in memory', () => {
    const { t, ptys } = setup();
    t.open(open());
    ptys[0]!.print('a'.repeat(SCREEN_MAX));
    ptys[0]!.print('bc');
    const s = t.open(open()).screen;
    expect(s).toHaveLength(SCREEN_MAX);
    expect(s.endsWith('bc')).toBe(true);
  });

  it('clamps sizes from the page', () => {
    const { t, ptys } = setup();
    t.open(open({ cols: Number.NaN, rows: 99999 }));
    expect(ptys[0]!.size).toEqual([2, 500]);
  });
});

describe('shellEnv', () => {
  it('Master’s environment, without Electron’s switches, as a terminal sets it', () => {
    const env = shellEnv({ PATH: '/usr/bin', HOME: '/Users/m', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--x', LANG: 'fr_FR.UTF-8' });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/Users/m', LANG: 'fr_FR.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Atlas' });
  });
});

describe('fromAtlasPage: only the Atlas window’s own page reaches the terminal', () => {
  const app = 'http://127.0.0.1:4317/';
  it('the top frame on the app’s origin', () => {
    expect(fromAtlasPage({ url: 'http://127.0.0.1:4317/#/chat/c1', top: true }, app)).toBe(true);
  });
  it('never a frame (an artifact’s html page), another origin or a broken address', () => {
    expect(fromAtlasPage({ url: 'http://127.0.0.1:4317/api/files/paris/pages/x.html', top: false }, app)).toBe(false);
    expect(fromAtlasPage({ url: 'https://example.com/', top: true }, app)).toBe(false);
    expect(fromAtlasPage({ url: 'http://127.0.0.1:5173/', top: true }, app)).toBe(false);
    expect(fromAtlasPage({ url: 'not a url', top: true }, app)).toBe(false);
  });
});
