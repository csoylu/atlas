import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 20_000 });
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_AGENT, type ContentBlock, type CreateWorkflow, type Inbox, type WorkflowNodeInput, type WorkflowRun } from '@atlas/shared';
import type { ModelRequest } from './providers/types.ts';
import { eventually, launch } from '../test/kit/index.ts';
import { HEAD, URL, fakeGitHub, setupReview, startReview, text, verdict, type E } from '../test/reviewKit.ts';
import { reviewWorkflowOf } from './reviewFlow.ts';
import { cloneDir } from './projects.ts';

/**
 * #561 (Atlas v2 build 3/4): workflows without named agents. A model step picks a model and runs in a chat of the
 * built-in `chat` (a new one each run, one that keeps its history, or the run's own chat); run chats stay out of the
 * sidebar; an approval step is an Inbox item with Approve / Reject, no task card; a new project's Review is off until
 * its review model and its merge are picked, and a chat's PR is reviewed by a model step, then merged by itself or after
 * Master's Accept.
 */

const first = (req: ModelRequest) => JSON.stringify(req.messages[0]?.content ?? '');
const said = (req: ModelRequest) => JSON.stringify(req.messages);
/** Every turn goes through `route`, which answers from what the request says. */
const routed = (route: (req: ModelRequest) => ContentBlock[], n = 200) => Array.from({ length: n }, () => route);

const trigger: WorkflowNodeInput = { id: 'trigger', kind: 'trigger', x: 0, y: 0, config: { kind: 'manual' } };
const edge = (from: string, exit: string, to: string) => ({ from, exit, to });
const ended = (e: E, runId: string) =>
  eventually(
    () => {
      const r = e.workflows.run(runId);
      return r.state !== 'running' && r.state !== 'waiting' ? r : null;
    },
    { timeout: 10_000, what: `run ${runId} to end` },
  );

async function engine(route: (req: ModelRequest) => ContentBlock[], o: { dbFile?: string; dataDir?: string } = {}) {
  const t = await launch({ script: routed(route), ...o });
  const e = t.engine;
  // A project with no repo: its run chats work in its shared folder (one with a repo: a worktree, as #560's chats).
  if (!e.db.prepare("SELECT 1 FROM projects WHERE id = 'notes'").get()) e.projects.create({ name: 'Notes', repo: null, lead: 'atlas', members: [] });
  const modelId = e.agents.get('atlas').modelId;
  const step = (id: string, prompt: string, more: object = {}): WorkflowNodeInput => ({ id, kind: 'agent', x: 0, y: 0, config: { title: 'Daily X post', agentId: null, modelId, prompt, ...more } });
  const flow = (nodes: WorkflowNodeInput[], edges = [edge('trigger', 'start', nodes[0]!.id)], name = 'Daily X post'): CreateWorkflow => ({ name, projectId: 'notes', nodes: [trigger, ...nodes], edges });
  return { ...t, e, modelId, step, flow };
}

