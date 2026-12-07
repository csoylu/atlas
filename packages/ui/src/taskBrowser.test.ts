// A task's own browser tab (#519): the row in the task view, its page over the task with Take control / Hand back.
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BrowserTab } from '@atlas/shared';
import { asksMaster, TaskBrowserRow, TaskBrowserView, taskBrowserState } from './TaskBrowser.tsx';
import type { MessageStream } from './useMessages.ts';

const tab = (over: Partial<BrowserTab> = {}): BrowserTab => ({
  chatId: 'c_task',
  projectId: 'atlas',
  agentId: 'atlas',
  url: 'https://x.com/compose/post',
  title: 'Post / X',
  owner: 'agent',
  loading: false,
  error: null,
  crashed: false,
  needs: null,
  via: null,
  action: null,
  agentUsed: true,
  updatedAt: '2026-12-07T09:00:00.000Z',
  ...over,
});
const asked = tab({ owner: 'master', needs: 'close the popup over the composer' });
const stream = { listen: () => () => {} } as unknown as MessageStream;
const noop = () => {};
const view = (t: BrowserTab) =>
  renderToString(createElement(TaskBrowserView, { cardId: 'c_task', tab: t, agentId: 'atlas', stream, status: { available: true, reason: null }, onBack: noop, onError: noop })).replace(/<!-- -->/g, '');

describe('a task’s browser tab (#519)', () => {
  it('the task view has a row for it: the page and who has it; an ask reads as one, with « Open the page »', () => {
    const idle = renderToString(createElement(TaskBrowserRow, { tab: tab(), onOpen: noop }));
    expect(idle).toContain('Browser');
    expect(idle).toContain('Post / X');
    expect(idle).toContain('x.com');
    expect(idle).not.toContain('warn');
    const ask = renderToString(createElement(TaskBrowserRow, { tab: asked, onOpen: noop }));
    expect(ask).toContain('cm-browser warn');
    expect(ask).toContain('atlas needs you: close the popup over the composer');
    expect(ask).toContain('Open the page');
    expect(taskBrowserState(tab({ owner: 'master' }), false).text).toBe('You have control');
    expect(taskBrowserState(tab({ action: { verb: 'clicked', target: 'Post', point: null, at: '' } }), true)).toEqual({ text: 'atlas is driving', tone: 'acc' });
  });

  it('the task opens on its page only while the agent’s ask waits for Master', () => {
    expect(asksMaster(asked)).toBe(true);
    expect(asksMaster(tab({ needs: 'x' }))).toBe(false); // not handed to Master (yet)
    expect(asksMaster(tab({ owner: 'master' }))).toBe(false); // Master took control by hand
    expect(asksMaster(null)).toBe(false);
  });

  it('the page over the task: ‹ Task in the bar, the task’s own tab, the reason and one Hand back', () => {
    const html = view(asked);
    expect(html).toContain('‹ Task');
    expect(html).toContain('data-browser-chat="c_task"');
    expect(html).toContain('<b>atlas asked you</b> close the popup over the composer.');
    expect(html.match(/Hand back to atlas/g)).toHaveLength(1);
    expect(html).not.toContain('Take control');
  });

  it('while the agent drives the task’s page: Take control, no Hand back', () => {
    const html = view(tab());
    expect(html).toContain('atlas is driving');
    expect(html).toContain('Take control');
    expect(html).not.toContain('Hand back');
    // Master took control by hand (no ask): Hand back in the bar.
    expect(view(tab({ owner: 'master' }))).toContain('Hand back to atlas');
  });
});
