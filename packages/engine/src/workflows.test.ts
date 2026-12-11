import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock, CreateWorkflow, WorkflowNodeInput } from '@atlas/shared';
import { startEngine, type Engine } from './index.ts';
import { FakeProvider } from './providers/fake.ts';
import type { ModelRequest } from './providers/types.ts';
import { upcoming, Workflows } from './workflows.ts';
import { eventually, launch, testChat } from '../test/kit/index.ts';
import { runTeamTool } from './teamTools.ts';

let engines: Engine[] = [];
afterEach(async () => {
  for (const e of engines) await e.stop().catch(() => {});
  engines = [];
});

/** An engine and a Workflows on a controllable clock (no runner: its model steps stay running). */
async function setup(start = '2026-11-10T07:00:00Z', dbFile = ':memory:') {
  const engine = await startEngine({ dbFile, dataDir: mkdtempSync(join(tmpdir(), 'atlas-')), port: 0, dispatch: false, providers: () => new FakeProvider([]), env: {} });
  engines.push(engine);
  if (!engine.db.prepare("SELECT 1 FROM projects WHERE id = 'notes'").get()) engine.projects.create({ name: 'Notes', repo: null });
  const clock = { now: new Date(start) };
  const wf = new Workflows(engine.db, engine.bus, engine.kanban, () => clock.now);
  return { engine, wf, clock, at: (iso: string) => (clock.now = new Date(iso)) };
}

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const first = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content ?? '');
/** A real engine whose model answers from what the last message says. */
async function live(route: (req: ModelRequest) => ContentBlock[]) {
  const t = await launch({ script: Array.from({ length: 200 }, () => route) });
  if (!t.engine.db.prepare("SELECT 1 FROM projects WHERE id = 'notes'").get()) t.engine.projects.create({ name: 'Notes', repo: null });
  return t;
}
const ended = (e: Engine, runId: string) =>
  eventually(
    () => {
      const r = e.workflows.run(runId);
      return r.state !== 'running' && r.state !== 'waiting' ? r : null;
    },
    { timeout: 10_000, what: `run ${runId} to end` },
  );

const paris9 = { kind: 'time' as const, repeat: 'cron' as const, cron: '0 9 * * 1-5', timezone: 'Europe/Paris' };
const trigger = (config: object = paris9): WorkflowNodeInput => ({ id: 'trigger', kind: 'trigger', x: 0, y: 0, config: config as never });
const step = (id: string, prompt: string, more: object = {}): WorkflowNodeInput => ({ id, kind: 'agent', x: 0, y: 0, config: { title: id, modelId: 'sonnet', prompt, ...more } });
const edge = (from: string, exit: string, to: string) => ({ from, exit, to });
const flow = (name: string, nodes: WorkflowNodeInput[], edges: { from: string; exit: string; to: string }[]): CreateWorkflow => ({ name, projectId: 'notes', nodes, edges });

