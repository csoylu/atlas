import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Card, ChildChat, Message } from '@atlas/shared';
import { Activity } from './CardPanel.tsx';
import { TreeDock } from './ChatTree.tsx';
import { TreeCtx, TreeStore } from './treeStore.ts';
import type { MessageStream } from './useMessages.ts';
import { NO_DRAFT } from './streamDraft.ts';

/** #543: a parent chat shows one card per sub-chat its turn started, the notes land on them, the dock and Stop all. */
const AT = '2026-12-08T10:00:00.000Z';
const card = { id: 'c_parent0', conversationId: 'cv1', assignee: 'atlas', status: 'done', block: null, board: 'direct' } as unknown as Card;
const stream: MessageStream = { push() {}, listen: () => () => {} };
const kid = (chatId: string, title: string, state: ChildChat['state'], over: Partial<ChildChat> = {}): ChildChat =>
  ({ chatId, title, agentId: 'atlas', modelId: null, depth: 1, state, reason: null, step: null, workspace: null, branch: null, createdAt: AT, children: 0, ...over }) as ChildChat;
const KIDS = [kid('c_aaaaaaaa', 'Kill/restart test', 'working', { step: 'shell: npm test' }), kid('c_bbbbbbbb', 'Screenshots', 'done'), kid('c_cccccccc', 'Changelog check', 'failed', { reason: 'the model returned 529' })];
const label = (k: ChildChat) => `Sub-agent chat [${k.title}](#/chat/${k.chatId}) (${k.chatId})`;
const msgs: Message[] = [
  { id: 'u1', conversationId: 'cv1', seq: 1, role: 'user', author: 'user', content: [{ type: 'text', text: 'Run the checks.' }], at: AT },
  {
    id: 'a1', conversationId: 'cv1', seq: 2, role: 'assistant', author: 'atlas', at: AT,
    content: KIDS.map((k, i) => ({ type: 'tool_use', id: 't' + i, name: 'agent_run', input: { prompt: k.title } })),
  },
  { id: 'r1', conversationId: 'cv1', seq: 3, role: 'user', author: 'tool', at: AT, content: KIDS.map((k, i) => ({ type: 'tool_result', tool_use_id: 't' + i, content: `started sub-agent chat ${k.chatId} ("${k.title}", depth 1).` })) },
  { id: 'n1', conversationId: 'cv1', seq: 4, role: 'user', author: 'system', at: AT, content: [{ type: 'text', text: `${label(KIDS[0]!)} writes (answer with agent_run, chat: "c_aaaaaaaa"):\n\nHalf way there.` }] },
  { id: 'n2', conversationId: 'cv1', seq: 5, role: 'user', author: 'system', at: AT, content: [{ type: 'text', text: `${label(KIDS[1]!)} finished its turn. Its result:\n\nAll 14 screens pass.` }] },
];

async function storeWith(kids: ChildChat[]): Promise<TreeStore> {
  const s = new TreeStore(async (id) => (id === card.id ? kids : []), (e) => { throw e; });
  s.sync([card.id]);
  await vi.runAllTimersAsync();
  return s;
}
const wrap = (s: TreeStore, el: ReactNode) => renderToStaticMarkup(createElement(TreeCtx.Provider, { value: s }, el));

describe('the parent chat (#543)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('one card per sub-chat the turn started, in its state; the result lands on its card, a message up stays a row', async () => {
    const s = await storeWith(KIDS);
    const results = new Map(KIDS.map((k, i) => ['t' + i, { content: `started sub-agent chat ${k.chatId} ("${k.title}", depth 1).`, isError: false }]));
    const convo = { messages: msgs, run: null, draft: NO_DRAFT, results, timings: new Map(), timeline: { runs: [], rewinds: [], summary: null }, isLive: () => false };
    const html = wrap(s, createElement(Activity, { convo: convo as never, card, stream, empty: '', onError() {} }));
    expect(html.match(/class="chat-row[^"]*kid[ "]/g)).toHaveLength(3);
    expect(html).toContain('data-state="working"');
    expect(html).toContain('data-state="done"');
    expect(html).toContain('data-state="failed"');
    expect(html).toContain('All 14 screens pass.'); // the result, on the done card
    expect(html).toContain('Send back');
    expect(html).toContain('Retry');
    expect(html).toContain('The model returned 529.');
    expect(html).toContain('Message from'); // the message up, as a row
    expect(html).not.toContain('finished its turn'); // the raw note is not shown
  });

  it('the dock pins the working ones and Stop all counts every chat still running below', async () => {
    const s = await storeWith(KIDS);
    const html = wrap(s, createElement(TreeDock, { chatId: card.id, onError() {} }));
    expect(html).toContain('k-dock');
    expect(html).toContain('Kill/restart test');
    expect(html).not.toContain('Screenshots');
    expect(html).toMatch(/<b>1 chat<\/b> running under this one/);
    expect(html).toContain('Stop all');
    const mine = wrap(s, createElement(TreeDock, { chatId: card.id, self: 'atlas', onError() {} }));
    expect(mine).toContain('@atlas is working · ');
  });

  it('nothing is pinned when nothing runs', async () => {
    const s = await storeWith([kid('c_bbbbbbbb', 'Screenshots', 'done')]);
    expect(wrap(s, createElement(TreeDock, { chatId: card.id, onError() {} }))).toBe('');
  });
});
