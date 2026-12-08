import { describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Inbox } from '@atlas/shared';
import type { ModelRequest } from './providers/types.ts';
import { eventually } from '../test/kit/index.ts';
import { HEAD, URL, atStep, byAgent, card, ended, fakeGitHub, lastRun, path, setupReview, text, verdict, type E } from '../test/reviewKit.ts';
import { reviewWorkflowOf } from './reviewFlow.ts';

/**
 * #549, Atlas v2 phase 2: a sub-agent chat's PR (pr_link) goes through its project's Review workflow like a task's: the
 * review runs in a fresh child chat « Review · PR N » as the step's agent, its verdict moves the run, the merge happens
 * by itself or after Master's Accept (the merge step's choice), and what goes back reaches the builder chat as a
 * message that wakes it.
 */

/** A sub-agent chat of atlas (the builder; zurich reviews), under a chat Master opened, with a folder of its own. */
async function subChat(t: { e: E; chat(agent?: string): Promise<{ id: string }>; dataDir: string }): Promise<{ parent: string; kid: string }> {
  const parent = await t.chat();
  const dir = join(t.dataDir, 'kid-' + Math.random().toString(36).slice(2, 8));
  mkdirSync(dir, { recursive: true });
  const kid = t.e.db.transaction(() => {
    const c = t.e.kanban.insertChildChat('atlas', 'atlas', null, 'test');
    t.e.db
      .prepare("INSERT INTO chat_children (chat_id, parent_id, depth, workspace, workspace_state, created_at) VALUES (?, ?, 1, ?, 'ready', ?)")
      .run(c.id, parent.id, dir, new Date().toISOString());
    return c.id;
  })();
  return { parent: parent.id, kid };
}

/** The review chats under `chatId` (#549). */
const reviewChats = (e: E, chatId: string) => e.db.prepare('SELECT chat_id, review_pr, depth FROM chat_children WHERE parent_id = ? AND review_pr IS NOT NULL').all(chatId) as { chat_id: string; review_pr: string; depth: number }[];
/** What the builder chat was told by the workflow. */
const told = (e: E, chatId: string) => e.kanban.messages(chatId).filter((m) => m.author === 'system').map((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''));
/** The builder's runs (a wake ran it). */
const runsOn = (e: E, chatId: string) => e.db.prepare('SELECT COUNT(*) FROM runs WHERE card_id = ?').pluck().get(chatId) as number;

/** Set the merge step's choice of the project's Review workflow. */
function mergeWhen(e: E, when: 'self' | 'accept') {
  const id = reviewWorkflowOf(e.db, 'atlas')!.id;
  const w = e.workflows.get(id);
  e.workflows.saveGraph(id, { revision: w.revision, nodes: w.nodes.map((n) => (n.id === 'merge' ? { ...n, config: { ...n.config, when } } : n)) as typeof w.nodes, edges: w.edges }, 'user');
}

const offered = (req: ModelRequest) => (req.tools ?? []).map((x: { name: string }) => x.name);

async function setup(reviewer: Parameters<typeof byAgent>[0], o: { when?: 'self' | 'accept' } = {}) {
  const gh = fakeGitHub();
  const seen: ModelRequest[] = [];
  const turns = reviewer.map((t) => (req: ModelRequest) => (seen.push(req), typeof t === 'function' ? t(req) : t));
  const s = await setupReview({ gh, script: byAgent(turns) });
  if (o.when) mergeWhen(s.e, o.when);
  const inbox = () => s.call<Inbox>('GET', '/inbox').then((r) => r.body);
  return { ...s, gh, seen, inbox };
}

