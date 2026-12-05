// Master's terminal in the chat's pane (#506, mockup #499 › Terminal): row 2 (the shell, its folder, its state,
// Restart, ⋯), the restart note, and the shell drawn by xterm. The shell runs in the desktop app's main process and
// talks to this page over Electron IPC only (window.atlasTerminal, packages/shared/src/terminal.ts): never through the
// engine, so no agent can read or type into it, and nothing from it is stored. In a browser (server mode, a phone)
// there is no bridge, so no terminal.
import { useEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { TerminalBridge, TerminalOpen, TerminalPaneTab, TerminalSession } from '@atlas/shared';
import { Icon } from './ScreenHeader.tsx';
import { PopButton, PopItem } from './HeadMenu.tsx';
import { EmptyState } from './Kit.tsx';

/** The desktop app's terminal bridge (its preload), or null: no terminal here. */
export const terminalBridge = (): TerminalBridge | null => (typeof window === 'undefined' ? null : ((window as { atlasTerminal?: TerminalBridge }).atlasTerminal ?? null));

/** Row 2's state word: « New shell » until Master types (#506). */
export function terminalState(s: TerminalSession | null): { text: string; fresh: boolean } {
  if (!s) return { text: 'Starting', fresh: false };
  if (s.state === 'ended') return { text: s.exitCode ? `Ended (exit ${s.exitCode})` : 'Ended', fresh: false };
  return s.state === 'new' ? { text: 'New shell', fresh: true } : { text: 'Running', fresh: false };
}

/** The folder as row 2 shows it: the home folder as ~. */
export const shownPath = (path: string, home: string | null): string => (home && (path === home || path.startsWith(home + '/')) ? '~' + path.slice(home.length) : path);

/** A type token's value (« var(--fs-small) » → '13px'): xterm takes numbers, so it reads the tokens, never literals. */
function token(ref: string, el: HTMLElement): string {
  const name = /^var\((--[\w-]+)\)$/.exec(ref)?.[1];
  if (!name) throw new Error(`not a token: ${ref}`);
  return getComputedStyle(el).getPropertyValue(name).trim();
}

/** The theme's colours for xterm (it draws with its own styles): the panel's surface and text, both themes. */
function themeOf(el: HTMLElement) {
  const css = getComputedStyle(el);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return { background: v('--sheet'), foreground: v('--text'), cursor: v('--text'), cursorAccent: v('--sheet'), selectionBackground: v('--accent-soft') };
}

export function TerminalPane(props: { chatId: string; tab: TerminalPaneTab; agentId: string | null; onError(e: unknown): void }) {
  const { chatId, tab, onError } = props;
  const bridge = terminalBridge();
  const box = useRef<HTMLDivElement>(null);
  const term = useRef<{ t: Terminal; fit: FitAddon } | null>(null);
  const [session, setSession] = useState<TerminalSession | null>(null);
  const ask = (cols: number, rows: number): TerminalOpen => ({ chatId, cwd: tab.cwd, openedAt: tab.openedAt, cols, rows });
  useEffect(() => {
    const el = box.current;
    if (!bridge || !el) return;
    let live = true;
    let off = () => {};
    let ro: ResizeObserver | null = null;
    let themes: MutationObserver | null = null;
    void Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')])
      .then(async ([{ Terminal }, { FitAddon }]) => {
        if (!live) return;
        const t = new Terminal({
          // The app's mono at the small size and normal line height (type tokens, both read from styles.css).
          fontFamily: token('var(--mono)', el),
          fontSize: parseFloat(token('var(--fs-small)', el)),
          lineHeight: parseFloat(token('var(--lh-normal)', el)) / 100,
          cursorBlink: true,
          scrollback: 5000,
          allowProposedApi: false,
          theme: themeOf(el),
        });
        const fit = new FitAddon();
        t.loadAddon(fit);
        t.open(el);
        fit.fit();
        term.current = { t, fit };
        // Events first, so nothing printed between the open and the listener is lost.
        let ready = false;
        const early: string[] = [];
        off = bridge.on((e) => {
          if (e.chatId !== chatId) return;
          if (e.type === 'data') {
            if (ready) t.write(e.data);
            else early.push(e.data);
          } else setSession(e.session);
        });
        const s = await bridge.open(ask(t.cols, t.rows));
        if (!live) return;
        setSession(s);
        // The shell's screen so far (this app's memory), then what came while it was asked for.
        t.write(s.screen);
        ready = true;
        // `early` may repeat the screen's end; the screen was read after them, so only the ones after it are new: none.
        early.length = 0;
        t.onData((d) => bridge.write(chatId, d));
        t.onResize(({ cols, rows }) => bridge.resize(chatId, cols, rows));
        ro = new ResizeObserver(() => el.clientWidth > 0 && fit.fit());
        ro.observe(el);
        // The app's theme can change while it shows.
        themes = new MutationObserver(() => (t.options.theme = themeOf(el)));
        themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-accent'] });
        t.focus();
      })
      .catch(onError);
    return () => {
      live = false;
      off();
      ro?.disconnect();
      themes?.disconnect();
      term.current?.t.dispose();
      term.current = null;
    };
    // A new tab (closed and opened again) is a new shell: its opening time is part of the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, chatId, tab.openedAt]);
  if (!bridge)
    return <EmptyState title="The terminal opens in the Atlas desktop app only" />;
  const restart = () => {
    const t = term.current?.t;
    if (!t) return;
    t.reset();
    bridge.restart(ask(t.cols, t.rows)).then((s) => {
      setSession(s); // a new shell: its output comes as events (its screen is empty here)
      t.focus();
    }, onError);
  };
  return (
    <>
      <TerminalBar session={session} cwd={tab.cwd} agentId={props.agentId} onRestart={restart} onAck={() => bridge.ack(chatId)} onError={onError} />
      <div className="sd-term" ref={box} role="region" aria-label="Terminal" />
    </>
  );
}

/** Row 2 (the shell, its folder, its state, Restart, ⋯) and the restart note (#506). */
export function TerminalBar(props: { session: TerminalSession | null; cwd: string | null; agentId: string | null; onRestart(): void; onAck(): void; onError(e: unknown): void }) {
  const { session, onError } = props;
  const where = session?.cwd ?? props.cwd ?? '';
  const shown = shownPath(where, session?.home ?? null);
  const state = terminalState(session);
  return (
    <>
      <div className="sd-bar">
        <span className="wb-ro">{session?.shell ?? 'shell'}</span>
        <span className="sd-path mono" title={where}>
          <span>{shown}</span>
        </span>
        <span className={'wb-state' + (state.fresh ? ' fresh' : '')}>{state.text}</span>
        <button type="button" className="sd-btn icon-only" title="Restart the shell" aria-label="Restart the shell" onClick={props.onRestart}>
          <Icon.restore />
        </button>
        <PopButton className="sd-btn icon-only" title="More" ariaLabel="More" label={<Icon.dots />}>
          {(close) => (
            <>
              <div className="pop-info">
                <span>Your own shell, not sandboxed. {props.agentId ? `${props.agentId} can’t see or use it.` : 'No agent can see or use it.'}</span>
                <span className="pop-path">{where}</span>
              </div>
              <div className="pop-sep" />
              <PopItem
                icon={<Icon.code />}
                onClick={() => {
                  close();
                  void navigator.clipboard.writeText(where).catch(onError);
                }}
              >
                Copy the folder’s path
              </PopItem>
            </>
          )}
        </PopButton>
      </div>
      {session?.restarted && (
        <div className="wb-strip acc" role="status">
          <Icon.info />
          <span className="grow">
            <b>Atlas restarted, so this is a new shell.</b> The last one ended, with anything that was running in it.
          </span>
          <button type="button" className="btn small" onClick={props.onAck}>
            OK
          </button>
        </div>
      )}
    </>
  );
}
