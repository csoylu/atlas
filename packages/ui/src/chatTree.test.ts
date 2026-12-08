import { describe, expect, it } from 'vitest';
import type { Card, ChildChat, Message } from '@atlas/shared';
import { activeBelow, forest, lineage, parseTreeNote, spawnedIn, stateOf, STATE_WORD, stoppedBelow, treeNotes, treeState } from './chatTree.ts';

const chat = (id: string, over: Partial<Card> = {}): Card =>
  ({ id, title: id, parentChat: null, working: false, createdAt: '2026-12-08T10:00:00Z', updatedAt: '2026-12-08T10:00:00Z', ...over }) as Card;
const kid = (chatId: string, state: ChildChat['state'], over: Partial<ChildChat> = {}): ChildChat =>
  ({ chatId, title: chatId, state, step: null, reason: null, depth: 1, children: 0, ...over }) as ChildChat;
const sys = (id: string, text: string): Message => ({ id, seq: 1, role: 'user', author: 'system', content: [{ type: 'text', text }], at: '' }) as unknown as Message;

// The exact notes the engine writes (packages/engine/src/children.ts).
const LABEL = 'Sub-agent chat [Kill/restart test](#/chat/c_1a2b3c4d) (c_1a2b3c4d)';

describe('parseTreeNote', () => {
  it('reads a message up, a result and each failure', () => {
    expect(parseTreeNote(`${LABEL} writes (answer with agent_run, chat: "c_1a2b3c4d"):\n\nNow kanban.`)).toEqual({ kind: 'message', chatId: 'c_1a2b3c4d', title: 'Kill/restart test', text: 'Now kanban.' });
    expect(parseTreeNote(`${LABEL} finished its turn. Its result:\n\nAll green.\n\nPR opened.`)).toMatchObject({ kind: 'result', text: 'All green.\n\nPR opened.' });
    expect(parseTreeNote(`${LABEL} failed: rate limited. Retry later. Continue it with agent_run (chat: "c_1a2b3c4d"), or start another.`)).toMatchObject({
      kind: 'failed',
      text: 'rate limited. Retry later',
    });
    expect(parseTreeNote(`${LABEL} was stopped by the loop guard: 3 identical calls. Continue it with agent_run (chat: "c_1a2b3c4d") if it should go on.`)).toMatchObject({
      kind: 'failed',
      text: 'stopped by the loop guard: 3 identical calls',
    });
    expect(parseTreeNote(`${LABEL} could not start: its workspace could not be made (ENOSPC). Continue it with agent_run (chat: "c_1a2b3c4d") to try again.`)).toMatchObject({
      kind: 'failed',
      text: 'could not start: its workspace could not be made (ENOSPC)',
    });
  });

  it('leaves any other text alone', () => {
    expect(parseTreeNote('Card “X” (#5) finished: Done.')).toBeNull();
    expect(parseTreeNote(`${LABEL} did something new`)).toBeNull();
  });

  it('keeps the latest result and message per child', () => {
    const n = treeNotes([
      sys('m1', `${LABEL} writes (answer with agent_run, chat: "c_1a2b3c4d"):\n\nfirst`),
      sys('m2', `${LABEL} writes (answer with agent_run, chat: "c_1a2b3c4d"):\n\nsecond`),
      sys('m3', `${LABEL} finished its turn. Its result:\n\ndone`),
      sys('m4', 'something else'),
    ]);
    expect([...n.byMessage.keys()]).toEqual(['m1', 'm2', 'm3']);
    expect(n.up.get('c_1a2b3c4d')).toMatchObject({ id: 'm2', note: { text: 'second' } });
    expect(n.result.get('c_1a2b3c4d')).toMatchObject({ id: 'm3', note: { kind: 'result' } });
  });
});

describe('spawnedIn', () => {
  it('lists the chats a turn started, not the ones it continued', () => {
    const turn = [
      { id: 'a', role: 'assistant', author: 'atlas', content: [
        { type: 'tool_use', id: 't1', name: 'agent_run', input: { prompt: 'x' } },
        { type: 'tool_use', id: 't2', name: 'agent_run', input: { chat: 'c_old', prompt: 'more' } },
        { type: 'tool_use', id: 't3', name: 'shell', input: {} },
        { type: 'tool_use', id: 't4', name: 'agent_run', input: { prompt: 'y' } },
      ] },
    ] as unknown as Message[];
    const results = new Map([
      ['t1', { content: 'started sub-agent chat c_aaaa1111 ("A", depth 1). Its result comes back here.' }],
      ['t2', { content: 'started sub-agent chat c_old' }],
      ['t4', { content: 'error: too deep' }],
    ]);
    expect(spawnedIn(turn, results)).toEqual(['c_aaaa1111']);
  });
});

describe('the tree', () => {
  it('nests children under their parent, roots latest first, children in start order', () => {
    const cs = [
      chat('r1', { updatedAt: '2026-12-08T09:00:00Z' }),
      chat('r2', { updatedAt: '2026-12-08T11:00:00Z' }),
      chat('k2', { parentChat: 'r1', createdAt: '2026-12-08T10:05:00Z' }),
      chat('k1', { parentChat: 'r1', createdAt: '2026-12-08T10:01:00Z' }),
      chat('g1', { parentChat: 'k1' }),
      chat('orphan', { parentChat: 'gone' }),
    ];
    const f = forest(cs);
    expect(f.map((n) => n.chat.id)).toEqual(['r2', 'r1']);
    expect(f[1]!.kids.map((n) => n.chat.id)).toEqual(['k1', 'k2']);
    expect(f[1]!.kids[0]!.kids.map((n) => n.chat.id)).toEqual(['g1']);
    expect(lineage(cs, 'g1').map((c) => c.id)).toEqual(['r1', 'k1']);
    expect(lineage(cs, 'r1')).toEqual([]);
  });

  it('reads « waiting » as queued, « asking » as waits for you', () => {
    expect(treeState('waiting')).toBe('queued');
    expect(treeState('asking')).toBe('asking');
    expect(STATE_WORD.asking).toBe('waits for you');
    expect(stateOf(chat('a', { working: true, parentChat: 'p' }), kid('a', 'done'))).toBe('working');
    expect(stateOf(chat('a', { parentChat: 'p' }), kid('a', 'stopped'))).toBe('stopped');
    expect(stateOf(chat('a'), undefined)).toBe('idle');
  });

  it('counts what still runs and what was stopped, every level', () => {
    const lists: Record<string, ChildChat[]> = {
      p: [kid('a', 'working'), kid('b', 'done'), kid('c', 'stopped')],
      a: [kid('g', 'waiting', { depth: 2 }), kid('h', 'stopped', { depth: 2 })],
    };
    const of = (id: string) => lists[id];
    expect(activeBelow(of, 'p')).toBe(2);
    expect(stoppedBelow(of, 'p')).toBe(2);
    expect(activeBelow(of, 'b')).toBe(0);
  });
});
