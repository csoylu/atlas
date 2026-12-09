import { describe, expect, it } from 'vitest';
import { eventually } from '../test/kit/index.ts';
import { HEAD, URL, atStep, byAgent, card, fakeGitHub, inbox, lastRun, setupReview as setup, startReview, text, type E } from '../test/reviewKit.ts';
import { REVIEW_LOOP_GUARD, reviewGraphV2, reviewWorkflowOf } from './reviewFlow.ts';
import { validate } from '../../../scripts/pr/validate.mjs';

/**
 * The default Review workflow's life (#263, #561): made per project with a repo, off until Master picks the review
 * model and how PRs merge, « Reset to default », Turn it on after a delete, the loop guard, and Master's terminal (a
 * merge outside the workflow). The path itself and its negative exits: prs.test.ts, chatReview.test.ts.
 */

const reviewOf = (e: E, projectId = 'atlas') => {
  const w = reviewWorkflowOf(e.db, projectId);
  return w ? e.workflows.get(w.id) : null;
};
const layout = (e: E, id: string) => e.workflows.get(id).nodes.map((n) => [n.id, n.kind, n.x, n.y]);
/** Master sets up a v2 Review (#561): the review model and how PRs merge, then turns it on. */
const setUp = (e: E, id: string, when: 'self' | 'accept' = 'self') => {
  const w = e.workflows.get(id);
  const nodes = w.nodes.map((n) => (n.id === 'review' ? { ...n, config: { ...n.config, modelId: 'sonnet' } } : n.id === 'merge' ? { ...n, config: { ...n.config, when } } : n)) as typeof w.nodes;
  e.workflows.saveGraph(id, { revision: w.revision, nodes, edges: w.edges }, 'user');
  return e.workflows.update(id, { enabled: true });
};

