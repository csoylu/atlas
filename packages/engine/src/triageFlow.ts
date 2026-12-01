import type { Card, Notification, Workflow, WorkflowEdge, WorkflowNodeInput } from '@atlas/shared';
import type { Db } from './store/db.ts';
import type { Bus } from './events.ts';
import { ConflictError, type Kanban } from './kanban.ts';
import type { Workflows } from './workflows.ts';
import { insertNotification } from './notifications.ts';
import { projectRow } from './projects.ts';

/**
 * The default Triage workflow (#423, design §7, §9): how a raw idea in Triage becomes work agents can do, one per
 * project (workflows.origin = 'triage', shown « default »). It replaced the dispatcher's own triage (run kind 'triage',
 * the lead woken on every new task): every step is an ordinary one, nothing in the engine knows the name.
 *
 *   1 When a task is created (status Triage) → 2 Triage the task (in the task thread, its agent the lead at seeding)
 *   → done: 3 Still in Triage? (task.status is triage) → yes: 4 Your answer in the task (Wait « reply », 30 days) →
 *   event: back to 2. Not done (the agent's run failed): 5 Tell you it failed (notify) → 4.
 */

export const TRIAGE_NAME = 'Triage';
/** The loop guard of the default Triage (#422): a Q&A of several answers an hour stays under it. */
export const TRIAGE_LOOP_GUARD = 10;
/** Step 4's time limit: 30 days (the longest a Wait takes), then the run ends « timed out ». */
export const TRIAGE_REPLY_LIMIT_MIN = 43_200;

/** Step 2's prompt: the dispatcher's triage instructions of before #423, now visible and editable. */
export function triagePrompt(user: string): string {
  return [
    `Triage {{task.ref}}, a raw idea from ${user}, into work agents can do (not the work itself).`,
    '- One piece: task_update it (clear title, body with context and acceptance criteria, assignee, priority 0-3), status ready.',
    '- Several: task_create one per piece (parents for order), archive this one, say which you created.',
    `- Something essential unclear: ask ${user} ONE short question in plain text, recommended answer first; leave it in triage and end your turn (the workflow waits for the answer).`,
  ].join('\n');
}

/** Step 5's message (the Inbox item opens the task). */
export const FAILED_TEXT = 'Triage of {{task.ref}} failed: {{last.summary}}. Write in the task to try again.';

/** paris's approved layout (#422): two rows, the loop under the agent step. */
const COLX = [40, 272, 504];
const ROWS = [80, 288];
const at = (c: number, r: number) => ({ x: COLX[c]!, y: ROWS[r]! });

/** The five steps and their links, as seeding and « Reset to default » make them. `agent`: null = not chosen yet. */
export function triageGraph(agent: string | null, user: string): { nodes: WorkflowNodeInput[]; edges: WorkflowEdge[] } {
  const nodes: WorkflowNodeInput[] = [
    { id: 'trigger', kind: 'trigger', ...at(0, 0), config: { kind: 'task', event: 'created', status: ['triage'], maxRunsPerHour: TRIAGE_LOOP_GUARD } },
    { id: 'triage', kind: 'agent', ...at(1, 0), config: { title: 'Triage the task', agentId: agent, prompt: triagePrompt(user), newTaskEachRun: false, inThread: true, verdict: false } },
    { id: 'still', kind: 'condition', ...at(2, 0), config: { test: 'fields', title: 'Still in Triage?', match: 'all', tests: [{ field: 'task.status', op: 'is', value: 'triage' }] } },
    { id: 'failed', kind: 'action', ...at(1, 1), config: { do: 'notify', title: 'Tell you it failed', text: FAILED_TEXT } },
    { id: 'answer', kind: 'wait', ...at(2, 1), config: { title: 'Your answer in the task', for: 'reply', limitMin: TRIAGE_REPLY_LIMIT_MIN } },
  ];
  const edges: WorkflowEdge[] = [
    { from: 'trigger', exit: 'start', to: 'triage' },
    { from: 'triage', exit: 'done', to: 'still' },
    { from: 'triage', exit: 'not done', to: 'failed' },
    { from: 'still', exit: 'yes', to: 'answer' },
    { from: 'failed', exit: 'done', to: 'answer' },
    { from: 'answer', exit: 'event', to: 'triage' },
  ];
  return { nodes, edges };
}

/** The user's name as agents see it (Settings → About you), for the prompt. */
export function userNameOf(db: Db): string {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'user_name'").get() as { value: string } | undefined;
  return r?.value || 'the user';
}

/** The Inbox item of a project whose Triage workflow was made with no agent (it had no lead then). */
export function noTriagerItem(projectName: string, workflowId: string) {
  return {
    kind: 'workflow.no_agent' as const,
    title: `Choose who triages ${projectName}'s tasks`,
    body: 'Its Triage workflow has no agent in « Triage the task ». New tasks stay in Triage until you choose one.',
    link: { label: 'Open the Triage workflow', hash: `#/workflows/${workflowId}/step/triage` },
  };
}

