import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CardPr, ContentBlock, CreateWorkflow, WorkflowNodeInput } from '@atlas/shared';
import type { Engine } from './index.ts';
import type { ModelRequest } from './providers/types.ts';
import { prEvents, type GhPr } from './prs.ts';
import { recordPrEvent } from './workflowEvents.ts';
import { eventually, fakeClone, launch, testChat } from '../test/kit/index.ts';

/**
 * Workflow event triggers (#258) in Atlas v2 (#562): « When a chat asks for review » (pr_link) and the PR events of a
 * linked PR. Each test runs a real engine whose model answers with the last line it was given.
 */
let engines: Engine[] = [];
afterEach(async () => {
  for (const e of engines) await e.stop().catch(() => {});
  engines = [];
});

const echo = (req: ModelRequest): ContentBlock[] => {
  const s = JSON.stringify(req.messages.at(-1)?.content ?? '');
  return [{ type: 'text', text: 'seen: ' + (s.match(/STEP\[([^\]]*)\]/)?.[1] ?? '?') }];
};
async function setup(o: { dbFile?: string; dataDir?: string } = {}) {
  const t = await launch({ script: Array.from({ length: 300 }, () => echo), projects: { clone: fakeClone }, ...(o.dbFile ? { dbFile: o.dbFile, dataDir: o.dataDir } : {}) });
  engines.push(t.engine);
  return t.engine;
}

const URL = 'https://github.com/csoylu/atlas/pull/41';
const trigger = (config: object): WorkflowNodeInput => ({ id: 'trigger', kind: 'trigger', x: 0, y: 0, config: config as never });
const step = (id: string, prompt: string, more: object = {}): WorkflowNodeInput => ({ id, kind: 'agent', x: 0, y: 0, config: { title: id, modelId: 'sonnet', prompt, newTaskEachRun: true, ...more } });
const edge = (from: string, exit: string, to: string) => ({ from, exit, to });
const onReview = (prompt = 'STEP[{{chat.title}} asked: {{event.text}}]', more: Partial<CreateWorkflow> = {}): CreateWorkflow => ({
  name: 'On review',
  projectId: 'atlas',
  nodes: [trigger({ kind: 'task', event: 'review_requested' }), step('look', prompt)],
  edges: [edge('trigger', 'start', 'look')],
  ...more,
});
const events = (e: Engine) => (e.db.prepare('SELECT COUNT(*) AS n FROM workflow_events').get() as { n: number }).n;
const ended = (e: Engine, runId: string) =>
  eventually(
    () => {
      const r = e.workflows.run(runId);
      return r.state !== 'running' && r.state !== 'waiting' ? r : null;
    },
    { timeout: 10_000, what: `run ${runId} to end` },
  );
const runsOf = (e: Engine, workflowId: string) => e.workflows.runs(workflowId).filter((r) => r.state !== 'skipped');

