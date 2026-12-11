import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Inbox, ServerEvent } from '@atlas/shared';
import { launch } from '../test/kit/index.ts';

/**
 * The Inbox (Atlas v2, #562): no task cards. « Needs you » comes from chats' open questions (chatAsk.test.ts), merge
 * steps waiting for Accept (chatAsk.test.ts) and workflow items (workflowChats.test.ts); « Updates » are rows.
 */
/** A fresh engine says Atlas's Review workflow is not set up (reviewFlow.ts): not these tests' business. */
const clear = (e: Awaited<ReturnType<typeof launch>>['engine']) => {
  for (const n of e.notifications.list()) e.notifications.archive(n.id);
};

describe('inbox', () => {
  it('updates: newest first; read, archive, archive all read; a chat of an archived project drops out', async () => {
    const { engine: e } = await launch();
    clear(e);
    e.projects.create({ name: 'Notes' });
    const chat = e.kanban.newChat('notes');
    e.notifications.create({ kind: 'workflow.notify', title: 'Funding digest', body: '1 doc', cardId: chat.id });
    e.notifications.create({ kind: 'github.unreadable', title: 'GitHub', body: 'gh: HTTP 401' });
    e.notifications.create({ kind: 'plan.switched', title: 'Claude plan limit reached', body: 'Work moved to the API key account' });

    let inbox = e.notifications.inbox();
    expect(inbox.needsYou).toEqual([]);
    expect(inbox.updates.map((u) => [u.kind, u.title, u.body, u.projectId, !!u.readAt])).toEqual([
      ['plan.switched', 'Claude plan limit reached', 'Work moved to the API key account', null, false],
      ['github.unreadable', 'GitHub', 'gh: HTTP 401', null, false],
      ['workflow.notify', 'Funding digest', '1 doc', 'notes', false],
    ]);
    expect(inbox.badge).toBe(3);

    const [system, gh, digest] = inbox.updates;
    e.notifications.read(digest!.id);
    e.notifications.read(digest!.id); // twice: no-op
    e.notifications.archive(gh!.id);
    inbox = e.notifications.inbox();
    expect(inbox.updates.map((u) => u.kind)).toEqual(['plan.switched', 'workflow.notify']);
    expect(inbox.badge).toBe(1);
    expect(e.notifications.list().find((n) => n.id === gh!.id)).toMatchObject({ archivedAt: expect.any(String), readAt: expect.any(String) });

    e.projects.archive('notes');
    expect(e.notifications.inbox().updates.map((u) => u.id)).toEqual([system!.id]);
    e.projects.restore('notes');
    expect(e.notifications.archiveRead()).toBe(1);
    expect(e.notifications.inbox().updates.map((u) => u.id)).toEqual([system!.id]);
    expect(() => e.notifications.read(9999)).toThrow(/not found/);
  });

  it('serves the inbox over the API: list, read, archive, archive all read', async () => {
    const l = await launch();
    const e = l.engine;
    clear(e);
    e.notifications.create({ kind: 'workflow.failed', title: 'Nightly', body: 'step 2 failed' });
    const events: ServerEvent[] = [];
    e.bus.on((ev) => events.push(ev));
    const get = async () => (await l.call<Inbox>('GET', '/inbox')).body;

    const [u] = (await get()).updates;
    expect(u).toMatchObject({ kind: 'workflow.failed', readAt: null, archivedAt: null });
    expect((await l.call('POST', `/notifications/${u!.id}/read`)).status).toBe(204);
    expect(events.map((ev) => ev.type)).toContain('inbox.changed');
    expect((await get()).badge).toBe(0);
    expect((await l.call('POST', '/notifications/archive-read')).body).toEqual({ archived: 1 });
    expect((await get()).updates).toEqual([]);
    expect((await l.call('POST', `/notifications/${u!.id}/archive`)).status).toBe(204); // already archived: fine
    expect((await l.call('POST', '/notifications/9999/archive')).status).toBe(404);
    expect((await l.call('POST', '/notifications/abc/read')).status).toBe(400);
  });

  it('keeps read and archived state across a restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const dbFile = join(dataDir, 'atlas.db');
    const first = await launch({ dbFile, dataDir });
    clear(first.engine);
    const a = first.engine.notifications.create({ kind: 'workflow.notify', title: 'A', body: 'a' });
    const b = first.engine.notifications.create({ kind: 'workflow.notify', title: 'B', body: 'b' });
    first.engine.notifications.archive(a.id);
    first.engine.notifications.read(b.id);
    await first.engine.stop();

    const again = await launch({ dbFile, dataDir });
    const after = again.engine.notifications.inbox();
    expect(after.updates).toMatchObject([{ id: b.id, readAt: expect.any(String) }]);
    expect(after.badge).toBe(0);
  });
});
