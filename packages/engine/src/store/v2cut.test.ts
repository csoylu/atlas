import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb, type Db } from './db.ts';

/**
 * #562: the cut of Atlas v2 on a database as Master's was before it: tasks, named agents, their memories, chats, a
 * sub-agent tree, workflows (agent steps, Review, Triage, a kept-history step) and secret grants.
 */
const T = '2026-12-08T10:00:00.000Z';

function fixture(db: Db): void {
  const q = (sql: string, ...a: unknown[]) => db.prepare(sql).run(...a);
  q("INSERT INTO agents (id, role_prompt, model_id, effort) VALUES ('munih', 'builds', 'local', 'high'), ('zurich', 'reviews', 'sonnet', NULL), ('paris', 'designs', 'sonnet', NULL)");
  q("INSERT INTO projects (id, name, repo, colour, created_at, instructions, default_model) VALUES ('datinel', 'Datinel', 'x/datinel', 100, ?, 'old brief', 'local')", T);
  q("INSERT INTO projects (id, name, colour, created_at) VALUES ('home', 'Immobilier', 30, ?)", T);
  q("INSERT INTO project_members (project_id, agent_id, joined_at) VALUES ('atlas', 'munih', ?), ('atlas', 'zurich', ?), ('datinel', 'munih', ?), ('home', 'paris', ?)", T, T, T, T);
  q("UPDATE projects SET lead = 'munih' WHERE id = 'datinel'");
  q("INSERT INTO settings (key, value) VALUES ('user', '{\"name\":\"Master\"}')");

  const card = (id: string, board: string, status: string, assignee: string | null, project: string, extra = '') => {
    q("INSERT INTO conversations (id, agent_id, kind) VALUES (?, ?, ?)", 'k_' + id, assignee, board === 'main' ? 'card' : 'chat');
    q(
      `INSERT INTO cards (id, board, title, status, assignee, conversation_id, created_by, created_at, updated_at, project_id${extra ? ', number' : ''}) VALUES (?, ?, ?, ?, ?, ?, 'user', ?, ?, ?${extra ? ', ' + extra : ''})`,
      id, board, 'title ' + id, status, assignee, 'k_' + id, T, T, project,
    );
    q("INSERT INTO messages (id, conversation_id, seq, role, author, content, at) VALUES (?, ?, 1, 'user', 'user', '[]', ?)", 'm_' + id, 'k_' + id, T);
  };
  // Tasks (board main), one with a run and a tool call, one with a document.
  card('task1', 'main', 'running', 'munih', 'atlas', '12');
  card('task2', 'main', 'done', 'zurich', 'datinel', '13');
  q("INSERT INTO runs (id, card_id, agent_id, status, started_at, kind) VALUES ('r_task', 'task1', 'munih', 'running', ?, 'work')", T);
  q("INSERT INTO tool_calls (run_id, tool_use_id, name, input, status, started_at) VALUES ('r_task', 'tu', 'shell', '{}', 'done', ?)", T);
  q("INSERT INTO documents (id, agent_id, path, kind, title, card_id, version, updated_by, updated_at, project_id) VALUES ('doc_1', 'munih', 'docs/a.md', 'markdown', 'A', 'task1', 1, 'munih', ?, 'atlas')", T);
  q("INSERT INTO notifications (at, kind, title, body, card_id) VALUES (?, 'card.blocked', 't', 'b', 'task1'), (?, 'review.off', 't', 'b', NULL), (?, 'workflow.notify', 'kept', 'b', NULL)", T, T, T);
  // Chats with named agents (one with a run a stop left), a chat of the built-in one, and a sub-agent tree.
  card('chatM', 'direct', 'done', 'munih', 'atlas');
  card('chatZ', 'direct', 'done', 'zurich', 'datinel');
  card('chatV2', 'direct', 'done', 'chat', 'atlas');
  q("UPDATE cards SET model_id = 'sonnet' WHERE id = 'chatV2'");
  q("INSERT INTO chat_spaces (chat_id, state, created_at) VALUES ('chatV2', 'ready', ?)", T);
  card('child', 'direct', 'done', 'chat', 'atlas');
  q("INSERT INTO chat_children (chat_id, parent_id, depth, created_at) VALUES ('child', 'chatV2', 1, ?)", T);
  q("INSERT INTO runs (id, card_id, agent_id, status, started_at) VALUES ('r_chat', 'chatM', 'munih', 'interrupted', ?)", T);
  // Memories: global, project, and an agent's private one with its history.
  q("INSERT INTO memories (kind, scope, text, created_at, confirmed_at, updated_at, updated_by, project_id) VALUES ('rule', 'global', 'g', ?, ?, ?, 'user', NULL)", T, T, T);
  q("INSERT INTO memories (kind, scope, text, created_at, confirmed_at, updated_at, updated_by, project_id, card_id) VALUES ('fact', 'shared', 's', ?, ?, ?, 'user', 'atlas', 'task1')", T, T, T);
  const priv = q("INSERT INTO memories (kind, scope, text, created_at, confirmed_at, updated_at, updated_by, project_id) VALUES ('fact', 'agent:munih', 'p', ?, ?, ?, 'munih', 'atlas')", T, T, T).lastInsertRowid;
  q("INSERT INTO memory_changes (memory_id, at, by, action) VALUES (?, ?, 'munih', 'add')", priv, T);
  // Workflows.
  const wf = (id: string, name: string, origin: string | null, project: string | null, enabled = 1) =>
    q('INSERT INTO workflows (id, name, enabled, origin, created_by, created_at, updated_at, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, name, enabled, origin, 'user', T, T, project);
  const node = (w: string, id: string, kind: string, config: object, own: string | null = null) =>
    q('INSERT INTO workflow_nodes (workflow_id, id, kind, config, own_card_id) VALUES (?, ?, ?, ?, ?)', w, id, kind, JSON.stringify(config), own);
  wf('wf_review', 'Review', 'review', 'atlas');
  node('wf_review', 'trigger', 'trigger', { kind: 'task', event: 'review_requested', status: [], assignee: [], from: [], maxRunsPerHour: 5 });
  node('wf_review', 'review', 'agent', { title: 'Review', agentId: 'zurich', prompt: 'Review {{pr.url}} built by @{{task.assignee}}, task {{task.title}}', inThread: true, verdict: true });
  wf('wf_triage', 'Triage', 'triage', 'atlas');
  node('wf_triage', 'trigger', 'trigger', { kind: 'task', event: 'created', status: [], assignee: [], from: [], maxRunsPerHour: 5 });
  // A schedule (one agent step on a kept-history task) and a hand-made workflow with every removed part.
  card('own', 'main', 'blocked', 'paris', 'home', '14');
  wf('wf_post', 'Launch post', 'schedules', 'home');
  node('wf_post', 'trigger', 'trigger', { kind: 'time', repeat: 'once', cron: null, at: '2026-12-15T09:00:00+01:00', timezone: 'Europe/Paris' });
  node('wf_post', 'step', 'agent', { title: 'Post', agentId: 'paris', prompt: 'Post it', newTaskEachRun: false }, 'own');
  q("INSERT INTO workflow_runs (id, workflow_id, number, state, trigger, started_at, subject_card) VALUES ('run_post', 'wf_post', 1, 'done', 'time', ?, NULL)", T);
  q("INSERT INTO workflow_run_steps (run_id, node_id, kind, round, state, card_id, started_at) VALUES ('run_post', 'step', 'agent', 1, 'done', 'own', ?)", T);
  wf('wf_hand', 'Hand made', null, 'atlas');
  node('wf_hand', 'trigger', 'trigger', { kind: 'task', event: 'blocked', status: [], assignee: [], from: [], maxRunsPerHour: 5 });
  node('wf_hand', 'set', 'action', { do: 'setStatus', title: 'Back', status: 'ready', note: 'Again: {{previous.task}} / {{task.title}}' });
  node('wf_hand', 'wait', 'wait', { title: 'Unblocked', for: 'unblocked', status: null, limitMin: 60 });
  node('wf_hand', 'test', 'condition', { test: 'fields', title: 'T', match: 'all', tests: [{ field: 'task.id', op: 'isNotEmpty', value: '' }] });
  q("INSERT INTO workflow_runs (id, workflow_id, number, state, trigger, started_at, subject_card) VALUES ('run_hand', 'wf_hand', 1, 'waiting', 'task', ?, 'task1')", T);
  q("INSERT INTO workflow_run_steps (run_id, node_id, kind, round, state, card_id, started_at) VALUES ('run_hand', 'wait', 'wait', 1, 'waiting', NULL, ?)", T);
  wf('wf_bad', 'Uses a status', null, 'atlas');
  node('wf_bad', 'trigger', 'trigger', { kind: 'manual' });
  node('wf_bad', 'tell', 'action', { do: 'notify', title: 'Tell', text: 'Status: {{task.status}}' });
  // Secrets: to all, to some agents, owned by a project, granted to a project already.
  const secret = (name: string, grant: string, agents: string[], project: string | null) =>
    q("INSERT INTO secrets (name, description, kind, grant_to, agents, project, created_by, created_at, updated_at, updated_by, created_card) VALUES (?, 'd', 'agent', ?, ?, ?, 'user', ?, ?, 'user', 'task1')", name, grant, JSON.stringify(agents), project, T, T);
  secret('ALL', 'all', [], null);
  secret('SOME', 'agents', ['munih'], null);
  secret('OWNED', 'all', [], 'datinel');
  secret('PROJ', 'none', [], null);
  q("INSERT INTO secret_projects (secret, project_id, granted_at) VALUES ('PROJ', 'home', ?)", T);
  q("INSERT INTO secrets (name, description, kind, created_by, created_at, updated_at, updated_by) VALUES ('ANTHROPIC_API_KEY', 'key', 'model_key', 'user', ?, ?, 'user')", T, T);
}

const all = (db: Db, sql: string, ...a: unknown[]) => db.prepare(sql).all(...a);
const one = (db: Db, sql: string, ...a: unknown[]) => db.prepare(sql).get(...a);
const config = (db: Db, w: string, n: string) => JSON.parse((one(db, 'SELECT config FROM workflow_nodes WHERE workflow_id = ? AND id = ?', w, n) as { config: string }).config);

describe('0088 the v2 cut (#562)', () => {
  function before(): { dir: string; file: string } {
    const dir = mkdtempSync(join(tmpdir(), 'v2cut-'));
    const file = join(dir, 'atlas.db');
    const db = new Database(file);
    db.pragma('foreign_keys = ON');
    migrate(db, { before: '0088' });
    fixture(db);
    db.close();
    return { dir, file };
  }

  it('backs the database up, then removes tasks and named agents and keeps the rest', () => {
    const { dir, file } = before();
    try {
      // munih's workspace is on disk (its artifacts stay), the others never ran.
      mkdirSync(join(dir, 'workspaces', 'munih'), { recursive: true });
      const db = openDb(file);
      expect(all(db, 'SELECT project_id, agent_id, path FROM kept_workspaces ORDER BY project_id')).toEqual([
        { project_id: 'atlas', agent_id: 'munih', path: join(dir, 'workspaces', 'munih') },
        { project_id: 'datinel', agent_id: 'munih', path: join(dir, 'workspaces', 'munih') },
      ]);
      // The backup: a full copy of the database as it was, under data/backups/.
      const backups = readdirSync(join(dir, 'backups'));
      expect(backups).toHaveLength(1);
      expect(backups[0]).toMatch(/^atlas-.*-before-0088_v2_cut\.db$/);
      const old = new Database(join(dir, 'backups', backups[0]!), { readonly: true });
      expect(old.prepare("SELECT COUNT(*) AS n FROM cards WHERE board = 'main'").get()).toEqual({ n: 3 });
      expect(old.prepare('SELECT COUNT(*) AS n FROM agents').get()).toEqual({ n: 4 });
      old.close();

      // Gone: tasks with their threads and runs, named agents, Triage.
      expect(all(db, "SELECT id FROM cards WHERE board = 'main'")).toEqual([]);
      expect(all(db, "SELECT id FROM conversations WHERE id IN ('k_task1', 'k_task2')")).toEqual([]);
      expect(all(db, "SELECT id FROM messages WHERE id IN ('m_task1', 'm_task2')")).toEqual([]);
      expect(all(db, "SELECT id FROM runs WHERE id = 'r_task'")).toEqual([]);
      expect(all(db, 'SELECT id FROM tool_calls')).toEqual([]);
      for (const t of ['agents', 'project_members', 'agent_messages', 'card_counter'])
        expect(one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", t)).toBeUndefined();
      expect((all(db, 'PRAGMA table_info(projects)') as { name: string }[]).map((c) => c.name)).not.toContain('lead');
      // Private memories are never deleted: a stale memory of their project, with where it came from.
      expect(all(db, 'SELECT text, kind, scope, project_id, status FROM memories ORDER BY id')).toEqual([
        { text: 'g', kind: 'rule', scope: 'global', project_id: null, status: 'active' },
        { text: 's', kind: 'fact', scope: 'shared', project_id: 'atlas', status: 'active' },
        { text: 'p', kind: 'fact', scope: 'shared', project_id: 'atlas', status: 'stale' },
      ]);
      expect(all(db, "SELECT action, before_scope, before_status, before_text FROM memory_changes WHERE memory_id = (SELECT id FROM memories WHERE text = 'p') ORDER BY id")).toEqual([
        { action: 'add', before_scope: null, before_status: null, before_text: null },
        { action: 'stale', before_scope: 'agent:munih', before_status: 'active', before_text: 'p' },
      ]);
      expect(one(db, "SELECT 1 FROM workflows WHERE id = 'wf_triage'")).toBeUndefined();
      expect(all(db, 'SELECT kind FROM notifications')).toEqual([{ kind: 'workflow.notify' }]);

      // Kept: projects (instructions and default model blank), Library, models, About you, key metadata.
      expect(all(db, "SELECT id, name, repo, instructions, default_model FROM projects WHERE id != 'free' ORDER BY id")).toEqual([
        { id: 'atlas', name: 'Atlas', repo: 'csoylu/atlas', instructions: '', default_model: null },
        { id: 'datinel', name: 'Datinel', repo: 'x/datinel', instructions: '', default_model: null },
        { id: 'home', name: 'Immobilier', repo: null, instructions: '', default_model: null },
      ]);
      expect(one(db, "SELECT id, card_id FROM documents")).toEqual({ id: 'doc_1', card_id: null });
      expect(all(db, 'SELECT id FROM models ORDER BY id')).toEqual([{ id: 'local' }, { id: 'sonnet' }]);
      expect(one(db, "SELECT value FROM settings WHERE key = 'user'")).toEqual({ value: '{"name":"Master"}' });
      expect(one(db, "SELECT 1 FROM secrets WHERE name = 'ANTHROPIC_API_KEY'")).toBeDefined();

      // Chats of named agents: plain chats of their project, on their old agent's model; a root one gets its folder.
      expect(all(db, "SELECT id, assignee, model_id, effort, project_id FROM cards WHERE id IN ('chatM', 'chatZ', 'chatV2', 'child') ORDER BY id")).toEqual([
        { id: 'chatM', assignee: 'chat', model_id: 'local', effort: 'high', project_id: 'atlas' },
        { id: 'chatV2', assignee: 'chat', model_id: 'sonnet', effort: null, project_id: 'atlas' },
        { id: 'chatZ', assignee: 'chat', model_id: 'sonnet', effort: null, project_id: 'datinel' },
        { id: 'child', assignee: 'chat', model_id: null, effort: null, project_id: 'atlas' },
      ]);
      expect(all(db, "SELECT id FROM messages WHERE id IN ('m_chatM', 'm_chatZ', 'm_child') ORDER BY id")).toHaveLength(3);
      expect(all(db, "SELECT chat_id, state FROM chat_spaces ORDER BY chat_id")).toEqual([
        { chat_id: 'chatM', state: 'pending' },
        { chat_id: 'chatV2', state: 'ready' },
        { chat_id: 'chatZ', state: 'pending' },
        { chat_id: 'own', state: 'pending' },
      ]);
      expect(one(db, "SELECT parent_id FROM chat_children WHERE chat_id = 'child'")).toEqual({ parent_id: 'chatV2' });
      expect(one(db, "SELECT agent_id, status FROM runs WHERE id = 'r_chat'")).toEqual({ agent_id: 'chat', status: 'interrupted' });
      expect(all(db, "SELECT DISTINCT agent_id FROM conversations")).toEqual([{ agent_id: 'chat' }]);

      // Review: the v2 graph, off until Master picks its model and merge; the prompt Master wrote stays, renamed.
      expect(one(db, "SELECT enabled, last_error FROM workflows WHERE id = 'wf_review'")).toEqual({ enabled: 0, last_error: 'Atlas v2: « Review the PR » uses {{task.assignee}}, gone with tasks: edit it.' });
      expect(config(db, 'wf_review', 'review')).toMatchObject({ modelId: null, prompt: 'Review {{pr.url}} built by @{{task.assignee}}, task {{chat.title}}' });
      expect(config(db, 'wf_review', 'merge')).toMatchObject({ do: 'mergePr', when: null });
      expect(config(db, 'wf_review', 'back')).toMatchObject({ do: 'tellChat' });

      // A kept-history step: its task is now that step's chat, its history with it; the schedule stays on.
      expect(config(db, 'wf_post', 'step')).toMatchObject({ modelId: 'sonnet', agentId: null, newTaskEachRun: false });
      expect(one(db, "SELECT own_card_id FROM workflow_nodes WHERE workflow_id = 'wf_post' AND id = 'step'")).toEqual({ own_card_id: 'own' });
      expect(one(db, "SELECT board, assignee, model_id, number FROM cards WHERE id = 'own'")).toEqual({ board: 'direct', assignee: 'chat', model_id: 'sonnet', number: null });
      expect(one(db, "SELECT workflow_id, node_id FROM workflow_chats WHERE chat_id = 'own'")).toEqual({ workflow_id: 'wf_post', node_id: 'step' });
      expect(one(db, "SELECT 1 FROM messages WHERE id = 'm_own'")).toBeDefined();
      expect(one(db, "SELECT enabled, last_error FROM workflows WHERE id = 'wf_post'")).toEqual({ enabled: 1, last_error: null });
      expect(one(db, "SELECT card_id FROM workflow_run_steps WHERE run_id = 'run_post'")).toEqual({ card_id: 'own' });

      // A hand-made workflow: converted where it can be, off with the reason where it can't. Its history stays.
      const hand = one(db, "SELECT enabled, last_error FROM workflows WHERE id = 'wf_hand'") as { enabled: number; last_error: string };
      expect(hand.enabled).toBe(0);
      expect(hand.last_error).toMatch(/^Atlas v2: its trigger .* runs only by hand now/);
      expect(config(db, 'wf_hand', 'trigger')).toEqual({ kind: 'manual' });
      expect(config(db, 'wf_hand', 'set')).toEqual({ do: 'tellChat', title: 'Back', note: 'Again: {{previous.chat}} / {{chat.title}}' });
      expect(config(db, 'wf_hand', 'wait')).toMatchObject({ for: 'reply' });
      expect(config(db, 'wf_hand', 'test').tests[0].field).toBe('chat.id');
      expect(one(db, "SELECT state, subject_card FROM workflow_runs WHERE id = 'run_hand'")).toEqual({ state: 'stopped', subject_card: null });
      expect(one(db, "SELECT state FROM workflow_run_steps WHERE run_id = 'run_hand'")).toEqual({ state: 'stopped' });
      expect(one(db, "SELECT enabled, last_error FROM workflows WHERE id = 'wf_bad'")).toEqual({ enabled: 0, last_error: 'Atlas v2: « Tell » uses {{task.status}}, gone with tasks: edit it.' });

      // Secret grants: to all → every project; to agents → their projects; owned → its project only.
      expect(all(db, 'SELECT secret, project_id FROM secret_projects ORDER BY secret, project_id')).toEqual([
        { secret: 'ALL', project_id: 'atlas' },
        { secret: 'ALL', project_id: 'datinel' },
        { secret: 'ALL', project_id: 'home' },
        { secret: 'OWNED', project_id: 'datinel' },
        { secret: 'PROJ', project_id: 'home' },
        { secret: 'SOME', project_id: 'atlas' },
        { secret: 'SOME', project_id: 'datinel' },
      ]);
      expect(all(db, "SELECT DISTINCT grant_to, agents, created_card FROM secrets WHERE kind = 'agent'")).toEqual([{ grant_to: 'none', agents: '[]', created_card: null }]);

      expect(db.pragma('foreign_key_check')).toEqual([]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs nothing when the backup cannot be made: the engine stops with the reason', () => {
    const { dir, file } = before();
    try {
      // A file where the backups folder goes: the copy fails.
      new Database(join(dir, 'backups')).close();
      expect(() => openDb(file)).toThrow(/could not back up the database to .* before migration 0088_v2_cut\.sql, so it did not run/);
      const db = new Database(file, { readonly: true });
      expect(db.prepare("SELECT COUNT(*) AS n FROM cards WHERE board = 'main'").get()).toEqual({ n: 3 });
      expect(db.prepare("SELECT 1 FROM schema_migrations WHERE name = '0088_v2_cut.sql'").get()).toBeUndefined();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a new install has nothing to back up', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v2cut-'));
    try {
      openDb(join(dir, 'atlas.db')).close();
      expect(existsSync(join(dir, 'backups'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
