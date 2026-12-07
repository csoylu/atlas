// A task's own browser tab (#519): the row in the task view, its page over the task with one Stop (#525).
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BrowserTab } from '@atlas/shared';
import { TaskBrowserRow, TaskBrowserView, taskBrowserState } from './TaskBrowser.tsx';
import type { MessageStream } from './useMessages.ts';

const tab = (over: Partial<BrowserTab> = {}): BrowserTab => ({
  chatId: 'c_task',
  projectId: 'atlas',
  agentId: 'atlas',
  url: 'https://x.com/compose/post',
  title: 'Post / X',
  loading: false,
  error: null,
  crashed: false,
  via: null,
  action: null,
  agentUsed: true,
  running: false,
  stopped: false,
  updatedAt: '2026-12-07T09:00:00.000Z',
  ...over,
});
const acting = () => ({ verb: 'clicked' as const, target: 'Post', point: null, at: new Date().toISOString() });
const stream = { listen: () => () => {} } as unknown as MessageStream;
const noop = () => {};
const view = (t: BrowserTab) =>
  renderToString(createElement(TaskBrowserView, { cardId: 'c_task', tab: t, agentId: 'atlas', stream, status: { available: true, reason: null }, onBack: noop, onError: noop })).replace(/<!-- -->/g, '');

describe('a task’s browser tab (#519, #525)', () => {
  it('the task view has a row for it: the page and its state', () => {
    const idle = renderToString(createElement(TaskBrowserRow, { tab: tab(), onOpen: noop }));
    expect(idle).toContain('Browser');
    expect(idle).toContain('Post / X');
    expect(idle).toContain('x.com');
    expect(idle).not.toContain('warn');
    expect(taskBrowserState(tab({ action: acting() }), true)).toEqual({ text: 'atlas is driving', tone: 'acc' });
    expect(taskBrowserState(tab({ running: true, stopped: true }), false).text).toBe('Stopped for this run');
    // Stopped by a run that ended: nothing to say any more.
    expect(taskBrowserState(tab({ running: false, stopped: false }), false).text).toBe('x.com');
  });

  it('the page over the task: ‹ Task, and Stop while the agent’s run is live; never Take control or Hand back', () => {
    const live = view(tab({ running: true, action: acting() }));
    expect(live).toContain('‹ Task');
    expect(live).toContain('data-browser-chat="c_task"');
    expect(live).toContain('atlas is driving');
    expect(live.match(/>Stop</g)).toHaveLength(1);
    for (const html of [live, view(tab()), view(tab({ running: true, stopped: true }))]) {
      expect(html).not.toContain('Take control');
      expect(html).not.toContain('Hand back');
    }
    // No run: no Stop. Stopped: a quiet note instead of the button.
    expect(view(tab())).not.toContain('>Stop<');
    const stopped = view(tab({ running: true, stopped: true }));
    expect(stopped).not.toContain('>Stop<');
    expect(stopped).toContain('Stopped for this run');
  });
});
