import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CardPr, ChildChat, ContentBlock, Inbox, ServerEvent } from '@atlas/shared';
import { acceptRefusal } from '@atlas/shared';
import { launch, eventually, testChat } from '../test/kit/index.ts';
import type { ModelRequest, ModelResponse, OnDelta, Provider } from './providers/types.ts';
import type { GhPr } from './prs.ts';
import { startEngine } from './index.ts';

/**
 * #544, Atlas v2 phase 1b: a sub-agent chat asks Master (ask_user → « waits for you », Inbox, one-tap answer), links its
 * PRs (pr_link → CI and QA read like a task's), and Accept merges them only once QA passed (Master's route only).
 * Every chat runs as atlas: the fake answers per chat, keyed by a word of its first message.
 */
type Answer = (req: ModelRequest) => ContentBlock[];
class Fake implements Provider {
  calls: { key: string; req: ModelRequest }[] = [];
  constructor(public answers: Record<string, Answer>) {}
  async complete(req: ModelRequest, _onText: OnDelta, signal: AbortSignal): Promise<ModelResponse> {
    const first = JSON.stringify(req.messages[0]?.content ?? '');
    const key = Object.keys(this.answers).find((k) => first.includes(k));
    if (!key) throw new Error(`fake: no answer for a chat starting ${first.slice(0, 120)}`);
    this.calls.push({ key, req: structuredClone(req) });
    const content = this.answers[key]!(req);
    await new Promise((r) => setTimeout(r, 1));
    signal.throwIfAborted();
    return { content, stopReason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: { input: 1, output: 1 } };
  }
}

let ids = 0;
const use = (name: string, input: unknown): ContentBlock => ({ type: 'tool_use', id: `t_${++ids}`, name, input });
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const seen = (req: ModelRequest, s: string) => JSON.stringify(req.messages).includes(s);
const called = (req: ModelRequest, name: string) => req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.name === name));
const toolNames = (req: ModelRequest) => (req.tools ?? []).map((t) => t.name);
const results = (req: ModelRequest) =>
  req.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).flatMap((b) => (b.type === 'tool_result' ? [String(b.content)] : []));

const SHA = 'a'.repeat(40);
const URL1 = 'https://github.com/csoylu/atlas/pull/195';

