import { describe, expect, it } from 'vitest';
import { openDb } from './store/db.ts';
import { Bus } from './events.ts';
import { Kanban, NotFoundError } from './kanban.ts';
import { FREE_PROJECT, type ServerEvent } from '@atlas/shared';

/** #562 (Atlas v2): the store keeps chats only; the board, task statuses and numbers went with the tasks. */
function setup() {
  const db = openDb(':memory:');
  const bus = new Bus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  return { db, kanban: new Kanban(db, bus), events };
}

describe('chats in the store', () => {
  it('a new chat: free or in a project, its own conversation, its folder pending, created on the bus', () => {
    const { db, kanban, events } = setup();
    const free = kanban.newChat(null);
    expect(free).toMatchObject({ projectId: FREE_PROJECT, status: 'done', title: 'New chat', parentChat: null, runChat: false, prs: [] });
    expect(free.conversationId).toBeTruthy();
    expect(db.prepare('SELECT state FROM chat_spaces WHERE chat_id = ?').pluck().get(free.id)).toBe('pending');
    expect(events.some((e) => e.type === 'card.updated' && e.card.id === free.id)).toBe(true);
    expect(() => kanban.newChat('nope')).toThrow();
  });

  it('appends messages in sequence', () => {
    const { kanban } = setup();
    const c = kanban.newChat(null);
    kanban.appendMessage(c.id, 'user', 'user', [{ type: 'text', text: 'hi' }]);
    kanban.appendMessage(c.id, 'assistant', 'chat', [{ type: 'text', text: 'hello' }]);
    expect(kanban.messages(c.id).map((m) => [m.seq, m.author])).toEqual([
      [1, 'user'],
      [2, 'chat'],
    ]);
  });

  it('a chat takes a title, a model, an effort and archived; nothing else; a model that does not exist is refused', () => {
    const { kanban } = setup();
    const c = kanban.newChat(null);
    expect(kanban.update(c.id, { title: 'Plan', modelId: 'sonnet', effort: 'high' }, 'user')).toMatchObject({ title: 'Plan', modelId: 'sonnet', effort: 'high' });
    expect(() => kanban.update(c.id, { status: 'ready' } as never, 'user')).toThrow();
    expect(() => kanban.update(c.id, { assignee: 'atlas' } as never, 'user')).not.toThrow(); // unknown keys are dropped
    expect(kanban.get(c.id)).not.toHaveProperty('assignee');
    expect(() => kanban.update(c.id, { modelId: 'gone' }, 'user')).toThrow(/model gone does not exist/);
    expect(kanban.update(c.id, { status: 'archived' }, 'user').status).toBe('archived');
  });

  it('resolves a chat by its id only: old task numbers went with the board', () => {
    const { kanban } = setup();
    const c = kanban.newChat(null);
    expect(kanban.resolve(c.id)).toBe(c.id);
    expect(() => kanban.resolve('#12')).toThrow(NotFoundError);
    expect(() => kanban.get('c_missing')).toThrow(NotFoundError);
  });
});