describe('the default Review workflow (#263)', () => {
  it('every project with a repo gets one, off until set up (#561, 3a), « default », with the approved steps and layout; once only', async () => {
    const { e } = await setup({ review: false });
    expect(reviewOf(e)).toBe(null);
    const notes = e.projects.create({ name: 'Notes' });
    startReview(e);
    const w = reviewOf(e)!;
    expect(w).toMatchObject({ name: 'Review', enabled: false, origin: 'review', projectId: 'atlas', setup: 'Off until you pick the review model and how PRs merge.' });
    // Six steps on two rows (#561, mockup section 4): no named agent anywhere.
    expect(layout(e, w.id)).toEqual([
      ['trigger', 'trigger', 40, 80],
      ['ci', 'wait', 272, 80],
      ['checks', 'condition', 504, 80],
      ['review', 'agent', 40, 288],
      ['merge', 'action', 272, 288],
      ['back', 'action', 504, 288],
    ]);
    const cfg = (id: string) => w.nodes.find((n) => n.id === id)!.config as Record<string, unknown>;
    expect(cfg('review')).toMatchObject({ title: 'Review the PR', modelId: null, verdict: true, inThread: true });
    expect(cfg('merge')).toMatchObject({ do: 'mergePr', when: null });
    expect(cfg('back')).toMatchObject({ title: 'Back to the chat' });
    expect(inbox(e, 'workflow.no_agent')).toEqual([expect.objectContaining({ title: "Set up how Atlas's PRs are reviewed" })]);
    expect(w.edges).toEqual(reviewGraphV2().edges);
    // It can't be turned on until both are picked; then it can.
    expect(() => e.workflows.update(w.id, { enabled: true })).toThrow(/off until you pick the review model and how PRs merge/);
    const half = e.workflows.get(w.id);
    e.workflows.saveGraph(w.id, { revision: half.revision, nodes: half.nodes.map((n) => (n.id === 'merge' ? { ...n, config: { ...n.config, when: 'accept' } } : n)) as typeof half.nodes, edges: half.edges }, 'user');
    expect(e.workflows.get(w.id).setup).toBe('Off until you pick the review model.');
    expect(() => e.workflows.update(w.id, { enabled: true })).toThrow(/review model/);
    expect(setUp(e, w.id, 'accept')).toMatchObject({ enabled: true, setup: null });
    // On, it can't be saved back to « not picked ».
    const on = e.workflows.get(w.id);
    expect(() => e.workflows.saveGraph(w.id, { revision: on.revision, nodes: on.nodes.map((n) => (n.id === 'merge' ? { ...n, config: { ...n.config, when: null } } : n)) as typeof on.nodes, edges: on.edges }, 'user')).toThrow(/Turn it off first/);
    // « Reset to default » keeps the picks.
    const reset = e.workflows.resetReview(w.id);
    expect(reset.nodes.find((n) => n.id === 'merge')!.config).toMatchObject({ when: 'accept' });
    expect(reset.nodes.find((n) => n.id === 'review')!.config).toMatchObject({ modelId: 'sonnet' });
    expect(w.nodes.find((n) => n.id === 'trigger')!.config).toMatchObject({ kind: 'task', event: 'review_requested', maxRunsPerHour: REVIEW_LOOP_GUARD });
    expect(w.nodes.find((n) => n.id === 'ci')!.config).toMatchObject({ for: 'ciFinished', limitMin: 120 });
    // No repo, no Review workflow; a second start makes no second one.
    expect(reviewOf(e, notes.id)).toBe(null);
    e.reviewFlow.seed();
    expect(e.workflows.list().filter((x) => x.origin === 'review')).toHaveLength(1);
    // A project that gets a repo gets its own.
    e.projects.update(notes.id, { repo: 'csoylu/notes' });
    await eventually(() => reviewOf(e, notes.id), { what: "Notes' Review workflow" });
    // Deleted by Master: not made again by itself.
    e.workflows.remove(reviewOf(e, notes.id)!.id);
    e.reviewFlow.seed();
    expect(reviewOf(e, notes.id)).toBe(null);
  });

  it('deleted: Turn it on makes it again from the default, off until set up; a project without a repo has none', async () => {
    const { e } = await setup();
    const w = reviewOf(e)!;
    e.workflows.remove(w.id);
    const again = e.reviewFlow.turnOn('atlas');
    expect(again.id).not.toBe(w.id);
    expect(again).toMatchObject({ enabled: false, setup: expect.stringContaining('Off until') });
    expect(layout(e, again.id)).toEqual(reviewGraphV2().nodes.map((n) => [n.id, n.kind, n.x, n.y]));
    expect(() => e.reviewFlow.turnOn('atlas')).toThrow(/off until you pick/);
    expect(setUp(e, again.id)).toMatchObject({ enabled: true });
    const n = e.projects.create({ name: 'Notes' });
    expect(() => e.reviewFlow.turnOn(n.id)).toThrow(/has no GitHub repo/);
  });

  it("the loop guard turns the project's review off and the Inbox says so", async () => {
    const { e } = await setup();
    const w = reviewOf(e)!;
    const c = await card(e);
    // Ten runs on this chat in the last hour already.
    const at = new Date().toISOString();
    for (let i = 1; i <= REVIEW_LOOP_GUARD; i++)
      e.db
        .prepare("INSERT INTO workflow_runs (id, workflow_id, number, state, trigger, reason, started_at, ended_at, subject_card, event) VALUES (?, ?, ?, 'done', 'task', 'x', ?, ?, ?, 'review_requested')")
        .run(`wr_old${i}`, w.id, i, at, at, c.id);
    e.kanban.linkChatPrs(c.id, [URL], 'eleventh');
    await eventually(() => !e.workflows.get(w.id).enabled, { what: 'the loop guard' });
    expect(e.workflows.get(w.id).lastError).toMatch(/^loop guard: 10 runs on .+ in the last hour \(at most 10\)/);
    expect(inbox(e, 'workflow.stopped')).toEqual([expect.objectContaining({ title: expect.stringContaining('Review') })]);
  });
});

describe("Master's terminal (validate.mjs --as master --merge)", () => {
  it('merges with a stuck run: the run stops, merged on GitHub outside the workflow', async () => {
    const gh = fakeGitHub();
    const { e } = await setup({ gh, script: byAgent([text('no verdict'), text('still none')]) });
    const gate = { verdict: 'success' as const, sha: HEAD, as: 'master', reason: 'by hand', merge: true, base: null, repo: 'csoylu/atlas', ciJob: 'test' };
    const b = await card(e);
    e.kanban.linkChatPrs(b.id, [URL], 'y');
    await atStep(e, b.id, 'ci');
    gh.pr.ci = 'success';
    await e.prs.poll();
    await eventually(() => lastRun(e, b.id)?.steps?.find((s) => s.nodeId === 'review' && s.couldntRun) ?? null, { timeout: 10_000, what: 'the review step stuck' });
    await validate({ ...gate, pr: 41 }, gh.gh);
    await e.prs.poll();
    await eventually(() => lastRun(e, b.id)?.state === 'stopped', { what: 'the run stopped' });
    expect(lastRun(e, b.id)).toMatchObject({ reason: expect.stringContaining('merged on GitHub outside the workflow') });
  });
});
