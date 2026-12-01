import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cardRef, type ContentBlock } from '@atlas/shared';
import { startEngine, type Engine } from './index.ts';
import { FakeProvider } from './providers/fake.ts';
import { eventually } from '../test/kit/index.ts';
import { AT_UPDATE, TRIAGE_LOOP_GUARD, TRIAGE_REPLY_LIMIT_MIN, TURNED_ON, triageGraph, triageWorkflowOf } from './triageFlow.ts';

/**
 * The default Triage workflow (#423, design #422): seeded once per project, the « Nothing triages it » state with one
 * Inbox item and Turn it on, a run for tasks already in Triage, Reset to default, and who it makes « the triager ».
 * The path itself (shape, failed → told once → wait, your answer → again): dispatcher.test.ts.
 */

let engine: Engine | undefined;
afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];

/** An engine whose agents always answer with a question (the task stays in Triage, the run waits for you). */
async function setup() {
  const fake = new FakeProvider(Array.from({ length: 40 }, () => text('Which page? Recommended: the landing page.')));
  engine = await startEngine({ memoryReview: false, sandbox: { enabled: false }, dbFile: ':memory:', dataDir: mkdtempSync(join(tmpdir(), 'atlas-')), port: 0, providers: () => fake, env: {} });
  return engine;
}
type E = Engine;
const triageOf = (e: E, projectId = 'atlas') => {
  const w = triageWorkflowOf(e.db, projectId);
  return w ? e.workflows.get(w.id) : null;
};
const inbox = (e: E, kind: string) => e.db.prepare('SELECT title, body, card_id, archived_at FROM notifications WHERE kind = ? ORDER BY id').all(kind) as { title: string; body: string; card_id: string | null; archived_at: string | null }[];
const runsOn = (e: E, cardId: string) => e.db.prepare("SELECT r.id FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id WHERE w.origin = 'triage' AND r.subject_card = ?").all(cardId);
const waitsForYou = (e: E, cardId: string) => eventually(() => /Your answer in the task: waiting/.test(e.kanban.get(cardId).waiting ?? ''), { what: 'the Triage run waits for your answer' });