/** What GitHub says of PR 195 now (the test changes it). */
function github() {
  const pr: GhPr = { state: 'open', mergeSha: null, headSha: SHA, branch: 'fix/539-x', base: 'main', mergeable: true, ci: 'success', qa: null, qaDescription: null, ciFailed: null, additions: 94, deletions: 9, files: 5 };
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    const path = args[1]!;
    if (path === 'repos/csoylu/atlas/pulls/195')
      return JSON.stringify({ state: pr.state === 'merged' ? 'closed' : pr.state, merged: pr.state === 'merged', draft: false, mergeable: pr.mergeable, base: { ref: 'main', repo: { full_name: 'csoylu/atlas', default_branch: 'main' } }, head: { sha: pr.headSha, ref: pr.branch, repo: { full_name: 'csoylu/atlas' } }, number: 195 });
    if (path.includes('/check-runs')) return JSON.stringify({ check_runs: [{ id: 1, name: 'test', status: 'completed', conclusion: pr.ci === 'success' ? 'success' : 'failure' }] });
    if (path === 'repos/csoylu/atlas/pulls/195/merge') {
      pr.state = 'merged';
      pr.mergeSha = 'b'.repeat(40);
      return JSON.stringify({ sha: pr.mergeSha, merged: true });
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  const read = async (repo: string, n: number): Promise<GhPr> => {
    if (repo !== 'csoylu/atlas' || n !== 195) throw new Error(`gh: no PR ${repo}#${n}`);
    return { ...pr };
  };
  return { pr, gh, read, calls, merges: () => calls.filter((c) => c[1]!.endsWith('/merge')) };
}

async function setup(answers: Record<string, Answer>, o: Parameters<typeof launch>[0] = {}) {
  const fake = new Fake(answers);
  const t = await launch({ provider: fake, ...o });
  const events: ServerEvent[] = [];
  t.engine.bus.on((e) => e.type === 'chat.tree' && events.push(e));
  const children = (id: string) => t.call<ChildChat[]>('GET', `/cards/${id}/children`).then((r) => r.body);
  const inbox = () => t.call<Inbox>('GET', '/inbox').then((r) => r.body);
  return { ...t, fake, events, children, inbox };
}

const ASK = { question: 'The mockup is ready. Build it as it is?', options: ['OK, build it', 'Changes…'] };

describe('ask_user: a sub-agent chat asks Master (#544)', () => {
  it('the child waits for you, the question is in the Inbox, one tap answers it and the child carries on', async () => {
    const t = await setup({
      'PARENT-A': (req) => (seen(req, 'BUILT-A') ? text('Parent: done.') : called(req, 'agent_run') ? text('Started.') : [use('agent_run', { prompt: 'JOB-A: make the mockup' })]),
      'JOB-A': (req) => (seen(req, 'OK, build it') ? text('BUILT-A: built as approved.') : called(req, 'ask_user') ? text('I asked the user.') : [use('ask_user', ASK)]),
    });
    const chat = await t.chat();
    await t.say(chat.id, 'PARENT-A: go');
    const kid = await eventually(async () => (await t.children(chat.id)).find((k) => k.state === 'asking') ?? false, { what: 'the child asking' });
    await t.idle(kid.chatId);
    await t.idle(chat.id);
    expect(kid).toMatchObject({ state: 'asking', reason: 'waits for your answer', ask: { question: ASK.question, options: ASK.options, artifact: null, answer: null, answeredAt: null } });
    // ask_user told it to end its turn; no result went up while it asks.
    expect(results(t.fake.calls.filter((c) => c.key === 'JOB-A').at(-1)!.req).at(-1)).toMatch(/^asked the user/);
    expect(t.engine.kanban.messages(chat.id).filter((m) => m.author === 'system' && JSON.stringify(m.content).includes('finished its turn'))).toHaveLength(0);
    // Only a child is offered ask_user and pr_link.
    expect(toolNames(t.fake.calls.find((c) => c.key === 'JOB-A')!.req)).toEqual(expect.arrayContaining(['ask_user', 'pr_link', 'message_parent']));
    expect(toolNames(t.fake.calls.find((c) => c.key === 'PARENT-A')!.req)).not.toEqual(expect.arrayContaining(['ask_user']));
    expect(toolNames(t.fake.calls.find((c) => c.key === 'PARENT-A')!.req)).not.toEqual(expect.arrayContaining(['pr_link']));
    // Inbox → Needs you: the chat, its question, unread.
    const box = await t.inbox();
    expect(box.needsYou).toHaveLength(1);
    expect(box.needsYou[0]).toMatchObject({ card: { id: kid.chatId }, unread: true, ask: { question: ASK.question, options: ASK.options } });
    expect(t.events.some((e) => e.type === 'chat.tree' && e.kind === 'asked' && e.chatId === kid.chatId && e.state === 'asking')).toBe(true);

    // One tap: the option is Master's message in the child.
    await t.say(kid.chatId, 'OK, build it');
    await eventually(() => t.engine.kanban.messages(chat.id).some((m) => JSON.stringify(m.content).includes('Parent: done.')), { what: 'the result up and the parent woken' });
    const after = (await t.children(chat.id))[0]!;
    expect(after).toMatchObject({ state: 'done', ask: { answer: 'OK, build it', answeredAt: expect.any(String) } });
    expect((await t.inbox()).needsYou).toHaveLength(0);
    expect(t.engine.db.prepare('SELECT COUNT(*) FROM chat_wakes WHERE woken_at IS NULL').pluck().get()).toBe(0);
  });

  it('refuses outside a sub-agent chat, a second open question, one option, an unknown artifact', async () => {
    const t = await setup({ 'PARENT-B': () => text('ok'), 'JOB-B': () => text('B result') });
    const chat = await t.chat();
    expect(() => t.engine.children.ask(chat.id, 'q', ['a', 'b'], null)).toThrow(/only in a sub-agent chat/);
    const kid = t.engine.children.spawn(chat.id, 'atlas', 'JOB-B: x', undefined, null).chat.id;
    await eventually(async () => (await t.children(chat.id))[0]?.state === 'done', { what: 'the child done' });
    expect(() => t.engine.children.ask(kid, 'q', ['a', ' a '], null)).toThrow(/at least two distinct answers/);
    expect(() => t.engine.children.ask(kid, 'q', ['a', 'b'], 'doc_nope')).toThrow(/artifact doc_nope does not exist/);
    t.engine.children.ask(kid, 'q', ['a', 'b'], null);
    expect(() => t.engine.children.ask(kid, 'q2', ['a', 'b'], null)).toThrow(/still open/);
    expect((await t.children(chat.id))[0]).toMatchObject({ state: 'asking' });
  });

  it('an open question survives a restart; the answer after it wakes the child (rule 2)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-ask-'));
    const dbFile = join(dataDir, 'atlas.db');
    const answers: Record<string, Answer> = {
      'PARENT-R': (req) => (seen(req, 'R-DONE') ? text('parent saw R') : called(req, 'agent_run') ? text('waiting') : [use('agent_run', { prompt: 'JOB-R' })]),
      'JOB-R': (req) => (seen(req, 'Second one') ? text('R-DONE with the second') : called(req, 'ask_user') ? text('asked') : [use('ask_user', { question: 'Which?', options: ['First one', 'Second one'] })]),
    };
    const start = () => startEngine({ dbFile, dataDir, port: 0, memoryReview: false, manageLocal: false, providers: () => new Fake(answers), env: {}, sandbox: { enabled: false } });
    const first = await start();
    const chat = first.kanban.newChat('atlas');
    first.kanban.appendMessage(chat.id, 'user', 'user', text('PARENT-R: go'));
    first.children.userWrote(chat.id);
    const kid = await eventually(() => first.children.list(chat.id).find((k) => k.state === 'asking') ?? false, { what: 'the child asking' });
    await eventually(() => !first.runner.current(chat.id) && !first.runner.current(kid.chatId));
    await first.stop();
    const second = await start();
    try {
      expect(second.children.list(chat.id)[0]).toMatchObject({ state: 'asking', ask: { question: 'Which?' } });
      expect(second.notifications.inbox().needsYou.map((n) => n.card.id)).toEqual([kid.chatId]);
      second.kanban.appendMessage(kid.chatId, 'user', 'user', text('Second one'));
      second.children.userWrote(kid.chatId);
      await eventually(() => second.kanban.messages(chat.id).some((m) => JSON.stringify(m.content).includes('parent saw R')), { what: 'the parent woken', timeout: 8000 });
      expect(second.children.list(chat.id)[0]).toMatchObject({ state: 'done', ask: { answer: 'Second one' } });
      await eventually(() => !second.runner.current(chat.id) && !second.runner.current(kid.chatId));
    } finally {
      await second.stop();
    }
  });
});