/** The project's Triage workflow: its id and whether it is on, or null (never made, or deleted). */
export function triageWorkflowOf(db: Db, projectId: string): { id: string; enabled: boolean } | null {
  const r = db.prepare("SELECT id, enabled FROM workflows WHERE project_id = ? AND origin = 'triage' ORDER BY created_at LIMIT 1").get(projectId) as
    | { id: string; enabled: number }
    | undefined;
  return r ? { id: r.id, enabled: !!r.enabled } : null;
}

/** The task's open run of its project's Triage workflow, if any. */
export function openTriageRun(db: Db, cardId: string): string | null {
  const r = db
    .prepare(
      `SELECT r.id FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
        WHERE w.origin = 'triage' AND r.subject_card = ? AND r.state IN ('running', 'waiting') ORDER BY r.started_at DESC LIMIT 1`,
    )
    .get(cardId) as { id: string } | undefined;
  return r?.id ?? null;
}

/**
 * A task in Triage that nothing triages (#422 item 4): its project's Triage workflow is off or deleted, and no Triage
 * run is open on it. The task says so, with Turn it on; never a silent fallback to the lead.
 */
export function triageOffOf(db: Db, card: Pick<Card, 'id' | 'status' | 'board' | 'projectId'>): Card['triageOff'] {
  if (card.board !== 'main' || card.status !== 'triage') return null;
  const w = triageWorkflowOf(db, card.projectId);
  if (w?.enabled || openTriageRun(db, card.id)) return null;
  const p = db.prepare('SELECT name FROM projects WHERE id = ?').get(card.projectId) as { name: string } | undefined;
  if (!p) return null;
  return { projectId: card.projectId, projectName: p.name, workflowId: w?.id ?? null };
}

/** The agents of active Triage workflows, with the workflow (Agents page badge, delete refusal). */
export function triagersOf(db: Db, agentId: string): { workflowId: string; workflowName: string; projectName: string | null }[] {
  return db
    .prepare(
      `SELECT w.id, w.name, p.name AS project FROM workflows w JOIN workflow_nodes n ON n.workflow_id = w.id LEFT JOIN projects p ON p.id = w.project_id
        WHERE w.origin = 'triage' AND w.enabled = 1 AND n.kind = 'agent' AND json_extract(n.config, '$.agentId') = ? GROUP BY w.id ORDER BY w.created_at`,
    )
    .all(agentId)
    .map((r) => {
      const x = r as { id: string; name: string; project: string | null };
      return { workflowId: x.id, workflowName: x.name, projectName: x.project };
    });
}

/** How a Triage run started on a task that was already in Triage says so on its trigger step. */
export const AT_UPDATE = 'started at the update (the task was already in Triage)';
export const TURNED_ON = 'started when the Triage workflow was turned on (the task was waiting in Triage)';

/**
 * The default Triage workflow's life around the generic workflow engine (#423): seeded once per project, a run for each
 * task already in Triage at the update, « Turn it on », and the « Nothing triages it » state with one Inbox item per
 * task.
 */
export class TriageFlow {
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private pending = false;
  private seedLater = false;

  constructor(
    private db: Db,
    private bus: Bus,
    private kanban: Kanban,
    private workflows: Workflows,
    private now: () => Date = () => new Date(),
  ) {}

