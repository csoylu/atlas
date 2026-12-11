import { afterEach, describe, expect, it } from 'vitest';
import { fakeClone, launch, testChat } from '../test/kit/index.ts';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { FREE_PROJECT, MEMORY_BUDGET, MEMORY_BUDGET_GLOBAL, type ContentBlock, type Memory, type MemoryChange } from '@atlas/shared';
import { migrate } from './store/db.ts';
import type { Engine } from './index.ts';
import { FakeProvider } from './providers/fake.ts';
import { runTeamTool, type TeamToolContext } from './teamTools.ts';
import { isSimilar, terms } from './memory.ts';

let engine: Engine | undefined;
afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});
const V = (projectId = 'atlas') => ({ projectId });
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const start = async (fake = new FakeProvider([])) => (engine = (await launch({ provider: fake, projects: { clone: fakeClone } })).engine);
const ctxFor = (e: Engine, projectId: string = 'atlas'): TeamToolContext => ({ kanban: e.kanban, memories: e.memories, workflows: e.workflows, cardId: e.kanban.newChat(projectId).id, source: null });

describe('memory v2: migration of the v1 text', () => {
  it('0033 turns every non-empty line into a rule of the same scope; the v2 cut (#562) then makes the private ones stale project memories', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'store', 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0033').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.pragma('foreign_keys = ON');
    const long = 'L'.repeat(700);
    db.prepare('INSERT INTO memory (agent_id, text, updated_by, updated_at) VALUES (?, ?, ?, ?)').run('atlas', `npm is not on PATH\r\n\n- Master likes Linear\n  \n${long}\n-`, 'atlas', '2026-11-10T08:00:00Z');
    db.prepare('INSERT INTO memory (agent_id, text, updated_by, updated_at) VALUES (?, ?, ?, ?)').run('shared', 'Repo is ~/atlas', 'user', '2026-11-11T08:00:00Z');
    db.prepare('INSERT INTO memory (agent_id, text, updated_by, updated_at) VALUES (?, ?, ?, ?)').run('munih', '', 'user', '2026-11-11T08:00:00Z');
    expect(migrate(db)).toContain('0033_memories.sql');
    const row = (t: string, scope: string, status: string, at: string, by: string) => ({ kind: 'rule', scope, text: t, status, pinned: 0, created_at: at, updated_by: by });
    expect(db.prepare('SELECT kind, scope, text, status, pinned, created_at, updated_by FROM memories ORDER BY id').all()).toEqual([
      row('npm is not on PATH', 'shared', 'stale', '2026-11-10T08:00:00Z', 'atlas'),
      row('Master likes Linear', 'shared', 'stale', '2026-11-10T08:00:00Z', 'atlas'),
      row(long, 'shared', 'stale', '2026-11-10T08:00:00Z', 'atlas'),
      row('Repo is ~/atlas', 'shared', 'active', '2026-11-11T08:00:00Z', 'user'),
    ]);
    expect(db.prepare("SELECT before_scope FROM memory_changes WHERE action = 'stale' ORDER BY memory_id").pluck().all()).toEqual(['agent:atlas', 'agent:atlas', 'agent:atlas']);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory'").get()).toBeUndefined();
    expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'linear'").all()).toEqual([{ rowid: 2 }]);
  });
});