describe('pr_link and Accept → merge (#544)', () => {
  async function withPr() {
    const g = github();
    const t = await setup(
      {
        'PARENT-P': (req) => (seen(req, 'FIXED-P') ? text('Parent: got it.') : called(req, 'agent_run') ? text('Started.') : [use('agent_run', { prompt: 'JOB-P: fix the bug' })]),
        'JOB-P': (req) => (called(req, 'pr_link') ? text(`FIXED-P: ${URL1}`) : [use('pr_link', { prs: [URL1], tests: '22 passed · browserTools.test.ts' })]),
      },
      { prs: { read: g.read, intervalMs: false, validate: { gh: g.gh } } },
    );
    t.engine.db.prepare("UPDATE projects SET repo = 'csoylu/atlas' WHERE id = ?").run('atlas');
    const chat = await t.chat();
    await t.say(chat.id, 'PARENT-P: go');
    const kid = await eventually(async () => (await t.children(chat.id)).find((k) => k.state === 'done') ?? false, { what: 'the child done' });
    await t.idle(chat.id);
    await t.engine.prs.poll();
    return { t, g, chat, kidId: kid.chatId, kids: () => t.children(chat.id) };
  }

  it('a child links its PR: read from GitHub like a task’s, on ChildChat; with no workflow listening, no PR events and no review', async () => {
    const { t, kidId, kids } = await withPr();
    const pr = (await kids())[0]!.prs[0]!;
    expect(pr).toMatchObject({ number: 195, url: URL1, headSha: SHA, ci: 'success', qa: null, additions: 94, deletions: 9, files: 5, tests: '22 passed · browserTools.test.ts', checkedAt: expect.any(String) });
    expect(acceptRefusal(pr)).toBe('QA has not validated PR #195 yet');
    expect(t.engine.kanban.get(kidId)).toMatchObject({ board: 'direct', status: expect.not.stringMatching(/review/) });
    expect(t.engine.db.prepare("SELECT COUNT(*) FROM workflow_events WHERE source = 'pr'").pluck().get()).toBe(0);
    // Outside a sub-agent chat, or another repo: refused.
    const chat = await t.chat();
    expect(() => t.engine.kanban.linkChatPrs(chat.id, [URL1], null)).toThrow(/only in a sub-agent chat/);
    expect(() => t.engine.kanban.linkChatPrs(kidId, ['https://github.com/other/repo/pull/1'], null)).toThrow(/not in csoylu\/atlas/);
  });

  it('Accept merges only once CI is green and QA passed, on the head Master saw', async () => {
    const { t, g, kidId, kids } = await withPr();
    const accept = (body: unknown) => t.call<{ merged: string; message?: string; error?: string }>('POST', `/cards/${kidId}/accept`, body);
    // QA not passed: refused, nothing merged.
    let r = await accept({ number: 195, sha: SHA });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/QA has not validated PR #195 yet: Accept merges only once QA passed/);
    // QA passed but CI went red since the last read: GitHub now refuses.
    g.pr.qa = 'success';
    await t.engine.prs.poll();
    g.pr.ci = 'failure';
    r = await accept({ number: 195, sha: SHA });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/CI failed on PR #195/);
    g.pr.ci = 'success';
    // A head Master did not see.
    r = await accept({ number: 195, sha: 'c'.repeat(40) });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/a commit was pushed since you looked/);
    // Bad input, a PR not linked.
    expect((await accept({ number: 195 })).status).toBe(400);
    expect((await accept({ number: 7, sha: SHA })).status).toBe(404);
    expect(g.merges()).toHaveLength(0);
    // Everything green: merged at that sha.
    r = await accept({ number: 195, sha: SHA });
    expect(r.status).toBe(200);
    expect(r.body.merged).toMatch(/^PR #195 merged into main/);
    expect(g.merges()).toEqual([['api', 'repos/csoylu/atlas/pulls/195/merge', '-X', 'PUT', '-f', `sha=${SHA}`, '-f', 'merge_method=merge']]);
    expect((await kids())[0]!.prs[0]).toMatchObject({ state: 'merged' });
    expect(t.engine.kanban.eventCount(kidId, 'pr_merged')).toBe(1);
    // Twice: refused, it is merged.
    expect((await accept({ number: 195, sha: SHA })).status).toBe(409);
  });

  it('Accept is refused on a chat with no PR waiting, and no agent tool reaches it', async () => {
    const { t } = await withPr();
    const other = await testChat(t.engine, { project: 'home', title: 'x' });
    expect((await t.call('POST', `/cards/${other.id}/accept`, { number: 195, sha: SHA })).status).toBeGreaterThanOrEqual(400);
    // No tool of any chat offers a merge: the tree tools are agent_run, message_parent, ask_user and pr_link.
    const names = new Set(t.fake.calls.flatMap((c) => toolNames(c.req)));
    expect([...names].filter((n) => /accept|merge/i.test(n))).toEqual([]);
  });
});