  start(intervalMs = 60_000): void {
    this.stop();
    this.seed();
    this.check();
    this.unsubscribe = this.bus.on((e) => {
      if (e.type === 'project.updated' || e.type === 'workflow.updated' || e.type === 'workflow.deleted' || (e.type === 'card.updated' && (e.card.status === 'triage' || e.card.triageOff === null)))
        this.soon(e.type === 'project.updated');
    });
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private soon(seed: boolean): void {
    if (seed) this.seedLater = true;
    if (this.pending) return;
    this.pending = true;
    setImmediate(() => {
      this.pending = false;
      if (!this.unsubscribe) return;
      try {
        if (this.seedLater) this.seed();
        this.seedLater = false;
        this.check();
      } catch (e) {
        console.error('triage workflow check failed', e);
      }
    });
  }

  /**
   * Every active project that never had its Triage workflow gets it, on, its agent the lead of now, in one transaction
   * with a run for each of its tasks already in Triage. Once per project: one Master deletes is not made again.
   */
  seed(): string[] {
    const todo = this.db.prepare("SELECT id FROM projects WHERE status = 'active' AND triage_seeded = 0 ORDER BY created_at").all() as { id: string }[];
    const made: string[] = [];
    const told: Notification[] = [];
    for (const { id } of todo) {
      this.db.transaction(() => {
        const had = triageWorkflowOf(this.db, id)?.id;
        const p = projectRow(this.db, id);
        const wf = had ?? this.create(id);
        this.db.prepare('UPDATE projects SET triage_seeded = 1 WHERE id = ?').run(id);
        if (!had && !p.lead) told.push(insertNotification(this.db, noTriagerItem(p.name, wf), this.now()));
        for (const c of this.waiting(id)) this.workflows.startTriage(wf, c, AT_UPDATE);
        made.push(wf);
      })();
    }
    for (const n of told) this.bus.emit({ type: 'notification.created', notification: n });
    return made;
  }

  /** Make the project's Triage workflow (on), its agent the project's lead of now. */
  private create(projectId: string): string {
    return this.workflows.createTriage(projectId, projectRow(this.db, projectId).lead, userNameOf(this.db));
  }

  /** Tasks in Triage of the project that no Triage run is on. */
  private waiting(projectId: string): string[] {
    const rows = this.db.prepare("SELECT id FROM cards WHERE project_id = ? AND board = 'main' AND status = 'triage' ORDER BY created_at").all(projectId) as { id: string }[];
    return rows.map((r) => r.id).filter((id) => !openTriageRun(this.db, id));
  }

  /**
   * The « Nothing triages it » state: one Inbox item per task that enters it, archived when it leaves; a task that
   * leaves it because its project's Triage is on again gets its run.
   */
  check(): void {
    const items = this.db
      .prepare("SELECT id, card_id FROM notifications WHERE kind = 'triage.off' AND archived_at IS NULL AND card_id IS NOT NULL")
      .all() as { id: number; card_id: string }[];
    const open = new Map(items.map((i) => [i.card_id, i.id]));
    const cards = this.db.prepare("SELECT id FROM cards WHERE board = 'main' AND status = 'triage'").all() as { id: string }[];
    const created: Notification[] = [];
    const iso = this.now().toISOString();
    let changed = false;
    for (const { id } of cards) {
      const card = this.kanban.get(id);
      const item = open.get(id);
      open.delete(id);
      if (card.triageOff && item === undefined) {
        const off = card.triageOff;
        created.push(
          insertNotification(
            this.db,
            {
              kind: 'triage.off',
              title: `Nothing triages it: ${off.projectName}'s Triage workflow is off`,
              body: `“${card.title}” stays in Triage until you move it. Turn it on (${off.workflowId ? 'Workflows → Triage' : 'it was deleted: Turn it on makes it again'}).`,
              cardId: id,
            },
            this.now(),
          ),
        );
        this.kanban.emit(id);
      } else if (!card.triageOff && item !== undefined) {
        // Triage is on again: this task gets its run (the task left the state, its item leaves the Inbox).
        const w = triageWorkflowOf(this.db, card.projectId);
        if (w?.enabled && !openTriageRun(this.db, id)) {
          try {
            this.workflows.startTriage(w.id, id, TURNED_ON);
          } catch (e) {
            console.error(`triage run on ${id} failed to start`, e);
          }
        }
        this.archive(item, iso);
        changed = true;
      }
    }
    for (const item of open.values()) {
      this.archive(item, iso); // the task left Triage
      changed = true;
    }
    for (const n of created) this.bus.emit({ type: 'notification.created', notification: n });
    if (changed) this.bus.emit({ type: 'inbox.changed' });
  }

  private archive(id: number, iso: string): void {
    this.db.prepare('UPDATE notifications SET archived_at = ?, read_at = COALESCE(read_at, ?) WHERE id = ?').run(iso, iso, id);
  }

  /** « Turn it on »: the project's Triage workflow on again, or made again from the default if deleted. */
  turnOn(projectId: string): Workflow {
    projectRow(this.db, projectId);
    const w = triageWorkflowOf(this.db, projectId);
    const id = w ? w.id : this.create(projectId);
    if (w && !w.enabled) this.workflows.update(id, { enabled: true });
    this.check();
    return this.workflows.get(id);
  }

  /** Why a task in Triage isn't moving, for its card line; null when its Triage run says it (or it is running). */
  reason(c: Card): string | null {
    if (c.triageOff) return 'nothing triages it: Triage is off';
    const run = openTriageRun(this.db, c.id);
    return run ? this.workflows.triageNow(c.id) : null;
  }

  /**
   * Retry on a task in Triage: its Triage run's step that couldn't run is tried now; with no run on it, a new one
   * starts. In the « Nothing triages it » state: Turn it on first.
   */
  retry(cardId: string): void {
    const card = this.kanban.get(cardId);
    const run = openTriageRun(this.db, cardId);
    if (run) {
      if (this.workflows.run(run).steps?.some((s) => s.couldntRun && !s.endedAt)) this.workflows.retryNow(run);
      return;
    }
    const w = triageWorkflowOf(this.db, card.projectId);
    if (!w?.enabled) throw new ConflictError(`Nothing triages it: ${projectRow(this.db, card.projectId).name}'s Triage workflow is off. Turn it on first`);
    this.workflows.startTriage(w.id, cardId, 'started again by you (Retry)');
  }
}
