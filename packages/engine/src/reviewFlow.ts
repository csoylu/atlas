import type { Notification, Workflow, WorkflowEdge, WorkflowNodeInput } from '@atlas/shared';
import type { Db } from './store/db.ts';
import type { Bus } from './events.ts';
import { InvalidError } from './kanban.ts';
import type { Workflows } from './workflows.ts';
import { insertNotification } from './notifications.ts';
import { projectRow } from './projects.ts';

/**
 * The default Review workflow (#263, #561, design §9): how a chat's pull request is checked and merged, one per project
 * with a GitHub repo (workflows.origin = 'review', shown « default »). A chat asks with pr_link → CI finished on the PR
 * (at most 2 h) → CI green, no conflict? → Review the PR (a model step in a new « Review · PR N » chat under the chat
 * that asked, « Verdict on the PR ») → Merge the PR (by itself, or after Master's Accept). Timed out, no, changes asked
 * and refused go to « Back to the chat ». Ordinary steps: nothing here a hand-built workflow couldn't do.
 */

export const REVIEW_NAME = 'Review';
/** The loop guard of the default Review (Master, #263): a chat fixing fast CI several times an hour stays under it. */
export const REVIEW_LOOP_GUARD = 10;
/** The CI wait's time limit, in minutes. */
export const REVIEW_CI_LIMIT_MIN = 120;

/** Positions (#334, paris's approved layout). The first row at y 80: the canvas's « Add step » bar sits over the top 70 px. */
const COLX = [40, 272, 504, 736];
const ROWS = [80, 288, 496];
const at = (c: number, r: number) => ({ x: COLX[c]!, y: ROWS[r]! });

/** A model step's review prompt (#561): the chat that asked built it; its verdict goes on the PR, the next step merges. */
export const REVIEW_PROMPT_V2 =
  'You review the pull request {{pr.url}} (branch {{pr.branch}}, head {{pr.head}}). CI is green. ' +
  'Check it the way the project says (its CLAUDE.md or AGENTS.md), then give your verdict with pr_validate: ok with the head sha you checked and merge: false ' +
  "(the workflow's next step merges it), or fail with the reason for the chat that built it. A review ends with one of the two on the head.";

/** The note « Back to the chat » sends (#561): the step that sent it back, and why. */
export const BACK_NOTE_V2 = '{{last.title}}: {{last.exit}} ({{last.summary}}).';

/** What a v2 Review keeps through « Reset to default » (#561): the review model and how PRs merge. */
export interface ReviewSetup {
  modelId: string | null;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  when: 'self' | 'accept' | null;
}

/**
 * The Review workflow of a new project (#561, Atlas v2, mockup section 4): six steps, no named agent. Its review is a
 * model step in a new chat « Review · PR N » under the chat that asked (decision 4a), and its merge says how: by itself
 * or after Master's Accept. Both start unpicked, so the workflow stays off until Master picks them (decision 3a).
 */
export function reviewGraphV2(setup: ReviewSetup = { modelId: null, when: null }): { nodes: WorkflowNodeInput[]; edges: WorkflowEdge[] } {
  const nodes: WorkflowNodeInput[] = [
    { id: 'trigger', kind: 'trigger', ...at(0, 0), config: { kind: 'task', event: 'review_requested', maxRunsPerHour: REVIEW_LOOP_GUARD } },
    { id: 'ci', kind: 'wait', ...at(1, 0), config: { title: 'CI finished on the PR', for: 'ciFinished', limitMin: REVIEW_CI_LIMIT_MIN } },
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
      // « In a new chat under the one that asked » (decision 4a): newTaskEachRun on a step in the run's thread.
      config: { title: 'Review the PR', modelId: setup.modelId, effort: setup.effort ?? null, prompt: REVIEW_PROMPT_V2, newTaskEachRun: true, inThread: true, verdict: true },
    },
    { id: 'merge', kind: 'action', ...at(1, 1), config: { do: 'mergePr', title: 'Merge the PR', when: setup.when } },
    { id: 'back', kind: 'action', ...at(2, 1), config: { do: 'tellChat', title: 'Back to the chat', note: BACK_NOTE_V2 } },
  ];
  const edges: WorkflowEdge[] = [
    { from: 'trigger', exit: 'start', to: 'ci' },
    { from: 'ci', exit: 'event', to: 'checks' },
    { from: 'ci', exit: 'timed out', to: 'back' },
    { from: 'checks', exit: 'yes', to: 'review' },
    { from: 'checks', exit: 'no', to: 'back' },
    { from: 'review', exit: 'approved', to: 'merge' },
    { from: 'review', exit: 'changes asked', to: 'back' },
    { from: 'merge', exit: 'refused', to: 'back' },
  ];
  return { nodes, edges };
}