/** acceptRefusal, the gate the UI greys Accept with and the engine checks (shared). */
describe('acceptRefusal (#544)', () => {
  const base: CardPr = { repo: 'csoylu/atlas', number: 3, url: 'u', branch: 'b', base: 'main', headSha: SHA, state: 'open', mergeSha: null, mergeable: true, ci: 'success', ciFailed: null, qa: 'success', qaDescription: null, checkedAt: 'x', error: null, errorSince: null, reviewedSha: null, additions: null, deletions: null, files: null, tests: null };
  it('passes only an open PR, read, no conflict, CI green, QA success', () => {
    expect(acceptRefusal(base)).toBeNull();
    expect(acceptRefusal({ ...base, state: 'merged' })).toMatch(/is merged/);
    expect(acceptRefusal({ ...base, checkedAt: null })).toMatch(/not read/);
    expect(acceptRefusal({ ...base, mergeable: false })).toMatch(/conflicts/);
    expect(acceptRefusal({ ...base, ci: 'pending' })).toMatch(/CI has not passed/);
    expect(acceptRefusal({ ...base, qa: 'failure', qaDescription: 'zurich: broken' })).toBe('QA failed PR #3: zurich: broken');
    expect(acceptRefusal({ ...base, qa: 'pending' })).toMatch(/QA has not validated/);
  });
});