describe('workflows (#170, design §9), with model steps (#561, #562)', () => {
  it('computes cron times in the trigger time zone', () => {
    expect(upcoming({ kind: 'cron', cron: '0 9 * * 1-5', at: null, timezone: 'Europe/Paris' }, new Date('2026-11-14T10:00:00Z'), 2)).toEqual(['2026-11-16T08:00:00.000Z', '2026-11-17T08:00:00.000Z']);
  });

  it('refuses invalid graphs with the reason', async () => {
    const { wf } = await setup();
    const base = flow('x', [trigger(), step('a', 'go')], [edge('trigger', 'start', 'a')]);
    expect(() => wf.create({ ...base, nodes: [step('a', 'go')], edges: [] }, 'user')).toThrow(/needs a trigger/);
    expect(() => wf.create({ ...base, nodes: [...base.nodes, { ...trigger(), id: 't2' }] }, 'user')).toThrow(/exactly one trigger/);
    expect(() => wf.create({ ...base, edges: [edge('trigger', 'start', 'ghost')] }, 'user')).toThrow(/goes to step ghost, which does not exist/);
    expect(() => wf.create({ ...base, edges: [edge('a', 'yes', 'a')] }, 'user')).toThrow(/has no exit « yes »/);
    expect(() => wf.create({ ...base, edges: [edge('trigger', 'start', 'a'), edge('trigger', 'start', 'a')] }, 'user')).toThrow(/linked twice/);
    expect(() => wf.create({ ...base, nodes: [trigger({ ...paris9, cron: '61 * * * *' }), step('a', 'go')] }, 'user')).toThrow(/cron "61/);
    expect(() => wf.create({ ...base, nodes: [trigger({ ...paris9, timezone: 'Mars/Olympus' }), step('a', 'go')] }, 'user')).toThrow(/unknown time zone/);
    expect(() => wf.create({ ...base, nodes: [trigger({ kind: 'time', repeat: 'at', at: '2026-11-01T09:00:00Z', timezone: 'Europe/Paris' }), step('a', 'go')] }, 'user')).toThrow(/in the past/);
  });

  it('morning summary (time trigger → model step), end to end with the fake model: fires when due, the chat answers, the run is done', { timeout: 20_000 }, async () => {
    const t = await live(() => text('3 new funding rounds'));
    const e = t.engine;
    const w = e.workflows.create(flow('Morning summary', [trigger(), step('sum', 'Summarise the night: {{run.id}}', { newTaskEachRun: true })], [edge('trigger', 'start', 'sum')]), 'user');
    // Due now: the engine's own clock fires it at its next tick (as after a night with Atlas off).
    e.db.prepare("UPDATE workflows SET next_run_at = '2026-01-01T08:00:00.000Z' WHERE id = ?").run(w.id);
    e.workflows.tick();
    const run = e.workflows.runs(w.id)[0]!;
    const done = await ended(e, run.id);
    expect(done.state).toBe('done');
    expect(done.steps!.map((s) => [s.nodeId, s.state, s.exit, s.summary])).toEqual([
      ['trigger', 'done', 'start', expect.stringContaining('Atlas was not running then')],
      ['sum', 'done', 'done', '3 new funding rounds'],
    ]);
    const chat = e.kanban.get(done.steps![1]!.cardId!);
    expect(chat).toMatchObject({ projectId: 'notes', modelId: 'sonnet', runChat: true, createdBy: `workflow:${w.id}` });
    expect(JSON.stringify(e.kanban.messages(chat.id)[0]!.content)).toContain(`Summarise the night: ${run.id}`);
    expect(e.workflows.get(w.id).nextRunAt! > new Date().toISOString()).toBe(true);
  });

  it('a summary condition, an approval, prompt variables of the previous step; unwired exits end the run', async () => {
    const t = await live((req) => text(first(req).includes('ALERT please') ? 'ALERT: disk full' : 'all quiet'));
    const e = t.engine;
    const w = e.workflows.create(
      flow(
        'Check',
        [
          trigger({ kind: 'manual' }),
          step('a', 'check {{run.id}}'),
          { id: 'c', kind: 'condition', x: 0, y: 0, config: { test: 'summaryContains', text: 'ALERT' } },
          { id: 'ok', kind: 'approval', x: 0, y: 0, config: { question: 'Page someone about: {{previous.summary}}?' } },
        ],
        [edge('trigger', 'start', 'a'), edge('a', 'done', 'c'), edge('c', 'yes', 'ok')],
      ),
      'user',
    );
    let r = await ended(e, e.workflows.runNow(w.id).id);
    expect(r).toMatchObject({ state: 'done', reason: expect.stringContaining('(no)') });

    // The step's prompt changed: ALERT → the approval, with the step's answer in its question.
    const g = e.workflows.get(w.id);
    e.workflows.saveGraph(w.id, { revision: g.revision, nodes: g.nodes.map((n) => (n.id === 'a' && n.kind === 'agent' ? { ...n, config: { ...n.config, prompt: 'ALERT please' } } : n)), edges: g.edges });
    const run = e.workflows.runNow(w.id);
    await eventually(() => e.workflows.needs().find((n) => n.kind === 'approval') ?? null, { timeout: 10_000, what: 'the approval' });
    expect(e.workflows.needs()).toEqual([expect.objectContaining({ kind: 'approval', text: 'Page someone about: ALERT: disk full?' })]);
    // Only approve or reject (#561): anything else is refused, and the run still waits.
    expect(() => e.workflows.answer(run.id, { answer: 'maybe' } as never)).toThrow();
    e.workflows.answer(run.id, { answer: 'reject' });
    r = e.workflows.run(run.id);
    expect(r).toMatchObject({ state: 'failed', reason: expect.stringMatching(/rejected: rejected by you \(nothing is linked to « rejected »\)$/) });
    expect(e.workflows.needs()).toEqual([expect.objectContaining({ kind: 'failed', runId: run.id })]);
    e.workflows.dismiss(run.id);
    expect(e.workflows.needs()).toEqual([]);
    expect(e.workflows.get(w.id).recentRuns).toEqual(['done', 'failed']);
  });

  it("a model step whose chat's run fails takes « failed »; unwired, the run fails with the reason", async () => {
    const t = await live(() => {
      throw new Error('the model is down');
    });
    const e = t.engine;
    const w = e.workflows.create(flow('Check', [trigger({ kind: 'manual' }), step('a', 'check')], [edge('trigger', 'start', 'a')]), 'user');
    const r = await ended(e, e.workflows.runNow(w.id).id);
    expect(r.state).toBe('failed');
    expect(r.steps!.at(-1)).toMatchObject({ nodeId: 'a', exit: 'failed', summary: expect.stringContaining("the chat's run failed") });
    expect(r.reason).toContain('(nothing is linked to « failed »)');
  });

  it('a trigger firing while a run is going is skipped (and listed); stop ends the step', async () => {
    const { wf, at } = await setup();
    const w = wf.create(flow('Hourly', [trigger({ ...paris9, cron: '0 * * * *' }), step('a', 'go', { newTaskEachRun: true })], [edge('trigger', 'start', 'a')]), 'user');
    at('2026-11-10T08:00:10Z');
    wf.tick();
    at('2026-11-10T09:00:10Z');
    wf.tick();
    const manual = wf.runNow(w.id);
    expect(manual).toMatchObject({ state: 'skipped', trigger: 'manual', reason: 'skipped: run 1 was still going' });
    expect(wf.runs(w.id).map((r) => [r.number, r.state])).toEqual([
      [3, 'skipped'],
      [2, 'skipped'],
      [1, 'running'],
    ]);
    // Lists show the run that is going (with its step), not the skipped firings after it.
    expect(wf.get(w.id).lastRun).toMatchObject({ number: 1, state: 'running', steps: [{ nodeId: 'trigger', state: 'done' }, { nodeId: 'a', state: 'running' }] });
    const stopped = wf.stopRun(wf.runs(w.id)[2]!.id);
    expect(stopped).toMatchObject({ state: 'stopped', reason: 'stopped by you' });
    expect(stopped.steps!.at(-1)).toMatchObject({ state: 'stopped' });
    expect(() => wf.stopRun(stopped.id)).toThrow(/already ended/);
    wf.tick();
    expect(wf.run(stopped.id).state).toBe('stopped');
  });

  it('after downtime, a missed time trigger fires once, and a one-shot fires once then turns off', async () => {
    const { engine, wf, at } = await setup();
    const hourly = wf.create(flow('Hourly', [trigger({ ...paris9, cron: '0 * * * *' }), step('a', 'go', { newTaskEachRun: true })], [edge('trigger', 'start', 'a')]), 'user');
    const once = wf.createOneStep({ modelId: 'sonnet', kind: 'at', at: '2026-11-10T12:30:00+01:00', prompt: 'Renew the domain', createCard: true, projectId: 'notes' }, 'user');
    at('2026-11-10T13:20:00Z'); // 6 hourly slots missed
    wf.tick();
    expect(wf.runs(hourly.id)).toHaveLength(1);
    expect(wf.get(hourly.id).nextRunAt).toBe('2026-11-10T14:00:00.000Z');
    expect(wf.get(once.id)).toMatchObject({ enabled: false, nextRunAt: null });
    const titles = engine.db.prepare('SELECT c.title FROM workflow_chats k JOIN cards c ON c.id = k.chat_id ORDER BY c.title').pluck().all();
    expect(titles).toEqual(['Renew the domain · Tue 10 Nov', 'a · Tue 10 Nov']);
  });

  it('restart in the middle of a run: the run carries on from its stored step, and no slot fires twice', async () => {
    const dbFile = join(mkdtempSync(join(tmpdir(), 'atlas-')), 'w.db');
    const first = await setup('2026-11-10T07:00:00Z', dbFile);
    const w = first.wf.create(flow('Two', [trigger({ kind: 'manual' }), { id: 'ask', kind: 'approval', x: 0, y: 0, config: { question: 'Go?' } }, step('b', 'go')], [edge('trigger', 'start', 'ask'), edge('ask', 'approved', 'b')]), 'user');
    const run = first.wf.runNow(w.id);
    // A time trigger: claim and run are one transaction, so a restart right after doesn't fire the slot again.
    const t = first.wf.createOneStep({ modelId: 'sonnet', kind: 'cron', cron: '0 9 * * 1-5', timezone: 'Europe/Paris', prompt: 'daily', createCard: true, projectId: 'notes' }, 'user');
    first.at('2026-11-10T08:00:01Z');
    first.wf.tick();
    await first.engine.stop();
    engines = [];

    const second = await setup('2026-11-10T08:00:02Z', dbFile);
    second.wf.tick();
    expect(second.wf.run(run.id)).toMatchObject({ state: 'waiting' });
    second.wf.answer(run.id, { answer: 'approve' });
    expect(second.wf.run(run.id).steps!.map((s) => `${s.nodeId}:${s.state}`)).toEqual(['trigger:done', 'ask:done', 'b:running']);
    expect(second.wf.runs(t.id)).toHaveLength(1);
    expect(second.wf.get(t.id).nextRunAt).toBe('2026-11-11T08:00:00.000Z');
  });

  it('a missing step fails with the reason; saving a stale revision is refused', async () => {
    const { engine, wf } = await setup();
    const w = wf.create(flow('Temp', [trigger({ kind: 'manual' }), step('a', 'go')], [edge('trigger', 'start', 'a')]), 'user');
    const g = wf.get(w.id);
    const saved = wf.saveGraph(w.id, { revision: g.revision, nodes: [trigger({ kind: 'manual' }), step('a', 'again')], edges: [edge('trigger', 'start', 'a')] });
    expect(saved.revision).toBe(g.revision + 1);
    expect(() => wf.saveGraph(w.id, { revision: g.revision, nodes: saved.nodes, edges: saved.edges })).toThrow(/was saved since you opened it/);
    // A graph broken under the engine's feet (edge to a step that's gone) fails the run, it doesn't crash the tick.
    engine.db.prepare("DELETE FROM workflow_nodes WHERE workflow_id = ? AND id = 'a'").run(w.id);
    expect(wf.runNow(w.id)).toMatchObject({ state: 'failed', reason: 'exit « start » of « Trigger » goes to step a, which does not exist' });
  });

  it('on/off, rename, run now while off, delete stops the open run; events after commit', async () => {
    const { engine, wf } = await setup();
    const seen: string[] = [];
    engine.bus.on((e) => e.type.startsWith('workflow.') && seen.push(e.type));
    const w = wf.createOneStep({ modelId: 'sonnet', kind: 'cron', cron: '0 9 * * 1-5', timezone: 'Europe/Paris', prompt: 'Morning summary', projectId: 'notes' }, 'user');
    expect(wf.update(w.id, { enabled: false })).toMatchObject({ enabled: false, nextRunAt: null });
    expect(wf.update(w.id, { name: 'Morning' }).name).toBe('Morning');
    const r = wf.runNow(w.id);
    expect(r.state).toBe('running');
    expect(wf.update(w.id, { enabled: true }).nextRunAt).toBe('2026-11-10T08:00:00.000Z');
    wf.remove(w.id);
    expect(() => wf.get(w.id)).toThrow(/not found/);
    expect(engine.db.prepare('SELECT COUNT(*) AS n FROM workflow_runs').get()).toEqual({ n: 0 });
    expect(seen).toContain('workflow.updated');
    expect(seen).toContain('workflow.run');
    expect(seen.at(-1)).toBe('workflow.deleted');
  });

  it('chats keep the schedule_* tools: they create, list and delete one-step workflows of their project', async () => {
    const t = await launch();
    const chat = await testChat(t.engine, { project: 'home', title: 'the chat the tools are called from' });
    t.engine.db.prepare("UPDATE cards SET model_id = 'opus' WHERE id = ?").run(chat.id);
    const ctx = { kanban: t.engine.kanban, memories: t.engine.memories, workflows: t.engine.workflows, cardId: chat.id };
    const made = runTeamTool('schedule_create', { prompt: 'Check the backups', cron: '0 3 * * *', timezone: 'Europe/Paris' }, ctx);
    expect(made).toMatchObject({ isError: false, output: expect.stringMatching(/^scheduled wf_\w+ "Check the backups" on opus: cron "0 3 \* \* \*" \(Europe\/Paris\), first run \S+$/) });
    expect(runTeamTool('schedule_create', { prompt: 'x' }, ctx)).toMatchObject({ isError: true, output: 'give exactly one of cron or at' });
    const w = t.engine.workflows.list({ project: 'home' })[0]!;
    expect(w.projectId).toBe('home');
    expect(runTeamTool('schedule_list', {}, ctx).output).toMatch(new RegExp(`^${w.id} "Check the backups": cron "0 3 \\* \\* \\*" \\(Europe/Paris\\) · model opus · next \\S+ · one chat that keeps its history$`));
    const multi = t.engine.workflows.create({ name: 'Build and ship', projectId: 'home', nodes: [trigger({ kind: 'manual' }), step('a', 'build'), step('b', 'ship')], edges: [edge('trigger', 'start', 'a'), edge('a', 'done', 'b')] }, 'user');
    expect(runTeamTool('schedule_list', {}, ctx).output).toContain(`${multi.id} "Build and ship": by hand only · no next run · workflow of 2 steps (edit it in Workflows, not with these tools)`);
    expect(runTeamTool('schedule_delete', { id: multi.id }, ctx)).toMatchObject({ isError: true, output: expect.stringContaining('several steps') });
    expect(runTeamTool('schedule_delete', { id: w.id }, ctx).output).toBe(`schedule ${w.id} deleted`);
  });

  it('the engine stops its trigger clock on stop', async () => {
    const engine = await startEngine({ dbFile: ':memory:', dataDir: mkdtempSync(join(tmpdir(), 'atlas-')), port: 0, providers: () => new FakeProvider([]), env: {} });
    await engine.stop();
    expect(engine.workflows['timer']).toBeUndefined();
  });
});