describe("a sub-agent chat's PR goes through the Review workflow (#549)", () => {
  it('pr_link starts the Review run; the review runs in a fresh child chat as zurich; ok → merged by itself; the builder is told', async () => {
    const s = await setup([verdict('ok', 'checked the diff'), text('validated')]);
    const { e, gh } = s;
    const { kid } = await subChat(s);
    e.kanban.linkChatPrs(kid, [URL], '12 passed');
    await atStep(e, kid, 'ci');
    expect(lastRun(e, kid)!.steps!.find((x) => x.nodeId === 'ci')).toMatchObject({ waitsFor: 'CI finished on the PR' });
    gh.pr.ci = 'success';
    await e.prs.poll();
    const run = await ended(e, kid);
    expect(path(run)).toEqual([
      ['trigger', 'start'],
      ['ci', 'event'],
      ['checks', 'yes'],
      ['own', 'yes'],
      ['review', 'approved'],
      ['merge', 'merged'],
      ['done', 'done'],
    ]);
    expect(gh.merges()).toHaveLength(1);
    // One review chat, a child of the builder, run by zurich, with no earlier context: its first message is the prompt.
    const [rc] = reviewChats(e, kid);
    expect(reviewChats(e, kid)).toHaveLength(1);
    expect(rc).toMatchObject({ review_pr: URL, depth: 2 });
    expect(e.kanban.get(rc!.chat_id)).toMatchObject({ title: 'Review · PR 41', assignee: 'zurich', reviewer: 'zurich', board: 'direct', parentChat: kid });
    expect(e.db.prepare('SELECT DISTINCT agent_id FROM runs WHERE card_id = ?').pluck().all(rc!.chat_id)).toEqual(['zurich']);
    const req = s.seen[0]!;
    expect(JSON.stringify(req.messages[0]!.content)).toContain('Review');
    expect(offered(req)).toContain('pr_validate');
    expect(offered(req)).not.toEqual(expect.arrayContaining(['agent_run', 'message_parent', 'pr_link', 'ask_user']));
    expect(req.system).toContain(`review ${URL}`);
    // Its verdict is in the review chat; nothing went up as a sub-agent's result.
    expect(e.kanban.eventCount(rc!.chat_id, 'pr_verdict')).toBe(1);
    expect(e.children.list(kid).find((k) => k.chatId === rc!.chat_id)).toMatchObject({ reviews: 41 });
    // The builder chat: told it merged, and woken.
    await eventually(() => told(e, kid).some((m) => /merged by the « Review » workflow/.test(m)) && runsOn(e, kid) > 0, { what: 'the builder told and woken' });
    await s.idle(kid);
  });

  it('fail → « Back to the builder »: the reason reaches the chat as a message that wakes it; pr_link again starts a new round', async () => {
    const s = await setup([verdict('fail', 'the test for X is missing'), text('sent back'), verdict('ok', 'now fine'), text('ok')]);
    const { e, gh } = s;
    const { kid } = await subChat(s);
    gh.pr.ci = 'success';
    e.kanban.linkChatPrs(kid, [URL], null);
    await e.prs.poll();
    const first = await ended(e, kid);
    expect(path(first).slice(-2)).toEqual([
      ['review', 'changes asked'],
      ['back', 'done'],
    ]);
    await eventually(() => told(e, kid).some((m) => m.includes('the test for X is missing') && m.includes('pr_link again')) && runsOn(e, kid) > 0, { what: 'the reason in the builder chat' });
    expect(e.kanban.get(kid).status).not.toBe('ready'); // a chat has no board status to move
    await s.idle(kid);
    // A fix pushed, linked again: a new round in a new review chat.
    e.kanban.linkChatPrs(kid, [URL], null);
    await eventually(() => {
      const r = lastRun(e, kid);
      return r && r.id !== first.id && (r.state === 'done' || r.state === 'failed') ? r : null;
    }, { timeout: 10_000, what: 'the second round' });
    expect(path(lastRun(e, kid)).at(-1)).toEqual(['done', 'done']);
    expect(reviewChats(e, kid)).toHaveLength(2);
    expect(gh.merges()).toHaveLength(1);
  });

  it('« after Master\'s Accept »: ok → the run waits for you (Inbox → Needs you); Accept merges at the head shown, the step ends merged', async () => {
    const s = await setup([verdict('ok', 'checked'), text('validated')], { when: 'accept' });
    const { e, gh } = s;
    const { kid } = await subChat(s);
    gh.pr.ci = 'success';
    e.kanban.linkChatPrs(kid, [URL], '12 passed');
    await e.prs.poll();
    const step = await eventually(() => lastRun(e, kid)?.steps?.find((x) => x.nodeId === 'merge' && x.state === 'waiting') ?? null, { timeout: 10_000, what: 'the merge waiting for Accept' });
    expect(step.waitsFor).toBe('accept');
    expect(lastRun(e, kid)!.state).toBe('waiting');
    expect(e.workflows.runs(lastRun(e, kid)!.workflowId)[0]).toMatchObject({ state: 'waiting', waitsFor: 'accept' }); // the runs list says it too
    expect(lastRun(e, kid)!.steps![0]!.summary).toMatch(/^chat « .+ » asks for review$/); // a chat by its title, not its id; no « task event » (#561)
    expect(gh.merges()).toHaveLength(0);
    await e.prs.poll(); // qa/validated read
    const need = (await s.inbox()).needsYou.find((n) => n.accept);
    expect(need).toMatchObject({ card: { id: kid }, summary: '12 passed', accept: { pr: { number: 41, headSha: HEAD, qa: 'success', ci: 'success' }, review: expect.stringMatching(/^@zurich: checked/) } });
    // A tick does not merge it by itself.
    e.workflows.tick();
    expect(gh.merges()).toHaveLength(0);
    const r = await s.call<{ merged: string }>('POST', `/cards/${kid}/accept`, { number: 41, sha: HEAD });
    expect(r.status).toBe(200);
    expect(gh.merges()).toHaveLength(1);
    expect(path(await ended(e, kid)).slice(-2)).toEqual([
      ['merge', 'merged'],
      ['done', 'done'],
    ]);
    expect((await s.inbox()).needsYou.some((n) => n.accept)).toBe(false);
    await eventually(() => told(e, kid).some((m) => m.includes('accepted by you')), { what: 'the builder told' });
    // Nothing waits any more: Accept again is refused.
    expect((await s.call('POST', `/cards/${kid}/accept`, { number: 41, sha: HEAD })).status).toBe(409);
    await s.idle(kid);
  });

  it('« Send back… »: the step ends refused, Master\'s words go to the builder chat and wake it; nothing merged', async () => {
    const s = await setup([verdict('ok', 'checked'), text('validated')], { when: 'accept' });
    const { e, gh } = s;
    const { kid } = await subChat(s);
    gh.pr.ci = 'success';
    e.kanban.linkChatPrs(kid, [URL], null);
    await e.prs.poll();
    await eventually(() => lastRun(e, kid)?.steps?.find((x) => x.nodeId === 'merge' && x.state === 'waiting') ?? null, { timeout: 10_000, what: 'the merge waiting for Accept' });
    expect((await s.call('POST', `/cards/${kid}/send-back`, { number: 41, text: '' })).status).toBe(400);
    expect((await s.call('POST', `/cards/${kid}/send-back`, { number: 41, text: 'Rename the button to Save' })).status).toBe(200);
    expect(path(await ended(e, kid)).slice(-2)).toEqual([
      ['merge', 'refused'],
      ['back', 'done'],
    ]);
    expect(gh.merges()).toHaveLength(0);
    await eventually(() => told(e, kid).some((m) => m.includes('Rename the button to Save')) && runsOn(e, kid) > 0, { what: "Master's words in the builder chat" });
    expect((await s.call('POST', `/cards/${kid}/send-back`, { number: 41, text: 'again' })).status).toBe(409);
    await s.idle(kid);
  });

  it('a kill between Accept\'s merge and its step: the next read sees the PR merged and ends the step « merged », no second merge', async () => {
    const s = await setup([verdict('ok', 'checked'), text('validated')], { when: 'accept' });
    const { e, gh } = s;
    const { kid } = await subChat(s);
    gh.pr.ci = 'success';
    e.kanban.linkChatPrs(kid, [URL], null);
    await e.prs.poll();
    await eventually(() => lastRun(e, kid)?.steps?.find((x) => x.nodeId === 'merge' && x.state === 'waiting') ?? null, { timeout: 10_000, what: 'the merge waiting for Accept' });
    // GitHub merged it (Accept's call before the kill stored its end), Atlas never ended the step.
    gh.pr = { ...gh.pr, state: 'merged', mergeSha: 'e96a8e2ffff' };
    await e.prs.poll();
    expect(path(await ended(e, kid)).slice(-2)).toEqual([
      ['merge', 'merged'],
      ['done', 'done'],
    ]);
    expect(gh.merges()).toHaveLength(0);
    await s.idle(kid);
  });

  it("a task's PR in an « after Master's Accept » project waits too; Accept merges it and the task goes Done", async () => {
    const s = await setup([verdict('ok', 'checked'), text('validated')], { when: 'accept' });
    const { e, gh } = s;
    const c = card(e);
    gh.pr.ci = 'success';
    e.kanban.requestReview(c.id, [URL], 'atlas', 'the handoff');
    await e.prs.poll();
    await eventually(() => lastRun(e, c.id)?.steps?.find((x) => x.nodeId === 'merge' && x.state === 'waiting') ?? null, { timeout: 10_000, what: 'the merge waiting for Accept' });
    await e.prs.poll();
    expect(e.kanban.get(c.id).status).toBe('review');
    expect((await s.inbox()).needsYou.find((n) => n.accept)).toMatchObject({ card: { id: c.id }, summary: 'the handoff' });
    expect((await s.call('POST', `/cards/${c.id}/accept`, { number: 41, sha: HEAD })).status).toBe(200);
    await ended(e, c.id);
    expect(e.kanban.get(c.id).status).toBe('done');
    expect(gh.merges()).toHaveLength(1);
    // A task with no merge waiting: Accept stays refused (#544).
    const other = card(e);
    expect((await s.call('POST', `/cards/${other.id}/accept`, { number: 41, sha: HEAD })).status).toBe(400);
  });

  it('a review chat links no PR; existing Review workflows merge by themselves (the default)', async () => {
    const s = await setup([verdict('ok', 'checked'), text('validated')]);
    const { e, gh } = s;
    const merge = e.workflows.get(reviewWorkflowOf(e.db, 'atlas')!.id).nodes.find((n) => n.id === 'merge')!;
    expect(merge.config).toMatchObject({ do: 'mergePr', when: 'self' });
    const { kid } = await subChat(s);
    gh.pr.ci = 'success';
    e.kanban.linkChatPrs(kid, [URL], null);
    await e.prs.poll();
    await ended(e, kid);
    const [rc] = reviewChats(e, kid);
    expect(() => e.kanban.linkChatPrs(rc!.chat_id, [URL], null)).toThrow(/a review chat gives its verdict with pr_validate/);
  });
});