describe('a model step (#561): its chat, in each mode', () => {
  it('« a new chat each run »: each run opens its own chat « <step> · <date> », run by the built-in chat on the model; out of the sidebar, in Runs', async () => {
    const t = await engine((req) => text(first(req).includes('Write the post') ? 'posted' : 'ok'));
    const { e } = t;
    const w = e.workflows.create(t.flow([t.step('post', 'Write the post', { newTaskEachRun: true, effort: 'low' })]), 'user');
    const one = await ended(e, e.workflows.runNow(w.id).id);
    const two = await ended(e, e.workflows.runNow(w.id).id);
    expect([one.state, two.state]).toEqual(['done', 'done']);
    expect(one.steps!.at(-1)).toMatchObject({ nodeId: 'post', exit: 'done', summary: 'posted' });
    expect(one.chat).toMatchObject({ id: expect.any(String), title: expect.stringMatching(/^Daily X post · /) });
    expect(two.chat!.id).not.toBe(one.chat!.id);
    const chat = e.kanban.get(one.chat!.id);
    expect(chat).toMatchObject({ assignee: CHAT_AGENT, board: 'direct', projectId: 'notes', modelId: t.modelId, effort: 'low', runChat: true });
    expect(e.db.prepare('SELECT DISTINCT agent_id FROM runs WHERE card_id = ?').pluck().all(chat.id)).toEqual([CHAT_AGENT]);
    // The run list links the chat, not a task.
    expect(e.workflows.runs(w.id).map((r) => r.chat?.id)).toEqual([two.chat!.id, one.chat!.id]);
    expect(e.kanban.list().filter((c) => c.board === 'main')).toEqual([]);
  });

  it('« one chat keeps its history »: every run posts in the same chat, which sees what earlier runs said', async () => {
    const seen: string[] = [];
    const t = await engine((req) => (seen.push(said(req)), text(`answer ${seen.length}`)));
    const { e } = t;
    const w = e.workflows.create(t.flow([t.step('post', 'Check the citations')]), 'user');
    const one = await ended(e, e.workflows.runNow(w.id).id);
    const two = await ended(e, e.workflows.runNow(w.id).id);
    expect(two.chat!.id).toBe(one.chat!.id);
    expect(e.kanban.get(one.chat!.id)).toMatchObject({ title: 'Daily X post', runChat: true });
    expect(seen.at(-1)).toContain('answer 1');
    expect(two.steps!.at(-1)).toMatchObject({ exit: 'done', summary: 'answer 2' });
  });

  it('a run chat asks Master (ask_user): the run waits, the question is in the Inbox; the answer wakes the chat and the step ends', async () => {
    const t = await engine((req) =>
      said(req).includes('Send it as is')
        ? text('sent as is')
        : said(req).includes('"ask_user"')
          ? text('asked')
          : [{ type: 'tool_use', id: 'q1', name: 'ask_user', input: { question: 'Send the draft?', options: ['Send it as is', 'Wait'] } }],
    );
    const { e } = t;
    const w = e.workflows.create(t.flow([t.step('post', 'Draft the post', { newTaskEachRun: true })]), 'user');
    const run = e.workflows.runNow(w.id);
    await eventually(() => e.workflows.run(run.id).state === 'waiting', { timeout: 10_000, what: 'the run waiting for the answer' });
    const chat = e.workflows.run(run.id).chat!.id;
    const inbox = (await t.call<Inbox>('GET', '/inbox')).body;
    expect(inbox.needsYou.find((n) => n.ask)).toMatchObject({ card: { id: chat, runChat: true }, ask: { question: 'Send the draft?', options: ['Send it as is', 'Wait'] } });
    // One tap: the option is the answer, sent in the chat.
    await t.say(chat, 'Send it as is');
    const r = await ended(e, run.id);
    expect(r.steps!.at(-1)).toMatchObject({ exit: 'done', summary: 'sent as is' });
    expect((await t.call<Inbox>('GET', '/inbox')).body.needsYou.some((n) => n.ask)).toBe(false);
  });

  it('a model step with no model picked: the step can\'t run and says why; the workflow cannot be turned on', async () => {
    const t = await engine(() => text('ok'));
    const { e } = t;
    const w = e.workflows.create({ ...t.flow([t.step('post', 'Write', { modelId: null })]), enabled: false }, 'user');
    expect(w.setup).toBe('Off until you pick the model of « Daily X post ».');
    expect(() => e.workflows.update(w.id, { enabled: true })).toThrow(/pick the model of « Daily X post »/);
    const run = e.workflows.runNow(w.id);
    expect(e.workflows.run(run.id).steps!.at(-1)!.couldntRun!.reason).toMatch(/^no model picked/);
  });
});