describe('memory v2: store', () => {
  it('adds, lists, searches, edits, archives and restores, logging each change; undo goes back one step', async () => {
    const e = await start();
    const m = e.memories;
    const a = m.add({ kind: 'fact', scope: 'shared', projectId: 'atlas', text: 'Prod ClickHouse is reachable through Teleport only' }, 'chat', { conversationId: 'conv_x', seq: 4 });
    const b = m.add({ kind: 'rule', scope: 'global', text: 'Run the tests before every commit' }, 'user');
    expect(a).toMatchObject({ kind: 'fact', status: 'active', pinned: false, sourceConversationId: 'conv_x', sourceSeq: 4, sourceCardId: null, updatedBy: 'chat' });
    expect(m.list({ kind: 'rule' }).map((x) => x.id)).toEqual([b.id]);
    expect(m.list({ scope: 'shared' }).map((x) => x.id)).toEqual([a.id]);
    expect(m.list({ q: 'teleport' }).map((x) => x.id)).toEqual([a.id]);
    expect(m.list({ q: 'tests' }).map((x) => x.id)).toEqual([b.id]); // porter stemming: test = tests
    expect(() => m.add({ kind: 'fact', scope: 'agent:nobody' as never, text: 'x' }, 'user')).toThrow();
    expect(() => m.add({ kind: 'fact', scope: 'shared', text: 'x'.repeat(501) }, 'user')).toThrow();

    m.update(a.id, { text: 'Prod ClickHouse: Teleport only, RW needs a 4h request' }, 'chat');
    expect(m.list({ q: 'request' }).map((x) => x.id)).toEqual([a.id]); // the FTS index follows edits
    expect(m.list({ q: 'reachable' })).toEqual([]);
    const confirmed = m.update(a.id, { text: 'Prod ClickHouse: Teleport only, RW needs a 4h request' }, 'chat');
    expect(confirmed.confirmedAt >= confirmed.updatedAt).toBe(true);
    m.forget(b.id, 'chat');
    expect(m.get(b.id).status).toBe('archived');
    expect(m.alwaysOn(V())).toEqual([]);
    m.update(b.id, { status: 'active' }, 'user');
    expect(m.alwaysOn(V()).map((x) => x.id)).toEqual([b.id]);

    const changes = m.changes('2000-01-01');
    expect(changes.map((c) => [c.memoryId, c.action])).toEqual([
      [b.id, 'restore'],
      [b.id, 'forget'],
      [a.id, 'confirm'],
      [a.id, 'update'],
      [b.id, 'add'],
      [a.id, 'add'],
    ]);
    // Only the latest change of a memory can be undone.
    const oldAdd = changes.find((c) => c.memoryId === b.id && c.action === 'add')!;
    expect(() => m.undo(oldAdd.id, 'user')).toThrow(/undo the newer change first/);
    const edit = changes.find((c) => c.action === 'update')!;
    expect(m.undo(edit.id, 'user').text).toBe('Prod ClickHouse is reachable through Teleport only');
    expect(() => m.undo(edit.id, 'user')).toThrow(/already undone/);
    const restore = changes[0]!;
    expect(m.undo(restore.id, 'user').status).toBe('archived');
    const c = m.add({ kind: 'fact', scope: 'shared', text: 'Something new' }, 'chat');
    expect(m.undo(m.changes('2000-01-01')[0]!.id, 'user')).toMatchObject({ id: c.id, status: 'archived' }); // undo an add = archive
    expect(m.get(c.id)).toBeTruthy(); // never deleted
  });

  it('keeps the always-on memory within the budget, per project + global, and refuses writes past it', async () => {
    const e = await start();
    const m = e.memories;
    e.projects.create({ name: 'Datinel' });
    const rule = (n: number) => 'r'.repeat(n);
    for (let i = 0; i < 5; i++) m.add({ kind: 'rule', scope: 'shared', projectId: 'atlas', text: rule(500) }, 'chat');
    expect(m.used(V())).toBe(2500);
    m.add({ kind: 'preference', scope: 'shared', projectId: 'atlas', text: rule(400) }, 'chat');
    expect(() => m.add({ kind: 'rule', scope: 'shared', projectId: 'atlas', text: rule(101) }, 'chat')).toThrow(/3001\/3000.*Merge or shorten/s);
    // Facts aren't always on: no budget.
    const fact = m.add({ kind: 'fact', scope: 'shared', projectId: 'atlas', text: rule(500) }, 'chat');
    expect(() => m.update(fact.id, { pinned: true }, 'user')).toThrow(/3400\/3000/);
    expect(() => m.update(fact.id, { kind: 'rule' }, 'user')).toThrow(/3400\/3000/);
    // Global rows count for every project: Datinel has room, Atlas doesn't.
    expect(() => m.add({ kind: 'rule', scope: 'global', text: rule(200) }, 'user')).toThrow(/Atlas would be 3100/);
    m.add({ kind: 'rule', scope: 'shared', projectId: 'datinel', text: rule(200) }, 'user');
    expect(m.used(V('datinel'))).toBe(200);
    // Forgetting makes room again; a project already over the budget (v1 migration) can still shrink.
    const first = m.alwaysOn(V())[0]!;
    m.forget(first.id, 'chat');
    m.add({ kind: 'rule', scope: 'global', text: rule(200) }, 'user');
    const own = () => m.alwaysOn(V()).find((x) => x.scope === 'shared')!;
    e.db.prepare('UPDATE memories SET text = ? WHERE id = ?').run(rule(1500), own().id);
    expect(m.used(V())).toBeGreaterThan(MEMORY_BUDGET);
    m.update(own().id, { text: rule(100) }, 'chat');
    expect(m.used(V())).toBeLessThanOrEqual(MEMORY_BUDGET);
  });

  it('finds similar memories by shared keywords, not by common words', () => {
    expect(terms('The user LIKES short answers, the user!')).toEqual(['user', 'likes', 'short', 'answers']);
    expect(isSimilar('The user likes short answers', 'user likes answers that are short')).toBe(true);
    expect(isSimilar('Run tests before committing', 'run the tests before a commit')).toBe(true);
    expect(isSimilar('Run tests before committing', 'The orb is sea teal')).toBe(false);
    expect(isSimilar('npm is not on PATH', 'NPM is not on path ')).toBe(true);
  });
});