/** The Inbox item of a project whose Review workflow was just made, with no agent chosen yet (#334, mockup 4c). */
export function noAgentItem(projectName: string, workflowId: string) {
  // #561 (decision 3a): the review model and how PRs merge, picked in the workflow, which stays off until then.
  return {
    kind: 'workflow.no_agent' as const,
    title: `Set up how ${projectName}'s PRs are reviewed`,
    body: 'Its Review workflow is off until you pick the review model and how PRs merge. Nothing is reviewed or merged until then.',
    link: { label: 'Open the Review workflow', hash: `#/workflows/${workflowId}/step/review` },
  };
}

/** The project's Review workflow: its id and whether it is on, or null (never made, or deleted). */
export function reviewWorkflowOf(db: Db, projectId: string): { id: string; enabled: boolean } | null {
  const r = db.prepare("SELECT id, enabled FROM workflows WHERE project_id = ? AND origin = 'review' ORDER BY created_at LIMIT 1").get(projectId) as
    | { id: string; enabled: number }
    | undefined;
  return r ? { id: r.id, enabled: !!r.enabled } : null;
}

/**
 * The default Review workflow's life around the generic workflow engine (#263): made once per project with a repo (off
 * until Master picks the review model and how PRs merge, #561 3a, with one Inbox item saying so), and « Turn it on ».
 */
export class ReviewFlow {
  private unsubscribe: (() => void) | undefined;
  private pending = false;
  private readonly now: () => Date;

  constructor(
    private db: Db,
    private bus: Bus,
    private workflows: Workflows,
    opts: { now?: () => Date } = {},
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  start(): void {
    this.stop();
    this.seed();
    this.unsubscribe = this.bus.on((e) => {
      if (e.type === 'project.updated') this.soon();
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private soon(): void {
    if (this.pending) return;
    this.pending = true;
    setImmediate(() => {
      this.pending = false;
      if (!this.unsubscribe) return;
      try {
        this.seed();
      } catch (e) {
        console.error('review workflow seed failed', e);
      }
    });
  }

  /**
   * Every active project with a repo that never had its Review workflow gets it (off), in one transaction with its
   * Inbox item. Once per project: one Master deletes is not made again.
   */
  seed(): string[] {
    const todo = this.db.prepare("SELECT id FROM projects WHERE status = 'active' AND repo IS NOT NULL AND repo != '' AND review_seeded = 0 ORDER BY created_at").all() as { id: string }[];
    const made: string[] = [];
    const told: Notification[] = [];
    for (const { id } of todo) {
      this.db.transaction(() => {
        const had = reviewWorkflowOf(this.db, id)?.id;
        const wf = had ?? this.workflows.createReview(id);
        this.db.prepare('UPDATE projects SET review_seeded = 1 WHERE id = ?').run(id);
        if (!had) told.push(insertNotification(this.db, noAgentItem(projectRow(this.db, id).name, wf), this.now()));
        made.push(wf);
      })();
    }
    for (const n of told) this.bus.emit({ type: 'notification.created', notification: n });
    return made;
  }

  /** « Turn it on »: the project's Review workflow on again, or made again from the default if deleted. */
  turnOn(projectId: string): Workflow {
    const p = projectRow(this.db, projectId);
    if (!p.repo) throw new InvalidError(`project ${p.name} has no GitHub repo: a Review workflow reviews a repo's pull requests (its project page)`);
    const w = reviewWorkflowOf(this.db, projectId);
    const id = w ? w.id : this.workflows.createReview(projectId);
    if (w && !w.enabled) this.workflows.update(id, { enabled: true });
    return this.workflows.get(id);
  }
}
