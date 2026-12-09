import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Db } from './db.ts';

/**
 * The cut of Atlas v2 (migration 0088): tasks, the board and named agents go; Master's data is cleaned up in place, in
 * the migration's transaction, after the engine copied the database to data/backups/ (db.ts `backupBefore`).
 *
 * Frozen: it converts the data as it was on 9 Dec 2026, so it never imports engine code that may change later.
 *
 * Kept: projects, project and global memories, the Library, models and keys, secret values and descriptions, About
 * you, chats (each chat of a named agent becomes a plain chat of its project, on its old agent's model) with their
 * sub-agent trees, workflows and their run history.
 * Deleted: task cards with their threads and runs, named agents, Triage workflows. Agents' private memories become
 * stale memories of their project (shared scope), with a memory_changes row (before_scope agent:<id>).
 */

/** The built-in identity every chat runs as since #560 (CHAT_AGENT in @atlas/shared). */
const CHAT = 'chat';
const FREE = 'free';

/** The v1 default review prompt (reviewFlow.ts before the cut): a Review that still has it gets the v2 one. */
const REVIEW_PROMPT_V1 =
  'You review the pull request of this task: {{pr.url}} (branch {{pr.branch}}, head {{pr.head}}). CI is green. ' +
  '@{{task.assignee}} built it: the earlier messages marked @{{task.assignee}} are theirs, not yours. ' +
  "Check it the way the project says (its CLAUDE.md), then give your verdict with pr_validate: ok with the head sha you checked and merge: false " +
  "(the workflow's next step merges it), or fail with the reason for the builder. A review ends with one of the two on the head.";
const REVIEW_PROMPT_V2 =
  'You review the pull request {{pr.url}} (branch {{pr.branch}}, head {{pr.head}}). CI is green. ' +
  'Check it the way the project says (its CLAUDE.md or AGENTS.md), then give your verdict with pr_validate: ok with the head sha you checked and merge: false ' +
  "(the workflow's next step merges it), or fail with the reason for the chat that built it. A review ends with one of the two on the head.";
const BACK_NOTE_V2 = '{{last.title}}: {{last.exit}} ({{last.summary}}).';

/** The v2 Review graph (reviewFlow.ts reviewGraphV2), unset: off until Master picks the review model and the merge. */
function reviewGraph(prompt: string) {
  const at = (c: number, r: number) => ({ x: [40, 272, 504, 736][c]!, y: [80, 288, 496][r]! });
  const nodes = [
    { id: 'trigger', kind: 'trigger', ...at(0, 0), config: { kind: 'task', event: 'review_requested', from: [], status: [], assignee: [], maxRunsPerHour: 10 } },
    { id: 'ci', kind: 'wait', ...at(1, 0), config: { title: 'CI finished on the PR', for: 'ciFinished', status: null, limitMin: 120 } },
    {
      id: 'checks',
      kind: 'condition',
      ...at(2, 0),
      config: {
        test: 'fields',
        title: 'CI green, no conflict?',
        match: 'all',
        tests: [
          { field: 'pr.ci', op: 'isNot', value: 'failure' },
          { field: 'pr.conflict', op: 'isNot', value: 'yes' },
        ],
      },
    },
    {
      id: 'review',
      kind: 'agent',
      ...at(0, 1),
      config: { title: 'Review the PR', modelId: null, effort: null, prompt, newTaskEachRun: true, inThread: true, verdict: true },
    },
    { id: 'merge', kind: 'action', ...at(1, 1), config: { do: 'mergePr', title: 'Merge the PR', when: null } },
    { id: 'back', kind: 'action', ...at(2, 1), config: { do: 'tellChat', title: 'Back to the chat', note: BACK_NOTE_V2 } },
  ];
  const edges = [
    ['trigger', 'start', 'ci'],
    ['ci', 'event', 'checks'],
    ['ci', 'timed out', 'back'],
    ['checks', 'yes', 'review'],
    ['checks', 'no', 'back'],
    ['review', 'approved', 'merge'],
    ['review', 'changes asked', 'back'],
    ['merge', 'refused', 'back'],
  ];
  return { nodes, edges };
}

/** Run fields renamed with tasks gone: the run's chat stands where its task stood. */
const RENAMED: [RegExp, string][] = [
  [/\{\{\s*task\.id\s*\}\}/g, '{{chat.id}}'],
  [/\{\{\s*task\.title\s*\}\}/g, '{{chat.title}}'],
  [/\{\{\s*previous\.task\s*\}\}/g, '{{previous.chat}}'],
  [/\{\{\s*(steps\.[^.}\s]+)\.task\s*\}\}/g, '{{$1.chat}}'],
];
const renameText = (t: string) => RENAMED.reduce((s, [re, to]) => s.replace(re, to), t);
const renameField = (f: string) =>
  f === 'task.id' ? 'chat.id' : f === 'task.title' ? 'chat.title' : f === 'previous.task' ? 'previous.chat' : f.replace(/^(steps\.[^.]+)\.task$/, '$1.chat');