describe('workflow chat and PR events (#258, #562)', () => {
  it('« When a chat asks for review » fires once with the chat in its context; off, no event is written', async () => {
    const e = await setup();
    const w = e.workflows.create(onReview(), 'user');
    const c = await testChat(e, { project: 'atlas', title: 'Ship the thing' });
    e.kanban.linkChatPrs(c.id, [URL], 'engine + tests');
    e.workflows.tick();
    expect(events(e)).toBe(0); // consumed
    const [run] = runsOf(e, w.id);
    expect(run).toMatchObject({ trigger: 'task', event: 'review_requested', subject: { cardId: c.id } });
    const done = await ended(e, run!.id);
    expect(done.steps!.at(-1)).toMatchObject({ nodeId: 'look', exit: 'done', summary: 'seen: Ship the thing asked: engine + tests' });
    expect(e.workflows.context(run!.id).fields).toMatchObject({ 'chat.id': c.id, 'chat.title': 'Ship the thing', 'project.name': 'Atlas' });
    e.workflows.tick();
    expect(runsOf(e, w.id)).toHaveLength(1);
    // Off: no event is even written.
    e.workflows.update(w.id, { enabled: false });
    e.kanban.linkChatPrs(c.id, [URL], 'again');
    expect(events(e)).toBe(0);
  });

  it('project scoping: a project workflow sees only its project, a global one every project', async () => {
    const e = await setup();
    const datinel = e.projects.create({ name: 'Datinel', repo: 'datinel/datinel' });
    const scoped = e.workflows.create({ ...onReview(), name: 'Datinel only', projectId: datinel.id }, 'user');
    const global = e.workflows.create({ ...onReview('STEP[{{project.name}}]'), name: 'Global', projectId: null }, 'user');
    const a = await testChat(e, { project: 'atlas' });
    const d = await testChat(e, { project: datinel.id });
    e.kanban.linkChatPrs(a.id, [URL], 'a');
    e.kanban.linkChatPrs(d.id, ['https://github.com/datinel/datinel/pull/7'], 'd');
    e.workflows.tick();
    expect(runsOf(e, scoped.id).map((r) => r.subject?.cardId)).toEqual([d.id]);
    expect(runsOf(e, global.id).map((r) => r.subject?.cardId).sort()).toEqual([a.id, d.id].sort());
  });

  it('fills {{fields}} from the run context and fails the step loudly on an unknown or missing field', async () => {
    const e = await setup();
    const bad = e.workflows.create({ ...onReview('Hello {{chat.titel}}'), name: 'Typo' }, 'user');
    const noPr = e.workflows.create({ name: 'No PR', projectId: 'atlas', nodes: [trigger({ kind: 'manual' }), step('look', 'Review {{pr.url}}')], edges: [edge('trigger', 'start', 'look')] }, 'user');
    const c = await testChat(e, { project: 'atlas' });
    e.kanban.linkChatPrs(c.id, [URL], 'x');
    e.workflows.tick();
    const r1 = runsOf(e, bad.id)[0]!;
    expect(r1).toMatchObject({ state: 'failed', reason: expect.stringContaining('unknown field {{chat.titel}}') });
    expect(e.workflows.run(r1.id).steps!.at(-1)).toMatchObject({ nodeId: 'look', state: 'failed', exit: 'failed' });
    expect(e.workflows.runNow(noPr.id)).toMatchObject({ state: 'failed', reason: expect.stringContaining('{{pr.url}}: this run has no pull request') });
    // Fields offered at a step, with the latest value seen.
    const fields = e.workflows.fields(bad.id, 'look');
    expect(fields.find((f) => f.field === 'chat.title')).toMatchObject({ optional: false });
    expect(fields.filter((f) => f.field.startsWith('pr.')).every((f) => f.optional)).toBe(true);
    expect(fields.some((f) => f.field.startsWith('steps.'))).toBe(false); // nothing comes before the first step
    expect(fields.some((f) => f.field.startsWith('task.'))).toBe(false);
  });

  it('earlier steps: {{steps.<id>.summary}} and .exit in a later step; a run on a chat; the context lists them', async () => {
    const e = await setup();
    const w = e.workflows.create(
      {
        name: 'Two steps',
        projectId: 'atlas',
        nodes: [trigger({ kind: 'manual' }), step('a', 'STEP[first on {{chat.title}}]'), step('b', 'STEP[then {{steps.a.summary}} ({{steps.a.exit}})]')],
        edges: [edge('trigger', 'start', 'a'), edge('a', 'done', 'b')],
      },
      'user',
    );
    const c = await testChat(e, { project: 'atlas', title: 'subject' });
    const run = e.workflows.runNow(w.id, { chat: c.id });
    expect(run).toMatchObject({ trigger: 'manual', subject: { cardId: c.id } });
    expect(e.workflows.fields(w.id, 'b').map((f) => f.field)).toEqual(expect.arrayContaining(['steps.a.summary', 'steps.a.exit', 'chat.title', 'pr.url']));
    const done = await ended(e, run.id);
    expect(done.steps!.at(-1)).toMatchObject({ nodeId: 'b', summary: 'seen: then seen: first on subject (done)' });
    expect(e.workflows.context(run.id).fields).toMatchObject({ 'steps.a.summary': 'seen: first on subject', 'steps.a.exit': 'done', 'chat.title': 'subject' });
    // A manual run on a chat that does not exist, or a PR linked to none.
    expect(() => e.workflows.runNow(w.id, { chat: 'c_nope' })).toThrow(/chat c_nope does not exist/);
    expect(() => e.workflows.runNow(w.id, { pr: 'https://github.com/csoylu/atlas/pull/1' })).toThrow(/not linked to a chat/);
  });

  it('one run at a time per chat; the next event while one runs is skipped; the loop guard turns the workflow off', async () => {
    const e = await setup();
    const w = e.workflows.create(
      { name: 'Pinger', projectId: 'atlas', nodes: [trigger({ kind: 'task', event: 'review_requested', maxRunsPerHour: 2 }), { id: 'ok', kind: 'approval', x: 0, y: 0, config: { question: 'Go?' } }], edges: [edge('trigger', 'start', 'ok')] },
      'user',
    );
    const c = await testChat(e, { project: 'atlas' });
    const ask = () => {
      e.kanban.linkChatPrs(c.id, [URL], 'x');
      e.workflows.tick();
    };
    ask();
    ask(); // the first still waits: skipped
    expect(e.workflows.runs(w.id).map((r) => r.state)).toEqual(['skipped', 'waiting']);
    expect(e.workflows.runs(w.id)[0]!.reason).toContain('was still going on');
    for (const r of e.workflows.runs(w.id).filter((x) => x.state === 'waiting')) e.workflows.stopRun(r.id);
    ask();
    for (const r of e.workflows.runs(w.id).filter((x) => x.state === 'waiting')) e.workflows.stopRun(r.id);
    expect(e.workflows.get(w.id).enabled).toBe(true);
    ask();
    expect(e.workflows.get(w.id)).toMatchObject({ enabled: false, lastError: expect.stringContaining('loop guard: 2 runs on') });
    expect(e.db.prepare("SELECT title, card_id FROM notifications WHERE kind = 'workflow.stopped'").all()).toEqual([{ title: 'Workflow « Pinger » turned off', card_id: c.id }]);
    // Turned back on (#259): the loop guard's reason is answered and cleared.
    expect(e.workflows.update(w.id, { enabled: true })).toMatchObject({ enabled: true, lastError: null });
  });

  it('PR events: linked (opened), CI finished, conflict, validated, merged; filters on repo and result', async () => {
    const e = await setup();
    const prWf = (event: string, more: object = {}, name = event) =>
      e.workflows.create({ name, projectId: 'atlas', nodes: [trigger({ kind: 'pr', event, ...more }), step('look', 'STEP[PR {{pr.url}} ({{pr.repo}}) of {{chat.title}}: {{event.result}}]')], edges: [edge('trigger', 'start', 'look')] }, 'user');
    const opened = prWf('opened');
    const green = prWf('ci_finished', { result: 'success' }, 'green');
    const elsewhere = prWf('merged', { repo: 'datinel/datinel' }, 'elsewhere');
    const c = await testChat(e, { project: 'atlas', title: 'feature' });
    e.kanban.linkChatPrs(c.id, [URL], 'done');
    e.workflows.tick();
    expect(runsOf(e, opened.id)).toMatchObject([{ trigger: 'pr', subject: { cardId: c.id, prUrl: URL }, event: 'opened' }]);
    // CI result read from GitHub: the PR event is written with the read.
    const pr = (over: Partial<GhPr> = {}): GhPr => ({ state: 'open', mergeSha: null, headSha: 'a1', branch: 'feat/x', base: 'main', mergeable: true, ci: 'success', qa: null, qaDescription: null, ...over });
    const rec = (before: Partial<CardPr>, got: GhPr) => prEvents({ headSha: 'a1', ci: 'pending', mergeable: true, qa: null, state: 'open', ...before } as CardPr, got).map((x) => x.name + (x.result ? ':' + x.result : ''));
    expect(rec({}, pr())).toEqual(['ci_finished:success']);
    expect(rec({ ci: 'success' }, pr())).toEqual([]);
    expect(rec({ ci: 'success' }, pr({ headSha: 'b2', ci: 'pending', mergeable: false }))).toEqual(['pushed', 'conflict']);
    expect(rec({ ci: 'success' }, pr({ qa: 'failure' }))).toEqual(['validated:failure']);
    expect(rec({ ci: 'success', qa: 'success' }, pr({ qa: 'success', state: 'merged' }))).toEqual(['merged']);
    expect(rec({ headSha: null }, pr({ headSha: 'a1', ci: 'failure' }))).toEqual(['ci_finished:failure']); // first read

    const snap = { url: URL, repo: 'csoylu/atlas', number: 41, branch: 'feat/x', base: 'main', head: 'a1', state: 'open', ci: 'success' };
    e.db.transaction(() => {
      recordPrEvent(e.db, c.id, 'ci_finished', snap, { result: 'failure' });
      recordPrEvent(e.db, c.id, 'ci_finished', snap, { result: 'success' });
      recordPrEvent(e.db, c.id, 'merged', { ...snap, state: 'merged' });
    })();
    e.workflows.tick();
    const runs = runsOf(e, green.id);
    expect(runs).toHaveLength(1);
    expect((await ended(e, runs[0]!.id)).steps!.at(-1)!.summary).toBe(`seen: PR ${URL} (csoylu/atlas) of feature: success`);
    expect(runsOf(e, elsewhere.id)).toEqual([]);
    // A manual run on the PR.
    await ended(e, runsOf(e, opened.id)[0]!.id);
    expect(e.workflows.runNow(opened.id, { pr: URL })).toMatchObject({ trigger: 'manual', subject: { cardId: c.id, prUrl: URL } });
  });

  it('API: run on a chat, its context, the fields at a step', async () => {
    const e = await setup();
    const w = e.workflows.create({ name: 'By hand', projectId: 'atlas', nodes: [trigger({ kind: 'manual' }), step('look', 'STEP[on {{chat.title}}]')], edges: [edge('trigger', 'start', 'look')] }, 'user');
    const c = await testChat(e, { project: 'atlas', title: 'api' });
    const post = await fetch(`${e.url}/api/workflows/${w.id}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat: c.id }) });
    const run = (await post.json()) as { id: string; subject: { cardId: string } };
    expect(run.subject.cardId).toBe(c.id);
    const ctx = (await (await fetch(`${e.url}/api/workflow-runs/${run.id}/context`)).json()) as { fields: Record<string, string> };
    expect(ctx.fields['chat.title']).toBe('api');
    const fields = (await (await fetch(`${e.url}/api/workflows/${w.id}/fields?node=look`)).json()) as { field: string; optional: boolean }[];
    expect(fields.find((f) => f.field === 'chat.title')).toMatchObject({ optional: true });
    const bad = await fetch(`${e.url}/api/workflows/${w.id}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat: c.id, pr: 'x' }) });
    expect(bad.status).toBe(400);
    await ended(e, run.id);
  });

  it('an event written before a kill starts its run at the next start, once', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-wfev-'));
    const dbFile = join(dataDir, 'atlas.db');
    let e = await setup({ dbFile, dataDir });
    const w = e.workflows.create(
      { name: 'Wait', projectId: 'atlas', nodes: [trigger({ kind: 'task', event: 'review_requested' }), { id: 'ok', kind: 'approval', x: 0, y: 0, config: { question: 'Go?' } }], edges: [edge('trigger', 'start', 'ok')] },
      'user',
    );
    e.workflows.stop(); // no tick before the kill
    const c = await testChat(e, { project: 'atlas', title: 'before the kill' });
    e.kanban.linkChatPrs(c.id, [URL], 'x');
    expect(events(e)).toBe(1); // written with the link, no tick yet
    await e.stop();
    engines = [];

    e = await setup({ dbFile, dataDir });
    e.workflows.tick();
    e.workflows.tick();
    expect(e.workflows.runs(w.id)).toMatchObject([{ state: 'waiting', subject: { cardId: c.id } }]);
    expect(events(e)).toBe(0);
  });
});