describe('an approval step (#561): an Inbox item, no task card', () => {
  it('Approve and Reject from the Inbox (HTTP); only while it waits; the failed run is an Inbox item until dismissed', async () => {
    const t = await engine((req) => text(first(req).includes('Ship') ? 'shipped' : 'ok'));
    const { e } = t;
    const w = e.workflows.create(
      t.flow([{ id: 'ask', kind: 'approval', x: 0, y: 0, config: { title: 'Ship it?', question: 'Ship the release?' } }, t.step('ship', 'Ship it', { newTaskEachRun: true })], [edge('trigger', 'start', 'ask'), edge('ask', 'approved', 'ship')], 'Release'),
      'user',
    );
    const run = e.workflows.runNow(w.id);
    expect(e.workflows.run(run.id)).toMatchObject({ state: 'waiting', steps: [expect.anything(), expect.objectContaining({ nodeId: 'ask', state: 'waiting', cardId: null })] });
    expect(e.kanban.list()).toEqual([]);
    const inbox = (await t.call<Inbox>('GET', '/inbox')).body;
    expect(inbox.workflowNeeds).toEqual([expect.objectContaining({ kind: 'approval', title: 'Ship it?', text: 'Ship the release?', workflowName: 'Release', runId: run.id, unread: true })]);
    expect(inbox.updates.some((u) => u.kind === 'workflow.approval')).toBe(false); // the item itself, not an update too
    expect(inbox.badge).toBeGreaterThanOrEqual(1);
    expect((await t.call('POST', `/workflow-runs/${run.id}/answer`, { answer: 'later' })).status).toBe(400);
    expect((await t.call('POST', `/workflow-runs/${run.id}/answer`, { answer: 'approve' })).status).toBe(200);
    expect((await t.call('POST', `/workflow-runs/${run.id}/answer`, { answer: 'approve' })).status).toBe(409);
    const done = await ended(e, run.id);
    expect(done.steps!.map((s) => [s.nodeId, s.exit])).toEqual([
      ['trigger', 'start'],
      ['ask', 'approved'],
      ['ship', 'done'],
    ]);
    expect((await t.call<Inbox>('GET', '/inbox')).body.workflowNeeds).toEqual([]);

    const second = e.workflows.runNow(w.id);
    expect((await t.call('POST', `/workflow-runs/${second.id}/answer`, { answer: 'reject' })).status).toBe(200);
    expect(e.workflows.run(second.id)).toMatchObject({ state: 'failed', reason: expect.stringContaining('rejected by you') });
    const failed = (await t.call<Inbox>('GET', '/inbox')).body.workflowNeeds;
    expect(failed).toEqual([expect.objectContaining({ kind: 'failed', title: 'Release failed', runId: second.id, text: expect.stringContaining('rejected by you') })]);
    expect((await t.call('POST', `/workflow-runs/${second.id}/dismiss`)).status).toBe(200);
    expect((await t.call<Inbox>('GET', '/inbox')).body.workflowNeeds).toEqual([]);
  });

  it('a restart while a run waits for approval: it still waits, the item is still there, and Approve then carries it on', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-561-'));
    const dbFile = join(dataDir, 'atlas.db');
    mkdirSync(join(dataDir, 'workspaces', 'atlas'), { recursive: true });
    const route = (req: ModelRequest) => text(first(req).includes('Ship') ? 'shipped' : 'ok');
    let t = await engine(route, { dbFile, dataDir });
    const w = t.e.workflows.create(
      t.flow([{ id: 'ask', kind: 'approval', x: 0, y: 0, config: { question: 'Ship?' } }, t.step('ship', 'Ship it', { newTaskEachRun: true })], [edge('trigger', 'start', 'ask'), edge('ask', 'approved', 'ship')], 'Release'),
      'user',
    );
    const run = t.e.workflows.runNow(w.id);
    await t.e.stop();
    t = await engine(route, { dbFile, dataDir });
    t.e.workflows.tick();
    expect(t.e.workflows.run(run.id)).toMatchObject({ state: 'waiting' });
    expect((await t.call<Inbox>('GET', '/inbox')).body.workflowNeeds).toEqual([expect.objectContaining({ kind: 'approval', runId: run.id })]);
    expect((await t.call('POST', `/workflow-runs/${run.id}/answer`, { answer: 'approve' })).status).toBe(200);
    expect((await ended(t.e, run.id)).state).toBe('done');
  });
});

/** A chat without a named agent (#560), with its folder made, in Atlas (whose repo the fake GitHub is). */
function rootChat(e: E, dataDir: string, dir: string): string {
  // The project's checkout for chats, which the asking chat's worktree came from (the review chat works there).
  mkdirSync(join(cloneDir(dataDir, CHAT_AGENT, 'atlas'), '.git'), { recursive: true });
  return e.db.transaction(() => {
    const c = e.kanban.insertChildChat(CHAT_AGENT, 'atlas', e.agents.get('atlas').modelId, 'test');
    mkdirSync(dir, { recursive: true });
    e.db.prepare("INSERT INTO chat_spaces (chat_id, workspace, branch, state, created_at) VALUES (?, ?, 'feat/x', 'ready', ?)").run(c.id, dir, new Date().toISOString());
    return c.id;
  })();
}