/** A task field nothing replaces (status, assignee, body, ref, priority): the workflow says so and stays off. */
const GONE_FIELD = /\{\{\s*(task\.[a-z_]+)\s*\}\}/;

type Json = Record<string, unknown>;

export function v2Cut(db: Db, dataDir: string): void {
  const now = new Date().toISOString();
  const agents = new Map(
    (db.prepare('SELECT id, model_id, effort FROM agents').all() as { id: string; model_id: string; effort: string | null }[]).map((a) => [a.id, a]),
  );
  const modelOf = (agentId: string | null | undefined) => (agentId ? (agents.get(agentId)?.model_id ?? null) : null);
  const effortOf = (agentId: string | null | undefined) => (agentId ? (agents.get(agentId)?.effort ?? null) : null);

  // 1. A workflow step that kept one task's history keeps it as that step's chat (a run chat, decision 1a).
  const kept = db
    .prepare(
      `SELECT n.workflow_id, n.id AS node_id, c.id AS card_id, c.assignee, c.model_id, c.effort, c.status, c.conversation_id
         FROM workflow_nodes n JOIN cards c ON c.id = n.own_card_id WHERE c.board = 'main'`,
    )
    .all() as { workflow_id: string; node_id: string; card_id: string; assignee: string | null; model_id: string | null; effort: string | null; status: string; conversation_id: string }[];
  for (const k of kept) {
    db.prepare(
      `UPDATE cards SET board = 'direct', status = ?, assignee = ?, model_id = ?, effort = ?, number = NULL, block_kind = NULL, block_reason = NULL,
         block_options = NULL, block_until = NULL, reviewer = NULL, origin_card = NULL, status_since = NULL, updated_at = ? WHERE id = ?`,
    ).run(k.status === 'archived' ? 'archived' : 'done', CHAT, k.model_id ?? modelOf(k.assignee), k.effort ?? effortOf(k.assignee), now, k.card_id);
    db.prepare("UPDATE conversations SET kind = 'chat' WHERE id = ?").run(k.conversation_id);
    db.prepare('INSERT OR IGNORE INTO workflow_chats (chat_id, workflow_id, node_id, created_at) VALUES (?, ?, ?, ?)').run(k.card_id, k.workflow_id, k.node_id, now);
    db.prepare("INSERT OR IGNORE INTO chat_spaces (chat_id, state, created_at) VALUES (?, 'pending', ?)").run(k.card_id, now);
  }

  // 2. Chats with named agents: plain chats of their project, on their old agent's model (Master, 8 Dec).
  const chats = db.prepare(`SELECT id, assignee, model_id, effort FROM cards WHERE board = 'direct' AND (assignee IS NULL OR assignee != ?)`).all(CHAT) as {
    id: string;
    assignee: string | null;
    model_id: string | null;
    effort: string | null;
  }[];
  for (const c of chats)
    db.prepare('UPDATE cards SET assignee = ?, model_id = ?, effort = ? WHERE id = ?').run(CHAT, c.model_id ?? modelOf(c.assignee), c.effort ?? effortOf(c.assignee), c.id);
  // A root chat gets its own folder (#560), made at the next start; a sub-agent chat keeps the one it has.
  db.prepare(
    `INSERT OR IGNORE INTO chat_spaces (chat_id, state, created_at)
       SELECT id, 'pending', ? FROM cards WHERE board = 'direct' AND id NOT IN (SELECT chat_id FROM chat_children)`,
  ).run(now);
  db.prepare(`UPDATE conversations SET agent_id = ? WHERE id IN (SELECT conversation_id FROM cards WHERE board = 'direct')`).run(CHAT);
  // A run a stop left to resume goes on as the chat.
  db.prepare(`UPDATE runs SET agent_id = ? WHERE status IN ('running', 'interrupted') AND card_id IN (SELECT id FROM cards WHERE board = 'direct')`).run(CHAT);

  // 3. Workflows.
  convertWorkflows(db, now, modelOf, effortOf);

  // 4. Tasks: their cards, threads, runs (cascade) and what pointed at them.
  const tasks = db.prepare("SELECT id, conversation_id FROM cards WHERE board = 'main'").all() as { id: string; conversation_id: string }[];
  const delCard = db.prepare('DELETE FROM cards WHERE id = ?');
  const delMessages = db.prepare('DELETE FROM messages WHERE conversation_id = ?');
  const delConv = db.prepare('DELETE FROM conversations WHERE id = ? AND id NOT IN (SELECT conversation_id FROM cards)');
  for (const t of tasks) {
    delCard.run(t.id);
    delMessages.run(t.conversation_id);
    delConv.run(t.conversation_id);
  }
  const gone = "NOT IN (SELECT id FROM cards)";
  // A workflow run that was on a task: its history stays; an open one stops, it has nothing left to act on.
  db.prepare(
    `UPDATE workflow_runs SET state = 'stopped', reason = 'stopped: its task was removed (Atlas v2 has no tasks)', ended_at = ?
       WHERE state IN ('running', 'waiting') AND subject_card IS NOT NULL AND subject_card ${gone}`,
  ).run(now);
  db.prepare(
    `UPDATE workflow_run_steps SET state = 'stopped', ended_at = ? WHERE ended_at IS NULL AND state IN ('running', 'waiting')
       AND run_id IN (SELECT id FROM workflow_runs WHERE state = 'stopped' AND ended_at = ?)`,
  ).run(now, now);
  db.prepare(`UPDATE workflow_runs SET subject_card = NULL WHERE subject_card IS NOT NULL AND subject_card ${gone}`).run();
  db.prepare(`UPDATE workflow_run_steps SET card_id = NULL WHERE card_id IS NOT NULL AND card_id ${gone}`).run();
  db.prepare(`UPDATE workflow_nodes SET own_card_id = NULL WHERE own_card_id IS NOT NULL AND own_card_id ${gone}`).run();
  db.prepare(`DELETE FROM notifications WHERE card_id IS NOT NULL AND card_id ${gone}`).run();
  // Inbox items only tasks had (a task nothing reviews or triages, a stuck task, a model step's lost agent).
  db.prepare("DELETE FROM notifications WHERE kind IN ('review.off', 'triage.off', 'card.stall', 'workflow.no_agent')").run();
  db.prepare(`DELETE FROM panel_cards WHERE card_id ${gone}`).run();
  db.prepare(`UPDATE memories SET card_id = NULL WHERE card_id IS NOT NULL AND card_id ${gone}`).run();
  db.prepare(`DELETE FROM memory_proposals WHERE card_id ${gone} OR scope LIKE 'agent:%'`).run();
  db.prepare(`UPDATE secrets SET created_card = NULL WHERE created_card IS NOT NULL AND created_card ${gone}`).run();
  db.prepare(`UPDATE secrets SET waiting_card = NULL WHERE waiting_card IS NOT NULL AND waiting_card ${gone}`).run();

  // 5. Secret grants: to all → every project; to some agents → the projects they were members of; a project's own
  // secret only ever reaches that project. Master narrows them on the project pages.
  const projects = (db.prepare("SELECT id FROM projects WHERE id != ?").all(FREE) as { id: string }[]).map((p) => p.id);
  const secrets = db.prepare("SELECT name, grant_to, agents, project FROM secrets WHERE kind = 'agent'").all() as { name: string; grant_to: string; agents: string; project: string | null }[];
  const grant = db.prepare('INSERT OR IGNORE INTO secret_projects (secret, project_id, granted_at) VALUES (?, ?, ?)');
  for (const s of secrets) {
    let to: string[] = [];
    if (s.grant_to === 'all') to = projects;
    else if (s.grant_to === 'agents') {
      const ids = JSON.parse(s.agents) as string[];
      to = ids.length
        ? (db.prepare(`SELECT DISTINCT project_id FROM project_members WHERE agent_id IN (${ids.map(() => '?').join(', ')})`).all(...ids) as { project_id: string }[]).map((r) => r.project_id)
        : [];
    }
    if (s.project) to = to.filter((p) => p === s.project);
    for (const p of to) if (p !== FREE) grant.run(s.name, p, now);
  }
  db.prepare("UPDATE secrets SET grant_to = 'none', agents = '[]' WHERE kind = 'agent'").run();
  db.prepare("UPDATE secrets SET last_used_by = NULL WHERE last_used_by IS NOT NULL AND last_used_by != 'user'").run();

  // 6. Named agents. Their private memories are never deleted (memory.ts: only archived): each moves to its own
  // project's shared scope, stale (out of every prompt and recall, memory_search still finds it), with a history row
  // saying where it came from. atlas confirms the useful ones after the cut and forgets the rest.
  const priv = db.prepare("SELECT id, text, kind, scope, project_id, status, pinned FROM memories WHERE scope LIKE 'agent:%'").all() as {
    id: number; text: string; kind: string; scope: string; project_id: string; status: string; pinned: number;
  }[];
  const change = db.prepare(
    "INSERT INTO memory_changes (memory_id, at, by, action, before_text, before_kind, before_scope, before_project_id, before_status, before_pinned) VALUES (?, ?, 'atlas', 'stale', ?, ?, ?, ?, ?, ?)",
  );
  for (const m of priv) {
    db.prepare("UPDATE memories SET scope = 'shared', status = CASE WHEN status = 'archived' THEN 'archived' ELSE 'stale' END, pinned = 0, updated_at = ?, updated_by = 'atlas' WHERE id = ?").run(now, m.id);
    change.run(m.id, now, m.text, m.kind, m.scope, m.project_id, m.status, m.pinned);
  }
  // Project instructions and default model start blank (spec); the projects table loses `lead` in 0089.
  db.prepare("UPDATE projects SET lead = NULL, instructions = '', default_model = NULL").run();
  // Their workspaces stay on disk as kept workspaces: the Library's files there (artifacts) keep their place. A folder
  // that is not on disk (a fresh database: the seeded agent never ran) is not kept.
  const members = db.prepare('SELECT m.project_id, m.agent_id, m.workspace, m.home, a.workdir FROM project_members m JOIN agents a ON a.id = m.agent_id').all() as {
    project_id: string; agent_id: string; workspace: string | null; home: number; workdir: string | null;
  }[];
  const keep = db.prepare('INSERT OR REPLACE INTO kept_workspaces (project_id, agent_id, path, home, kept_at) VALUES (?, ?, ?, ?, ?)');
  for (const m of members) {
    const path = m.home || !m.workspace ? (m.workdir ?? join(dataDir, 'workspaces', m.agent_id)) : m.workspace;
    if (existsSync(path)) keep.run(m.project_id, m.agent_id, resolve(path), m.home ? 1 : 0, now);
  }
  // Voice went to the voice agent's (atlas, else the first enabled one) main chat: it stays the Voice chat (voiceChat.ts).
  const voice = db
    .prepare("SELECT m.main_chat FROM project_members m JOIN agents a ON a.id = m.agent_id JOIN cards c ON c.id = m.main_chat WHERE a.enabled = 1 AND m.home = 1 ORDER BY a.id = 'atlas' DESC, a.rowid LIMIT 1")
    .pluck()
    .get() as string | undefined;
  if (voice) db.prepare("INSERT INTO settings (key, value) VALUES ('voice_chat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(voice);
  db.prepare('DELETE FROM project_members').run();
  db.prepare('DELETE FROM agents').run();
}

function convertWorkflows(db: Db, now: string, modelOf: (a: string | null | undefined) => string | null, effortOf: (a: string | null | undefined) => string | null): void {
  // Triage workflows go (with their runs): there are no tasks to triage.
  const triage = db.prepare("SELECT id FROM workflows WHERE origin = 'triage'").all() as { id: string }[];
  for (const w of triage) {
    db.prepare('DELETE FROM workflow_chats WHERE workflow_id = ?').run(w.id);
    db.prepare('DELETE FROM notifications WHERE link LIKE ?').run(`%#/workflows/${w.id}%`);
    db.prepare('DELETE FROM workflows WHERE id = ?').run(w.id);
  }

  const setNodes = (workflowId: string, nodes: { id: string; kind: string; x: number; y: number; config: unknown }[], edges: string[][]) => {
    const own = new Map((db.prepare('SELECT id, own_card_id FROM workflow_nodes WHERE workflow_id = ?').all(workflowId) as { id: string; own_card_id: string | null }[]).map((r) => [r.id, r.own_card_id]));
    db.prepare('DELETE FROM workflow_nodes WHERE workflow_id = ?').run(workflowId);
    db.prepare('DELETE FROM workflow_edges WHERE workflow_id = ?').run(workflowId);
    for (const n of nodes)
      db.prepare('INSERT INTO workflow_nodes (workflow_id, id, kind, x, y, config, own_card_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(workflowId, n.id, n.kind, n.x, n.y, JSON.stringify(n.config), own.get(n.id) ?? null);
    for (const [from, exit, to] of edges) db.prepare('INSERT INTO workflow_edges (workflow_id, from_node, exit, to_node) VALUES (?, ?, ?, ?)').run(workflowId, from, exit, to);
  };

  // Review workflows: the v2 Review, off until Master picks the review model and how PRs merge (PR settings start
  // blank). A review prompt Master wrote stays.
  const reviews = db.prepare("SELECT id FROM workflows WHERE origin = 'review'").all() as { id: string }[];
  for (const w of reviews) {
    const old = db.prepare("SELECT config FROM workflow_nodes WHERE workflow_id = ? AND id = 'review'").get(w.id) as { config: string } | undefined;
    const prompt = old ? ((JSON.parse(old.config) as Json).prompt as string | undefined) : undefined;
    const keep = prompt && prompt.trim() && prompt !== REVIEW_PROMPT_V1 ? renameText(prompt) : REVIEW_PROMPT_V2;
    const g = reviewGraph(keep);
    setNodes(w.id, g.nodes, g.edges);
    const left = GONE_FIELD.exec(keep);
    const error = left ? `Atlas v2: « Review the PR » uses {{${left[1]}}}, gone with tasks: edit it.` : null;
    db.prepare('UPDATE workflows SET enabled = 0, next_run_at = NULL, last_error = ?, revision = revision + 1, updated_at = ? WHERE id = ?').run(error, now, w.id);
  }

  // Every other workflow, step by step.
  const others = db.prepare("SELECT id, enabled FROM workflows WHERE origin IS NULL OR origin NOT IN ('review', 'triage')").all() as { id: string; enabled: number }[];
  for (const w of others) {
    const problems: string[] = [];
    const nodes = db.prepare('SELECT id, kind, config FROM workflow_nodes WHERE workflow_id = ?').all(w.id) as { id: string; kind: string; config: string }[];
    let changed = false;
    for (const n of nodes) {
      const c = JSON.parse(n.config) as Json;
      const before = n.config;
      const title = (c.title as string | undefined) || n.id;
      if (n.kind === 'trigger' && (c.kind === 'task' || c.kind === 'pr')) {
        c.status = [];
        c.assignee = [];
        if (c.kind === 'task') c.from = [];
        if (c.kind === 'task' && c.event !== 'review_requested') {
          problems.push(`its trigger (a task ${String(c.event).replace('_', ' ')}) is gone with tasks: it runs only by hand now, pick another trigger`);
          for (const k of Object.keys(c)) delete c[k];
          c.kind = 'manual';
        }
      }
      if (n.kind === 'agent' && !('modelId' in c)) {
        // A step that named an agent: a model step on that agent's model, in the same kind of chat.
        c.modelId = modelOf(c.agentId as string | null);
        c.effort = effortOf(c.agentId as string | null);
        if (!c.modelId) problems.push(`« ${title} » named an agent with no model: pick its model`);
      }
      if (n.kind === 'agent') c.agentId = null;
      if (n.kind === 'action' && (c.do === 'setStatus' || c.do === 'setAssignee')) {
        // « Back to the chat »: its note goes to the run's chat (what it did on a chat since #549).
        const note = typeof c.note === 'string' ? c.note : '';
        for (const k of Object.keys(c)) delete c[k];
        Object.assign(c, { do: 'tellChat', title, note });
      }
      if (n.kind === 'wait' && (c.for === 'unblocked' || c.for === 'status')) {
        // A task leaving Blocked was Master answering it: now, Master's reply in the run's chat.
        if (c.for === 'status') problems.push(`« ${title} » waited for a task status: it waits for your reply in the run's chat now`);
        c.for = 'reply';
        c.status = null;
      }
      // Texts and field tests: the run's chat stands where its task stood.
      for (const key of ['prompt', 'note', 'text', 'question', 'command'] as const)
        if (typeof c[key] === 'string') {
          const text = renameText(c[key]);
          c[key] = text;
          const left = GONE_FIELD.exec(text);
          if (left) problems.push(`« ${title} » uses {{${left[1]}}}, gone with tasks: edit it`);
        }
      if (n.kind === 'condition' && Array.isArray(c.tests))
        for (const t of c.tests as { field: string }[]) {
          t.field = renameField(t.field);
          if (/^task\./.test(t.field)) problems.push(`« ${title} » tests ${t.field}, gone with tasks: edit it`);
        }
      const after = JSON.stringify(c);
      if (after !== before) {
        db.prepare('UPDATE workflow_nodes SET config = ? WHERE workflow_id = ? AND id = ?').run(after, w.id, n.id);
        changed = true;
      }
    }
    if (problems.length)
      db.prepare('UPDATE workflows SET enabled = 0, next_run_at = NULL, last_error = ?, updated_at = ? WHERE id = ?').run(`Atlas v2: ${problems.join('; ')}.`.slice(0, 2000), now, w.id);
    if (changed) db.prepare('UPDATE workflows SET revision = revision + 1, updated_at = ? WHERE id = ?').run(now, w.id);
  }
}
