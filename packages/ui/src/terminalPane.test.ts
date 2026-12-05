// Master's terminal tab (#506): row 2's state, the restart note, and no terminal outside the desktop app.
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PaneSees, type TerminalPaneTab, type TerminalSession } from '@atlas/shared';
import { shownPath, TerminalBar, TerminalPane, terminalBridge, terminalState } from './TerminalPane.tsx';

const session = (over: Partial<TerminalSession> = {}): TerminalSession => ({ shell: 'zsh', cwd: '/Users/m/Library/Application Support/Atlas/data/workspaces/paris', home: '/Users/m', state: 'new', exitCode: null, restarted: false, screen: '', ...over });
const bar = (s: TerminalSession | null) => renderToString(createElement(TerminalBar, { session: s, cwd: null, agentId: 'paris', onRestart: () => {}, onAck: () => {}, onError: () => {} }));
const tab: TerminalPaneTab = { kind: 'terminal', cwd: '/w/paris', openedBy: 'user', openedAt: '2026-12-05T10:00:00.000Z', focusedAt: '2026-12-05T10:00:00.000Z', active: true };

describe('the terminal tab (#506)', () => {
  it('row 2: the shell, its folder from ~, « New shell » until Master types, then Running; Restart', () => {
    const fresh = bar(session());
    expect(fresh).toContain('<span class="wb-ro">zsh</span>');
    expect(fresh).toContain('~/Library/Application Support/Atlas/data/workspaces/paris');
    expect(fresh).toContain('<span class="wb-state fresh">New shell</span>');
    expect(fresh).toContain('aria-label="Restart the shell"');
    expect(bar(session({ state: 'running' }))).toContain('<span class="wb-state">Running</span>');
    expect(terminalState(session({ state: 'ended', exitCode: 2 })).text).toBe('Ended (exit 2)');
    expect(shownPath('/Users/mx/a', '/Users/m')).toBe('/Users/mx/a');
  });

  it('after an Atlas restart: the note with OK, only then', () => {
    const after = bar(session({ restarted: true }));
    expect(after).toContain('<b>Atlas restarted, so this is a new shell.</b> The last one ended, with anything that was running in it.');
    expect(after).toMatch(/class="wb-strip acc"[^]*>OK<\/button>/);
    expect(after).toContain('New shell');
    expect(bar(session())).not.toContain('Atlas restarted');
  });

  it('no desktop bridge (server mode, a phone, a browser): no terminal, a plain notice', () => {
    expect(terminalBridge()).toBeNull();
    const html = renderToString(createElement(TerminalPane, { chatId: 'c1', tab, agentId: 'paris', onError: () => {} }));
    expect(html).toContain('The terminal opens in the Atlas desktop app only');
    expect(html).not.toContain('sd-term');
  });

  it('is never « What the agent sees »: the pane report has no terminal kind', () => {
    expect(PaneSees.safeParse({ kind: 'terminal', cwd: '/w/paris' }).success).toBe(false);
  });
});