describe("a chat's PR through a v2 Review workflow (#561): a model step reviews it, then the merge", () => {
  /** Atlas's Review as a new project gets it (off, nothing picked), then set up as Master does. */
  async function setup(when: 'self' | 'accept') {
    const gh = fakeGitHub();
    gh.pr.ci = 'success';
    const route = (req: ModelRequest): ContentBlock[] => {
      if (!first(req).includes('You review the pull request')) return text('fixing');
      return said(req).includes('"pr_validate"') ? text('validated') : verdict('ok', 'checked the diff');
    };
    const s = await setupReview({ gh, script: routed(route), review: false });
    const { e } = s;
    startReview(e, { reviewers: false });
    const id = reviewWorkflowOf(e.db, 'atlas')!.id;
    expect(e.workflows.get(id)).toMatchObject({ enabled: false, setup: expect.stringContaining('Off until') });
    const w = e.workflows.get(id);
    const modelId = e.agents.get('atlas').modelId;
    const nodes = w.nodes.map((n) => (n.id === 'review' ? { ...n, config: { ...n.config, modelId } } : n.id === 'merge' ? { ...n, config: { ...n.config, when } } : n)) as typeof w.nodes;
    e.workflows.saveGraph(id, { revision: w.revision, nodes, edges: w.edges }, 'user');
    e.workflows.update(id, { enabled: true });
    const chat = rootChat(e, s.dataDir, join(s.dataDir, 'chat-' + when));
    const lastRun = () => {
      const r = e.db.prepare('SELECT id FROM workflow_runs WHERE subject_card = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(chat) as { id: string } | undefined;
      return r ? e.workflows.run(r.id) : null;
    };
    return { ...s, e, gh, chat, modelId, lastRun };
  }
  const path = (r: WorkflowRun | null) => (r?.steps ?? []).map((x) => [x.nodeId, x.exit]);
  const told = (e: E, chatId: string) => e.kanban.messages(chatId).filter((m) => m.author === 'system').map((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''));

  it('« By itself »: the review runs in « Review · PR 41 » under the chat, on the picked model; ok → merged; the chat is told', async () => {
    const s = await setup('self');
    const { e, gh, chat } = s;
    e.kanban.linkChatPrs(chat, [URL], '12 passed');
    await e.prs.poll();
    const run = await eventually(() => (s.lastRun()?.state === 'done' ? s.lastRun() : null), { timeout: 10_000, what: 'the Review run' });
    expect(path(run)).toEqual([
      ['trigger', 'start'],
      ['ci', 'event'],
      ['checks', 'yes'],
      ['review', 'approved'],
      ['merge', 'merged'],
    ]);
    expect(gh.merges()).toHaveLength(1);
    const rc = e.db.prepare('SELECT chat_id FROM chat_children WHERE parent_id = ? AND review_pr IS NOT NULL').pluck().all(chat) as string[];
    expect(rc).toHaveLength(1);
    expect(e.kanban.get(rc[0]!)).toMatchObject({ title: 'Review · PR 41', assignee: CHAT_AGENT, reviewer: CHAT_AGENT, modelId: s.modelId, parentChat: chat, runChat: true });
    expect(run.chat).toMatchObject({ id: rc[0], title: 'Review · PR 41' });
    expect(run.steps!.find((x) => x.nodeId === 'review')!.summary).toMatch(new RegExp(`^${s.modelId} on PR #41: checked the diff`));
    await eventually(() => told(e, chat).some((m) => /merged by the « Review » workflow/.test(m)), { what: 'the chat told' });
  });

  it('« After your Accept »: ok → the run waits for you; Accept merges it', async () => {
    const s = await setup('accept');
    const { e, gh, chat } = s;
    e.kanban.linkChatPrs(chat, [URL], null);
    await e.prs.poll();
    await eventually(() => s.lastRun()?.steps?.find((x) => x.nodeId === 'merge' && x.state === 'waiting') ?? null, { timeout: 10_000, what: 'the merge waiting for Accept' });
    expect(gh.merges()).toHaveLength(0);
    await e.prs.poll();
    const inbox = (await s.call<Inbox>('GET', '/inbox')).body;
    expect(inbox.needsYou.find((n) => n.accept)).toMatchObject({ card: { id: chat }, accept: { pr: { number: 41, headSha: HEAD } } });
    expect((await s.call('POST', `/cards/${chat}/accept`, { number: 41, sha: HEAD })).status).toBe(200);
    expect(gh.merges()).toHaveLength(1);
    await eventually(() => s.lastRun()?.state === 'done', { what: 'the run done' });
    expect(path(s.lastRun()).at(-1)).toEqual(['merge', 'merged']);
  });
});