describe('the default Triage workflow (#423)', () => {
  it('every project gets one, on, « default », with the approved steps; once only; a deleted one is not made again', async () => {
    const e = await setup();
    const w = triageOf(e)!;
    expect(w).toMatchObject({ name: 'Triage', enabled: true, origin: 'triage', projectId: 'atlas' });
    expect(w.nodes.map((n) => [n.id, n.kind, n.x, n.y])).toEqual(triageGraph('atlas', 'x').nodes.map((n) => [n.id, n.kind, n.x, n.y]));
    expect(w.edges).toEqual(triageGraph(null, 'x').edges);
    const cfg = (id: string) => w.nodes.find((n) => n.id === id)!.config as Record<string, unknown>;
    expect(cfg('trigger')).toMatchObject({ kind: 'task', event: 'created', status: ['triage'], maxRunsPerHour: TRIAGE_LOOP_GUARD });
    // The lead at seeding triages, in the task's thread, no verdict.
    expect(cfg('triage')).toMatchObject({ title: 'Triage the task', agentId: 'atlas', inThread: true, verdict: false });
    expect(cfg('triage').prompt).toMatch(/^Triage \{\{task\.ref\}\}, a raw idea from the user, into work agents can do/);
    expect(cfg('still')).toMatchObject({ title: 'Still in Triage?', tests: [{ field: 'task.status', op: 'is', value: 'triage' }] });
    expect(cfg('answer')).toMatchObject({ title: 'Your answer in the task', for: 'reply', limitMin: TRIAGE_REPLY_LIMIT_MIN });
    expect(cfg('failed')).toMatchObject({ do: 'notify', title: 'Tell you it failed' });
    // A second seed makes none; a new project gets its own, with its lead; one with no lead gets none in the step and an Inbox item.
    e.triageFlow.seed();
    expect(e.workflows.list().filter((x) => x.origin === 'triage')).toHaveLength(1);
    e.agents.create({ id: 'dina', modelId: e.agents.get('atlas').modelId });
    const d = e.projects.create({ name: 'Datinel', lead: 'dina' });
    await eventually(() => triageOf(e, d.id), { what: "Datinel's Triage workflow" });
    expect(triageOf(e, d.id)!.nodes.find((n) => n.id === 'triage')!.config).toMatchObject({ agentId: 'dina' });
    const n = e.projects.create({ name: 'Notes' });
    await eventually(() => triageOf(e, n.id), { what: "Notes' Triage workflow" });
    expect(triageOf(e, n.id)!.nodes.find((x) => x.id === 'triage')!.config).toMatchObject({ agentId: null });
    expect(inbox(e, 'workflow.no_agent').map((i) => i.title)).toContain("Choose who triages Notes's tasks");
    // Deleted by Master: not made again by itself.
    e.workflows.remove(triageOf(e, d.id)!.id);
    e.triageFlow.seed();
    expect(triageOf(e, d.id)).toBe(null);
  });

  it('a task already in Triage at the update gets a run; its agent shapes it in the thread', async () => {
    const e = await setup();
    e.workflows.remove(triageOf(e)!.id);
    const c = e.kanban.create({ title: 'old idea' }, 'user');
    expect(c.status).toBe('triage');
    await eventually(() => !e.db.prepare('SELECT 1 FROM workflow_events').get(), { what: 'its « created » event consumed' });
    // The update: the project was never seeded.
    e.db.prepare("UPDATE projects SET triage_seeded = 0 WHERE id = 'atlas'").run();
    e.triageFlow.seed();
    await waitsForYou(e, c.id);
    expect(runsOn(e, c.id)).toHaveLength(1);
    const run = e.workflows.runs(triageOf(e)!.id)[0]!;
    expect(e.workflows.run(run.id).steps![0]!.summary).toContain(AT_UPDATE);
    expect(e.kanban.messages(c.id).some((m) => m.author === 'atlas')).toBe(true);
    expect(e.kanban.get(c.id)).toMatchObject({ status: 'triage', triageOff: null });
  });

  it('Triage off: nothing triages it (the card line, one Inbox item); no fallback to the lead; Turn it on starts its run', async () => {
    const e = await setup();
    const w = triageOf(e)!;
    e.workflows.update(w.id, { enabled: false });
    const c = e.kanban.create({ title: 'idea' }, 'user');
    expect(e.kanban.get(c.id).triageOff).toEqual({ projectId: 'atlas', projectName: 'Atlas', workflowId: w.id });
    expect(e.kanban.get(c.id).waiting).toBe('nothing triages it: Triage is off');
    await eventually(() => inbox(e, 'triage.off').length === 1, { what: 'the Inbox item' });
    e.triageFlow.check();
    e.triageFlow.check();
    expect(inbox(e, 'triage.off')).toEqual([expect.objectContaining({ title: "Nothing triages it: Atlas's Triage workflow is off", card_id: c.id, archived_at: null })]);
    await new Promise((r) => setTimeout(r, 50));
    expect(e.runner.runs(c.id)).toEqual([]); // the lead is not woken
    await expect(e.dispatcher.retry(c.id)).rejects.toThrow(/Turn it on first/);

    e.triageFlow.turnOn('atlas');
    await waitsForYou(e, c.id);
    expect(e.workflows.run(e.workflows.runs(w.id)[0]!.id).steps![0]!.summary).toContain(TURNED_ON);
    expect(e.kanban.get(c.id).triageOff).toBe(null);
    expect(inbox(e, 'triage.off')[0]!.archived_at).not.toBe(null);

    // A task that leaves Triage by hand while off: its item leaves the Inbox.
    e.workflows.update(w.id, { enabled: false });
    const d = e.kanban.create({ title: 'another' }, 'user');
    await eventually(() => inbox(e, 'triage.off').some((i) => i.card_id === d.id), { what: "d's Inbox item" });
    e.kanban.update(d.id, { status: 'ready', assignee: 'atlas' }, 'user');
    await eventually(() => inbox(e, 'triage.off').find((i) => i.card_id === d.id)!.archived_at, { what: 'the item archived' });
  });

  it('Triage deleted: the same state; Turn it on makes it again from the default; a task created in Ready skips it', async () => {
    const e = await setup();
    const w = triageOf(e)!;
    e.workflows.remove(w.id);
    const c = e.kanban.create({ title: 'idea' }, 'user');
    expect(e.kanban.get(c.id).triageOff).toMatchObject({ workflowId: null });
    await eventually(() => inbox(e, 'triage.off').length === 1, { what: 'the Inbox item' });
    expect(inbox(e, 'triage.off')[0]!.body).toContain('it was deleted: Turn it on makes it again');
    const again = e.triageFlow.turnOn('atlas');
    expect(again.id).not.toBe(w.id);
    expect(again).toMatchObject({ origin: 'triage', enabled: true });
    await waitsForYou(e, c.id);
    const r = e.kanban.create({ title: 'clear work', status: 'ready', assignee: 'atlas' }, 'user');
    await eventually(() => e.kanban.get(r.id).status === 'done' || e.runner.runs(r.id).length > 0, { what: 'its work run' });
    expect(runsOn(e, r.id)).toEqual([]);
  });

  it('Reset to default brings the steps back and keeps the agent chosen; the triager badge and delete refusal follow the workflow', async () => {
    const e = await setup();
    const w = triageOf(e)!;
    e.agents.create({ id: 'paris', modelId: e.agents.get('atlas').modelId });
    const g = triageGraph('paris', 'the user');
    // Master picks paris and removes the notify step.
    e.workflows.saveGraph(w.id, { revision: w.revision, nodes: g.nodes.filter((n) => n.id !== 'failed'), edges: g.edges.filter((x) => x.from !== 'failed' && x.to !== 'failed') }, 'user');
    expect(e.workflows.get(w.id).nodes).toHaveLength(4);
    const back = e.workflows.resetReview(w.id);
    expect(back.nodes.map((n) => n.id)).toEqual(['trigger', 'triage', 'still', 'failed', 'answer']);
    expect(back.nodes.find((n) => n.id === 'triage')!.config).toMatchObject({ agentId: 'paris' });
    // paris triages in Triage (Atlas): deleting paris is refused, with where to change it.
    expect(() => e.agents.remove('paris')).toThrow('@paris triages in Triage (Atlas): choose another agent there first.');
    e.workflows.update(w.id, { enabled: false });
    e.agents.remove('paris'); // an off Triage doesn't hold it
  });

  it('a task created in Triage starts the workflow; the reply exit goes back to the agent with your answer', async () => {
    const e = await setup();
    const c = e.kanban.create({ title: 'raw' }, 'user');
    await waitsForYou(e, c.id);
    expect(e.kanban.messages(c.id)[0]!.content[0]).toMatchObject({ text: expect.stringContaining(`Triage ${cardRef(e.kanban.get(c.id))}, a raw idea`) });
    const before = e.runner.runs(c.id).length;
    e.kanban.appendMessage(c.id, 'user', 'user', text('the landing page'));
    e.dispatcher.onUserMessage(c.id);
    await eventually(() => e.runner.runs(c.id).length > before && e.runner.runs(c.id).every((r) => r.status !== 'running'), { what: 'the agent again' });
    await waitsForYou(e, c.id);
    const steps = e.workflows.run(e.workflows.runs(triageOf(e)!.id)[0]!.id).steps!;
    expect(steps.map((s) => s.nodeId)).toEqual(['trigger', 'triage', 'still', 'answer', 'triage', 'still', 'answer']);
    expect(steps[3]!.summary).toContain('you wrote: the landing page');
  });
});