describe('memory v2: tools', () => {
  it('memory_add refuses while similar memories exist, until update: id or new: true', async () => {
    const e = await start();
    const ctx = ctxFor(e);
    expect(runTeamTool('memory_add', { kind: 'preference', text: 'The user likes short answers' }, ctx)).toMatchObject({ isError: false, output: expect.stringMatching(/^saved m1 \(preference, project\) · always-on 28\/3000 chars \(global 0\/2000\)$/) });
    const refused = runTeamTool('memory_add', { kind: 'preference', scope: 'global', text: 'User likes answers that are short' }, ctx);
    expect(refused.isError).toBe(true);
    expect(refused.output).toMatch(/^Nothing saved: similar memories exist\.\n- \[m1 · preference · project · \d{4}-\d\d-\d\d\] The user likes short answers\n.*update: <id>.*new: true/s);
    expect(e.memories.list()).toHaveLength(1);
    expect(runTeamTool('memory_add', { kind: 'preference', text: 'The user likes very short answers', update: 'm1' }, ctx).output).toMatch(/^updated m1/);
    expect(e.memories.get(1).text).toBe('The user likes very short answers');
    expect(runTeamTool('memory_add', { kind: 'fact', scope: 'global', text: 'Short answers are also liked by the user in voice', new: true }, ctx).output).toMatch(/^saved m2 \(fact, global\)/);
    // Unrelated text goes straight in.
    expect(runTeamTool('memory_add', { kind: 'fact', text: 'The orb is sea teal' }, ctx).isError).toBe(false);
    // A free chat has only the global memory (decision 5a).
    expect(runTeamTool('memory_add', { kind: 'fact', text: 'Something else entirely' }, ctxFor(e, FREE_PROJECT))).toMatchObject({ isError: true, output: 'a free chat has only the global memory: use scope global' });
  });

  it("update, forget and search work on this project's and global memories only", async () => {
    const e = await start();
    e.projects.create({ name: 'Datinel' });
    const theirs = e.memories.add({ kind: 'fact', scope: 'shared', projectId: 'datinel', text: 'Datinel owns the billing service' }, 'user');
    const shared = e.memories.add({ kind: 'fact', scope: 'shared', projectId: 'atlas', text: 'Billing service runs on port 4317' }, 'user');
    const ctx = ctxFor(e);
    expect(runTeamTool('memory_update', { id: theirs.id, text: 'x' }, ctx)).toMatchObject({ isError: true, output: `memory m${theirs.id} not found` });
    expect(runTeamTool('memory_forget', { id: `m${theirs.id}` }, ctx).isError).toBe(true);
    expect(runTeamTool('memory_search', { query: 'billing' }, ctx).output).toBe(`- [m${shared.id} · fact · project · ${shared.confirmedAt.slice(0, 10)}] Billing service runs on port 4317`);
    expect(runTeamTool('memory_update', { id: shared.id, text: 'Billing service runs on port 4317' }, ctx).output).toMatch(/^confirmed m2/);
    expect(runTeamTool('memory_update', { id: shared.id, text: 'Billing service runs on port 4318' }, ctx).output).toMatch(/^updated m2/);
    expect(runTeamTool('memory_forget', { id: 'm2' }, ctx).output).toMatch(/^forgot m2/);
    expect(runTeamTool('memory_search', { query: 'billing' }, ctx).output).toBe('no memory matches "billing"');
    expect(runTeamTool('memory_update', { id: 'nope', text: 'x' }, ctx)).toMatchObject({ isError: true, output: 'nope is not a memory id (m12)' });
  });
});

