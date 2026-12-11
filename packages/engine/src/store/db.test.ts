import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { migrate, openDb } from './db.ts';

/** The old migrations are tested on the schema they ran on: before the Atlas v2 cut (#562) dropped tasks and agents. */
const PRE_CUT = { before: '0088_v2_cut.sql' };

describe('store', () => {
  it('applies migrations once and survives reopening', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'atlas-')), 'h.db');
    const db = openDb(file);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    db.prepare("INSERT INTO conversations (id, kind) VALUES ('x', 'chat')").run();
    db.close();
    const again = openDb(file);
    expect(migrate(again)).toEqual([]);
    expect(again.prepare('SELECT id FROM conversations').all()).toEqual([{ id: 'x' }]);
    again.close();
  });

  it('0020 turns the single Claude and ChatGPT sign-ins into the first subscription of each, with no new sign-in', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0020').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.pragma('foreign_keys = ON');
    db.prepare("INSERT INTO claude_account (id, client_id, email, expires_at, signed_in_at, welcomed) VALUES (1, 'cid', 'user@example.com', '2026-11-11T23:50:04Z', '2026-11-11T10:00:00Z', 1)").run();
    db.prepare("INSERT INTO chatgpt_account (id, host_id, client_id, subject, email, scopes, welcomed) VALUES (1, 'urn:uuid:h', 'oaiapp_1', 'sub1', 'can@example.com', 'chatgpt.tokens.use.direct', 1)").run();
    db.prepare("INSERT INTO model_usage (at, model_id, provider, kind) VALUES ('2026-11-11', 'opus', 'claude_plan', 'turn')").run();
    expect(migrate(db, PRE_CUT)).toContain('0020_plan_accounts.sql');
    expect(db.prepare('SELECT id, provider, label, position, secret, client_id, email, subject FROM plan_accounts ORDER BY provider').all()).toEqual([
      { id: 'pa_chatgpt1', provider: 'chatgpt', label: 'Main', position: 0, secret: 'CHATGPT_TOKENS', client_id: 'oaiapp_1', email: 'can@example.com', subject: 'sub1' },
      { id: 'pa_claude1', provider: 'claude_plan', label: 'Main', position: 0, secret: 'CLAUDE_TOKENS', client_id: 'cid', email: 'user@example.com', subject: null },
    ]);
    expect(db.prepare("SELECT key, value FROM settings WHERE key IN ('claude_welcomed', 'chatgpt_welcomed', 'chatgpt_host_id') ORDER BY key").all()).toEqual([
      { key: 'chatgpt_host_id', value: 'urn:uuid:h' },
      { key: 'chatgpt_welcomed', value: '1' },
      { key: 'claude_welcomed', value: '1' },
    ]);
    expect(db.prepare('SELECT account_id FROM model_usage').get()).toEqual({ account_id: null });
  });

  it("0021 renames the human's id from 'can' to 'user' everywhere it is stored", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF'); // cards without agents, like the 0020/0025 tests
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0021').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.prepare("INSERT INTO conversations (id, kind) VALUES ('k', 'chat')").run();
    db.prepare("INSERT INTO conversations (id, kind) VALUES ('cv', 'chat')").run();
    db.prepare("INSERT INTO cards (id, title, status, conversation_id, created_by, created_at, updated_at) VALUES ('c', 't', 'triage', 'k', 'can', 'x', 'x')").run();
    db.prepare("INSERT INTO messages (id, conversation_id, seq, role, author, content, at) VALUES ('m1', 'k', 1, 'user', 'can', '[]', 'x'), ('m2', 'k', 2, 'assistant', 'atlas', '[]', 'x')").run();
    db.prepare(`INSERT INTO card_events (card_id, at, kind, payload) VALUES ('c', 'x', 'created', '{"by":"can"}')`).run();
    expect(migrate(db, PRE_CUT)[0]).toBe('0021_user.sql');
    expect(db.prepare('SELECT author FROM messages ORDER BY seq').all()).toEqual([{ author: 'user' }, { author: 'atlas' }]);
    expect(db.prepare('SELECT created_by FROM cards').get()).toEqual({ created_by: 'user' });
    expect(db.prepare('SELECT payload FROM card_events').get()).toEqual({ payload: '{"by":"user"}' });
    db.close();
  });

  it('0025 numbers board cards #1..#N in creation order (archived included, direct chats not); new ones continue', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0025').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    const add = db.prepare("INSERT INTO conversations (id, kind) VALUES (?, 'card')");
    const card = db.prepare(
      'INSERT INTO cards (id, board, title, status, conversation_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const [id, board, status, at] of [
      ['c_late', 'main', 'ready', '2026-11-03'],
      ['c_chat', 'direct', 'done', '2026-11-01'],
      ['c_first', 'main', 'archived', '2026-11-01'],
      ['c_tie_a', 'main', 'done', '2026-11-02'],
      ['c_tie_b', 'main', 'closed', '2026-11-02'],
    ] as const) {
      add.run('conv_' + id);
      card.run(id, board, id, status, 'conv_' + id, 'user', at, at);
    }
    expect(migrate(db, PRE_CUT)[0]).toBe('0025_card_numbers.sql');
    expect(db.prepare('SELECT id, number FROM cards ORDER BY id').all()).toEqual([
      { id: 'c_chat', number: null },
      { id: 'c_first', number: 1 },
      { id: 'c_late', number: 4 },
      { id: 'c_tie_a', number: 2 },
      { id: 'c_tie_b', number: 3 },
    ]);
    expect(db.prepare('SELECT last FROM card_counter').get()).toEqual({ last: 4 });
    expect(db.prepare("SELECT 1 AS ok FROM schema_migrations WHERE name = '0025_card_numbers.sql'").get()).toEqual({ ok: 1 });
  });

  it('0037 drops drawing nodes (Excalidraw removed): drawing-only canvases go with their whiteboard docs, others keep the rest', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0037').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.pragma('foreign_keys = ON');
    const node = (id: string, kind: string) => ({ id, kind, x: 0, y: 0, w: 100, h: 100, title: '' });
    const canvas = db.prepare("INSERT INTO canvases (id, name, nodes, version, updated_by, updated_at) VALUES (?, ?, ?, 3, 'user', 'x')");
    const version = db.prepare("INSERT INTO canvas_versions VALUES (?, 3, ?, 'user', 'x')");
    for (const [id, nodes] of [
      ['cv_draw', [node('d', 'drawing')]],
      ['cv_mixed', [node('d', 'drawing'), { ...node('h', 'html'), html: '<p>' }]],
      ['cv_empty', []],
    ] as const) {
      canvas.run(id, id, JSON.stringify(nodes));
      version.run(id, JSON.stringify(nodes));
      db.prepare("INSERT INTO documents (id, agent_id, canvas_id, kind, title, version, updated_by, updated_at) VALUES (?, 'atlas', ?, 'whiteboard', ?, 1, 'user', 'x')").run('doc_' + id, id, id);
    }
    db.exec(readFileSync(join(dir, '0037_drop_drawings.sql'), 'utf8'));
    expect(db.prepare('SELECT id FROM canvases ORDER BY id').all()).toEqual([{ id: 'cv_empty' }, { id: 'cv_mixed' }]);
    expect(db.prepare('SELECT canvas_id FROM documents ORDER BY canvas_id').all()).toEqual([{ canvas_id: 'cv_empty' }, { canvas_id: 'cv_mixed' }]);
    const kinds = (json: string) => (JSON.parse(json) as { kind: string }[]).map((n) => n.kind);
    expect(kinds((db.prepare("SELECT nodes FROM canvases WHERE id = 'cv_mixed'").get() as { nodes: string }).nodes)).toEqual(['html']);
    expect(db.prepare('SELECT canvas_id, nodes FROM canvas_versions ORDER BY canvas_id').all().map((r) => [(r as { canvas_id: string }).canvas_id, kinds((r as { nodes: string }).nodes)])).toEqual([
      ['cv_empty', []],
      ['cv_mixed', ['html']],
    ]);
    db.close();
  });

  it('0041 artifacts: whiteboard docs go, file docs stay (url kind and folders allowed), canvases stay archived', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0041').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.pragma('foreign_keys = ON');
    db.prepare("INSERT INTO canvases (id, name, nodes, version, updated_by, updated_at) VALUES ('cv_1', 'Board', '[]', 1, 'user', 'x')").run();
    db.pragma('foreign_keys = OFF');
    db.prepare("INSERT INTO conversations (id, kind) VALUES ('cv', 'chat')").run();
    db.prepare("INSERT INTO cards (id, title, status, conversation_id, created_at, updated_at, created_by) VALUES ('c_1', 'chat', 'todo', 'cv', 'x', 'x', 'user')").run();
    const doc = db.prepare('INSERT INTO documents (id, agent_id, path, canvas_id, kind, title, version, updated_by, updated_at, pinned_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)');
    doc.run('doc_w', 'atlas', null, 'cv_1', 'whiteboard', 'Board', 'user', 'x', null);
    doc.run('doc_f', 'atlas', 'docs/a.md', null, 'markdown', 'A', 'atlas', 'x', 'p');
    for (const id of ['doc_w', 'doc_f']) {
      db.prepare("INSERT INTO document_versions VALUES (?, 1, 'c', 'atlas', 'x')").run(id);
      db.prepare("INSERT INTO panel_tabs VALUES ('c_1', ?, 'atlas', 'x', 'x', NULL, 1)").run(id);
    }
    db.pragma('foreign_keys = ON');
    expect(migrate(db, PRE_CUT)).toContain('0041_artifacts.sql');
    expect(db.prepare('SELECT id, kind, pinned_at, folder_id FROM documents').all()).toEqual([{ id: 'doc_f', kind: 'markdown', pinned_at: 'p', folder_id: null }]);
    expect(db.prepare('SELECT doc_id FROM document_versions').all()).toEqual([{ doc_id: 'doc_f' }]);
    expect(db.prepare('SELECT doc_id FROM panel_tabs').all()).toEqual([{ doc_id: 'doc_f' }]);
    expect(db.prepare('SELECT id FROM canvases').all()).toEqual([{ id: 'cv_1' }]);
    db.prepare("INSERT INTO folders (id, name, created_at) VALUES ('fld_1', 'Feeds', 'x')").run();
    db.prepare("INSERT INTO documents (id, agent_id, path, kind, title, version, updated_by, updated_at, folder_id) VALUES ('doc_u', 'atlas', 'links/a.url', 'url', 'A', 1, 'atlas', 'x', 'fld_1')").run();
    db.prepare("DELETE FROM folders WHERE id = 'fld_1'").run();
    expect(db.prepare("SELECT folder_id FROM documents WHERE id = 'doc_u'").get()).toEqual({ folder_id: null });
    // Cascades still point at the rebuilt table.
    db.prepare("DELETE FROM documents WHERE id = 'doc_f'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM document_versions').get()).toEqual({ n: 0 });
    db.close();
  });

  it('0048 projects: everything becomes Atlas, every agent a member in its own workdir, the triage agent its lead', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0048').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.pragma('foreign_keys = ON');
    db.prepare("INSERT INTO agents (id, role_prompt, model_id, workdir) VALUES ('munih', 'r', 'sonnet', '/w/munih')").run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('triage_agent', 'munih')").run();
    db.prepare("INSERT INTO conversations (id, kind) VALUES ('k', 'card')").run();
    db.prepare("INSERT INTO cards (id, title, status, conversation_id, created_by, created_at, updated_at) VALUES ('c_1', 't', 'ready', 'k', 'user', 'x', 'x')").run();
    db.prepare("INSERT INTO folders (id, name, created_at) VALUES ('fld_1', 'Feeds', 'x')").run();
    db.prepare("UPDATE agents SET main_chat = 'c_1' WHERE id = 'munih'").run();
    expect(migrate(db, PRE_CUT)).toEqual(expect.arrayContaining(['0048_projects.sql', '0051_project_workspaces.sql'])); // and every later one
    expect(db.prepare("SELECT id, name, repo, lead, status FROM projects WHERE id != 'free'").all()).toEqual([{ id: 'atlas', name: 'Atlas', repo: 'csoylu/atlas', lead: 'munih', status: 'active' }]);
    expect(db.prepare('SELECT agent_id, workspace, clone_state FROM project_members ORDER BY agent_id').all()).toEqual([
      { agent_id: 'atlas', workspace: null, clone_state: 'ready' },
      { agent_id: 'munih', workspace: null, clone_state: 'ready' },
    ]);
    expect(db.prepare("SELECT workdir FROM agents WHERE id = 'munih'").get()).toEqual({ workdir: '/w/munih' }); // nothing moves
    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'triage_agent'").get()).toBeUndefined();
    for (const t of ['cards', 'folders', 'documents', 'workflows', 'memories']) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id IS NOT 'atlas'`).get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT project_id FROM cards').all()).toEqual([{ project_id: 'atlas' }]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // 0051 (#214): the main chat moves to the member row (same chat), the first project's members stay home.
    expect(db.prepare("SELECT agent_id, home, main_chat FROM project_members ORDER BY agent_id").all()).toEqual([
      { agent_id: 'atlas', home: 1, main_chat: null },
      { agent_id: 'munih', home: 1, main_chat: 'c_1' },
    ]);
    expect((db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name)).not.toContain('main_chat');
    db.close();
  });

  it('0050 project gate: Atlas keeps CI job « test », another project gets any check; 0053 drops the changelog option (#238)', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0050').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.pragma('foreign_keys = ON');
    db.prepare("INSERT INTO projects (id, name, repo, colour, created_at) VALUES ('datinel', 'Datinel', 'datinel/datinel', 200, 'x')").run();
    migrate(db, PRE_CUT);
    expect(db.prepare("SELECT id, ci_job FROM projects WHERE id != 'free' ORDER BY id").all()).toEqual([
      { id: 'atlas', ci_job: 'test' },
      { id: 'datinel', ci_job: null },
    ]);
    expect((db.prepare('PRAGMA table_info(projects)').all() as { name: string }[]).map((c) => c.name)).not.toContain('changelog');
    db.close();
  });

  it('0052 project memory: agent and shared memories stay in Atlas with their ids, history and keyword index; global needs no project', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0052').sort()) {
      const sql = readFileSync(join(dir, f), 'utf8');
      if (sql.startsWith('-- atlas: foreign_keys off')) db.pragma('foreign_keys = OFF');
      db.exec(sql);
      db.pragma('foreign_keys = ON');
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    const add = db.prepare("INSERT INTO memories (kind, scope, text, created_at, confirmed_at, updated_at, updated_by, project_id) VALUES (?, ?, ?, 'x', 'x', 'x', 'user', 'atlas')");
    const shared = Number(add.run('rule', 'shared', 'Master wants short answers').lastInsertRowid);
    const own = Number(add.run('fact', 'agent:atlas', 'Clone lives in publish-atlas').lastInsertRowid);
    db.prepare("INSERT INTO memory_changes (memory_id, at, by, action, before_text, before_kind, before_scope, before_status, before_pinned) VALUES (?, 'x', 'user', 'update', 'old', 'rule', 'shared', 'active', 0)").run(shared);
    expect(migrate(db, PRE_CUT)[0]).toBe('0052_project_memory.sql');
    expect(db.prepare('SELECT id, scope, project_id FROM memories ORDER BY id').all()).toEqual([
      { id: shared, scope: 'shared', project_id: 'atlas' },
      { id: own, scope: 'agent:atlas', project_id: 'atlas' },
    ]);
    expect(db.prepare('SELECT before_project_id FROM memory_changes').all()).toEqual([{ before_project_id: 'atlas' }]);
    expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'publish'").all()).toEqual([{ rowid: own }]);
    // Global: no project; any other scope: a project.
    db.prepare("INSERT INTO memories (kind, scope, text, created_at, confirmed_at, updated_at, updated_by) VALUES ('preference', 'global', 'Call me Master', 'x', 'x', 'x', 'user')").run();
    expect(() => db.prepare("INSERT INTO memories (kind, scope, text, created_at, confirmed_at, updated_at, updated_by) VALUES ('rule', 'shared', 'x', 'x', 'x', 'x', 'user')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO memories (kind, scope, text, created_at, confirmed_at, updated_at, updated_by, project_id) VALUES ('rule', 'global', 'x', 'x', 'x', 'x', 'user', 'atlas')").run()).toThrow(/CHECK/);
    db.prepare("UPDATE memories SET text = 'Clone lives in atlas-215' WHERE id = ?").run(own); // triggers rebuilt
    expect(db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'publish'").all()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });

  it('0057 drops the merge queue of #236: its four columns go, every other column and row stays', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0057').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.pragma('foreign_keys = ON');
    db.prepare("INSERT INTO conversations (id, kind) VALUES ('k1', 'card')").run();
    db.prepare(
      "INSERT INTO cards (id, title, status, conversation_id, created_by, created_at, updated_at, project_id, review_queued_at, review_head_at) VALUES ('c_1', 't', 'review', 'k1', 'user', 't0', 't1', 'atlas', 't2', 't3')",
    ).run();
    db.prepare("INSERT INTO card_prs (card_id, repo, number, url, linked_at, synced_sha, sync_error) VALUES ('c_1', 'o/r', 7, 'u', 't0', 'abc', 'boom')").run();
    const cols = (t: string) => (db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as { name: string }[]).map((c) => c.name);
    const gone = ['review_queued_at', 'review_head_at', 'synced_sha', 'sync_error'];
    const before = { cards: cols('cards'), card_prs: cols('card_prs') };
    const row = (t: string) => db.prepare(`SELECT * FROM ${t}`).get() as Record<string, unknown>;
    const keep = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => !gone.includes(k)));
    const rows = { cards: keep(row('cards')), card_prs: keep(row('card_prs')) };
    expect(migrate(db, PRE_CUT)).toContain('0057_drop_merge_queue.sql');
    // Later migrations may add columns (0072: cards.files): only the columns there before 0057 are compared.
    const old = (t: 'cards' | 'card_prs', names: string[]) => names.filter((c) => before[t].includes(c));
    const oldRow = (t: 'cards' | 'card_prs') => Object.fromEntries(Object.entries(row(t)).filter(([k]) => before[t].includes(k)));
    expect(old('cards', cols('cards'))).toEqual(before.cards.filter((c) => !gone.includes(c)));
    expect(old('card_prs', cols('card_prs'))).toEqual(before.card_prs.filter((c) => !gone.includes(c)));
    expect({ cards: oldRow('cards'), card_prs: oldRow('card_prs') }).toEqual(rows);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });

  it('0056 stalls: status_since backfilled from the last change to the current status, else updated_at; set on every status change', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0056').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    // Their conversations too: a later migration that rebuilds a table checks every foreign key (0059).
    for (const k of ['k1', 'k2', 'k3']) db.prepare("INSERT INTO conversations (id, kind) VALUES (?, 'card')").run(k);
    const card = db.prepare("INSERT INTO cards (id, title, status, conversation_id, created_by, created_at, updated_at) VALUES (?, 't', ?, ?, 'user', '2026-11-01T00:00:00Z', ?)");
    card.run('c_1', 'review', 'k1', '2026-11-19T09:00:00Z');
    card.run('c_2', 'blocked', 'k2', '2026-11-19T09:00:00Z');
    card.run('c_3', 'ready', 'k3', '2026-01-02T08:00:00Z');
    const ev = db.prepare('INSERT INTO card_events (card_id, at, kind, payload) VALUES (?, ?, ?, ?)');
    ev.run('c_1', '2026-11-18T10:00:00Z', 'status', JSON.stringify({ from: 'running', to: 'review' }));
    ev.run('c_1', '2026-11-18T11:00:00Z', 'status', JSON.stringify({ from: 'review', to: 'ready' }));
    ev.run('c_1', '2026-11-18T12:00:00Z', 'status', JSON.stringify({ from: 'running', to: 'review' }));
    ev.run('c_2', '2026-11-18T13:00:00Z', 'blocked', JSON.stringify({ from: 'running', kind: 'needs_input' }));
    db.pragma('foreign_keys = ON');
    expect(migrate(db, PRE_CUT)).toContain('0056_stalls.sql');
    const since = () => db.prepare('SELECT id, status_since FROM cards ORDER BY id').all();
    expect(since()).toEqual([
      { id: 'c_1', status_since: '2026-11-18T12:00:00Z' },
      { id: 'c_2', status_since: '2026-11-18T13:00:00Z' },
      { id: 'c_3', status_since: '2026-01-02T08:00:00Z' },
    ]);
    db.prepare("UPDATE cards SET title = 'x' WHERE id = 'c_3'").run();
    expect(db.prepare("SELECT status_since FROM cards WHERE id = 'c_3'").get()).toEqual({ status_since: '2026-01-02T08:00:00Z' });
    db.prepare("UPDATE cards SET status = 'running' WHERE id = 'c_3'").run();
    expect((db.prepare("SELECT status_since FROM cards WHERE id = 'c_3'").get() as { status_since: string }).status_since > '2026-01-02T08:00:00Z').toBe(true);
    db.close();
  });

  it('0058 canvas marker: where the conversion already ran every canvas is marked (a deleted page stays deleted); before #120 none is', () => {
    const upTo0058 = () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
      const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
      db.pragma('foreign_keys = OFF');
      for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0058').sort()) {
        db.exec(readFileSync(join(dir, f), 'utf8'));
        db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
      }
      db.pragma('foreign_keys = ON');
      const cv = db.prepare("INSERT INTO canvases (id, name, nodes, version, updated_by, updated_at) VALUES (?, ?, '[]', 1, 'paris', '2026-11-17T22:00:00Z')");
      cv.run('cv_kept', 'Kept');
      cv.run('cv_deleted', 'Deleted');
      return db;
    };
    const marked = (db: Database.Database) => db.prepare('SELECT id FROM canvases WHERE converted_at IS NOT NULL ORDER BY id').all();
    // Converted at a start before #253: cv_kept has its page, cv_deleted's page was deleted from the Library.
    const ran = upTo0058();
    ran
      .prepare("INSERT INTO documents (id, agent_id, path, kind, title, version, updated_by, updated_at, from_canvas, project_id) VALUES ('doc_1', 'paris', 'pages/canvases/kept.html', 'html', 'Kept', 1, 'paris', 'x', 'cv_kept', 'atlas')")
      .run();
    expect(migrate(ran, PRE_CUT)).toContain('0058_canvas_converted.sql');
    expect(marked(ran)).toEqual([{ id: 'cv_deleted' }, { id: 'cv_kept' }]);
    ran.close();
    // Every converted page deleted, the « Canvases » folder left: the conversion ran too.
    const folderOnly = upTo0058();
    folderOnly.prepare("INSERT INTO folders (id, name, created_at, project_id) VALUES ('fld_1', 'Canvases', 'x', 'atlas')").run();
    migrate(folderOnly, PRE_CUT);
    expect(marked(folderOnly)).toHaveLength(2);
    folderOnly.close();
    // Straight from before #120: nothing converted yet, so nothing is marked and the next start converts both.
    const never = upTo0058();
    migrate(never, PRE_CUT);
    expect(marked(never)).toEqual([]);
    never.close();
  });
});

describe('0076 agent message exchanges (#441)', () => {
  it('gives answered rows their outcome, and failed ones the stored error, from the note in the sender chat', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    db.pragma('foreign_keys = OFF');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0076').sort()) {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    db.prepare("INSERT INTO conversations (id, kind) VALUES ('k', 'chat')").run();
    db.prepare("INSERT INTO cards (id, title, status, conversation_id, created_by, created_at, updated_at) VALUES ('c', 't', 'done', 'k', 'user', 'x', 'x')").run();
    const note = (seq: number, text: string) =>
      db.prepare("INSERT INTO messages (id, conversation_id, seq, role, author, content, at) VALUES (?, 'k', ?, 'user', 'system', ?, 'x')").run('m' + seq, seq, JSON.stringify([{ type: 'text', text }]));
    note(1, 'reply from @munih: Port 4317.');
    note(2, '@munih could not answer: its run failed: fake: script exhausted.');
    note(3, '@munih could not answer: the conversation your message went to was deleted.');
    const row = db.prepare("INSERT INTO agent_messages (from_agent, from_card, to_agent, to_card, message_id, seq, at, replied_at, reply_seq) VALUES ('atlas', 'c', 'munih', 'd', 'x', 1, 'x', ?, ?)");
    row.run('y', 1);
    row.run('y', 2);
    row.run('y', 3);
    row.run(null, null);
    expect(migrate(db, PRE_CUT)[0]).toBe('0076_agent_message_exchanges.sql');
    expect(db.prepare('SELECT kind, outcome, error FROM agent_messages ORDER BY id').all()).toEqual([
      { kind: 'agent', outcome: 'answered', error: null },
      { kind: 'agent', outcome: 'failed', error: 'its run failed: fake: script exhausted' },
      { kind: 'agent', outcome: 'gone', error: null },
      { kind: 'agent', outcome: null, error: null },
    ]);
    db.close();
  });
});