describe('memory v2: in the system prompt', () => {
  it('always shows rules/preferences, recalls the top facts matching the chat; stale ones only through memory_search', async () => {
    const fake = new FakeProvider([text('a'), text('b'), text('c')]);
    const e = await start(fake);
    const m = e.memories;
    m.add({ kind: 'rule', scope: 'shared', projectId: 'atlas', text: 'Reinstall the Mac app after every change' }, 'user');
    m.add({ kind: 'preference', scope: 'global', text: 'Master loves the Linear look' }, 'user');
    m.add({ kind: 'fact', scope: 'shared', projectId: 'atlas', text: 'The orb overlay is drawn in apps/desktop/src/orb' }, 'chat');
    m.add({ kind: 'fact', scope: 'shared', projectId: 'atlas', text: 'Billing runs on port 4317' }, 'chat');
    for (let i = 0; i < 9; i++) m.add({ kind: 'fact', scope: 'shared', projectId: 'atlas', text: `Orb animation note ${i}` }, 'chat');
    // A private memory of a named agent, after the cut (#562): stale, in the project.
    const stale = m.add({ kind: 'fact', scope: 'shared', projectId: 'atlas', text: 'Orb stutter: frame budget is 16ms, measured 40' }, 'chat');
    m.update(stale.id, { status: 'stale' }, 'user');
    const chat = await testChat(e, { project: 'atlas', title: 'Orb animation stutters' });
    e.kanban.appendMessage(chat.id, 'user', 'user', text('The orb overlay drops frames'));
    e.runner.wake(chat.id);
    await e.runner.settled(chat.id);
    const system = fake.calls[0]!.system;
    const tail = system.slice(fake.calls[0]!.cache!.systemStable);
    expect(tail).toMatch(/^# Memory\nAlways on \(rules, preferences, pinned: \d+\/3000 chars\)/);
    expect(tail).toContain("Global (the user's own rules and preferences, every project):\n- [m2 · preference] Master loves the Linear look\nProject Atlas (shared by its chats):\n- [m1 · rule] Reinstall the Mac app after every change");
    const recalled = tail.split('Recalled for this conversation')[1]!.split('\n\n')[0]!.split('\n').slice(1);
    expect(recalled).toHaveLength(8);
    expect(recalled.join('\n')).toContain('The orb overlay is drawn in apps/desktop/src/orb');
    expect(recalled.join('\n')).not.toContain('Billing');
    expect(recalled.join('\n')).not.toContain('Reinstall'); // already always on
    expect(tail).not.toContain('Orb stutter'); // stale: out of every prompt
    expect(m.recall(V(), 'orb stutter frame').map((x) => x.id)).not.toContain(stale.id);
    expect(m.search(V(), 'stutter').map((x) => [x.id, x.status])).toEqual([[stale.id, 'stale']]); // memory_search still finds it
  });

  it('a free chat sees only the global memory', async () => {
    const fake = new FakeProvider([text('a')]);
    const e = await start(fake);
    e.memories.add({ kind: 'fact', scope: 'shared', projectId: 'atlas', text: 'Teleport login: tsh login --proxy=teleport.example' }, 'user');
    e.memories.add({ kind: 'fact', scope: 'global', text: 'Teleport is the bastion for every login' }, 'user');
    const chat = await testChat(e, { project: null });
    e.kanban.appendMessage(chat.id, 'user', 'user', text('how do I log in to Teleport again?'));
    e.runner.wake(chat.id);
    await e.runner.settled(chat.id);
    const system = fake.calls[0]!.system;
    expect(system).toMatch(/Recalled for this conversation[^\n]*\n- \[m2 · fact · \d{4}-\d\d-\d\d · global\] Teleport is the bastion/);
    expect(system).not.toContain('tsh login');
    expect(system).not.toContain('Project Atlas');
  });
});

describe('memory v2: API', () => {
  it('lists with filters, adds, edits, pins, archives, restores and undoes', async () => {
    const e = await start();
    const u = e.url + '/api';
    const json = { 'content-type': 'application/json' };
    const call = async <T>(method: string, path: string, body?: unknown) => {
      const r = await fetch(u + path, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as T };
    };
    const made = await call<Memory>('POST', '/memories', { kind: 'fact', scope: 'shared', text: 'Repo is ~/atlas' });
    expect(made).toMatchObject({ status: 201, body: { kind: 'fact', scope: 'shared', updatedBy: 'user' } });
    expect((await call('POST', '/memories', { kind: 'nope', scope: 'shared', text: 'x' })).status).toBe(400);
    expect((await call('POST', '/memories', { kind: 'fact', scope: 'agent:ghost', text: 'x' })).status).toBe(400); // no private scope since v2
    expect((await call('POST', '/memories', { kind: 'fact', scope: 'shared', projectId: 'ghost', text: 'x' })).status).toBe(404);
    const id = made.body.id;
    expect((await call<Memory>('PATCH', `/memories/${id}`, { pinned: true })).body.pinned).toBe(true);
    expect((await call<Memory>('PATCH', `/memories/m${id}`, { status: 'archived' })).body.status).toBe('archived');
    expect((await call<Memory[]>('GET', '/memories?status=archived')).body.map((x) => x.id)).toEqual([id]);
    expect((await call<Memory[]>('GET', '/memories?q=repo&scope=shared')).body.map((x) => x.id)).toEqual([id]);
    expect((await call<Memory[]>('GET', '/memories?kind=rule')).body).toEqual([]);
    expect((await call<Memory>('PATCH', `/memories/${id}`, { status: 'active' })).body.status).toBe('active');
    const changes = (await call<MemoryChange[]>('GET', '/memories/changes')).body;
    expect(changes.map((c) => c.action)).toEqual(['restore', 'forget', 'pin', 'add']);
    expect((await call<Memory>('POST', `/memories/changes/${changes[0]!.id}/undo`)).body.status).toBe('archived');
    expect((await call('POST', `/memories/changes/${changes[3]!.id}/undo`)).status).toBe(409);
    expect((await call('GET', '/memories/999')).status).toBe(404);
    expect((await call<{ used: number; limit: number }>('GET', '/memory-budget?project=atlas')).body).toEqual({ used: 0, limit: 3000, global: 0, globalLimit: MEMORY_BUDGET_GLOBAL, projectId: 'atlas' });
  });
});
