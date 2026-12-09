import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventually } from '../test/kit/index.ts';
import { reviewWorkflowOf } from './reviewFlow.ts';
import { HEAD, URL, atStep, byAgent, card, clock, ended, fakeGitHub, lastRun, notes, path, setupReview as setup, text, verdict, type E } from '../test/reviewKit.ts';
import { combineChecks, failedCheck, parsePrUrl, UNREADABLE_NOTIFY_MS } from './prs.ts';

/**
 * Pull requests linked to chats (pr_link) and their review by the project's Review workflow (#263, #561, design §9):
 * CI finished → green, no conflict? → the review step's model in a « Review · PR N » chat → merge; every negative exit
 * → back to the chat with the reason. The engine, the model (FakeProvider) and GitHub (one fake behind both the PR
 * reader and the gate's `gh api`) are the real wiring. The workflow's own tests: reviewFlow.test.ts; the review chat
 * and Accept: chatReview.test.ts.
 */

const FULL = [['trigger', 'start'], ['ci', 'event'], ['checks', 'yes'], ['review', 'approved'], ['merge', 'merged']];
/** What the workflow told the chat, as text. */
const lastNote = (e: E, chatId: string) => JSON.stringify(notes(e, chatId).at(-1)?.content ?? null);

describe('pull requests linked to chats, reviewed by the Review workflow (#263, #562)', () => {
  it('parses PR urls and combines check runs', () => {
    expect(parsePrUrl('https://github.com/csoylu/atlas/pull/41/files')).toEqual({ repo: 'csoylu/atlas', number: 41, url: URL });
    expect(() => parsePrUrl('https://gitlab.com/x/y/merge_requests/1')).toThrow(/not a GitHub pull request url/);
    expect(combineChecks([])).toBe(null);
    expect(combineChecks([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }])).toBe('success');
    expect(combineChecks([{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'success' }])).toBe('pending');
    expect(combineChecks([{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'failure' }])).toBe('failure');
    // #238: the red check, named and linked, for the builder's note.
    expect(failedCheck([{ name: 'lint', status: 'completed', conclusion: 'success' }, { name: 'test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/o/r/runs/2' }])).toEqual({ name: 'test', url: 'https://github.com/o/r/runs/2' });
    expect(failedCheck([{ name: 'test', status: 'completed', conclusion: 'success' }])).toBe(null);
  });

  it("the full path: CI green → the review model in its own chat → merged by the workflow; GitHub's next read changes nothing", async () => {
    const gh = fakeGitHub();
    const { e, idle } = await setup({ gh, script: byAgent([verdict('ok', 'tests and build checked'), text('validated')]) });
    const c = await card(e);
    e.kanban.linkChatPrs(c.id, [URL], 'engine + tests');
    await atStep(e, c.id, 'ci');
    gh.pr.ci = 'success';
    await e.prs.poll();
    const run = await ended(e, c.id);
    expect(run.state).toBe('done');
    expect(path(run)).toEqual(FULL);
    expect(run.steps!.find((s) => s.nodeId === 'review')!.summary).toContain('tests and build checked');
    // The workflow's merge is pinned to the reviewed sha.
    expect(gh.merges()).toEqual([expect.stringContaining(`sha=${HEAD}`)]);
    await idle(c.id);
    await e.prs.poll();
    expect(e.db.prepare('SELECT COUNT(*) AS n FROM workflow_runs WHERE subject_card = ?').get(c.id)).toEqual({ n: 1 });
  });

  it('each negative exit goes back to the chat with the reason: CI red, conflict, timed out, changes asked', { timeout: 30_000 }, async () => {
    const gh = fakeGitHub();
    const { e, idle } = await setup({ gh, script: byAgent([verdict('fail', 'the limit has no test', { sha: 'eeeeeee1111' }), text('changes asked')]) });
    const c = await card(e);
    const again = async (sha: string) => {
      gh.pr = { ...gh.pr, headSha: sha, ci: 'pending', mergeable: true, qa: null, ciFailed: null };
      const before = lastRun(e, c.id)?.id;
      e.kanban.linkChatPrs(c.id, [URL], 'fixed');
      await eventually(() => (lastRun(e, c.id)?.id !== before ? lastRun(e, c.id) : null), { what: 'a new Review run' });
      await atStep(e, c.id, 'ci');
    };
    const back = async (what: string) => {
      const r = await ended(e, c.id, what);
      expect(r.steps!.at(-1)).toMatchObject({ nodeId: 'back', exit: 'done' });
      await idle(c.id);
      return r;
    };

    // CI red: the note names the check and links its log (#238).
    await again('bbbbbbb1111');
    gh.pr = { ...gh.pr, ci: 'failure', ciFailed: { name: 'test', url: 'https://github.com/csoylu/atlas/actions/runs/9/job/1' } };
    await e.prs.poll();
    expect(path(await back('CI red'))).toEqual([['trigger', 'start'], ['ci', 'event'], ['checks', 'no'], ['back', 'done']]);
    expect(lastNote(e, c.id)).toContain('pr.ci = « failure » ✗');
    expect(lastNote(e, c.id)).toContain('failing check: test (https://github.com/csoylu/atlas/actions/runs/9/job/1)');

    // A conflict: GitHub runs no CI on it, the wait ends at once.
    await again('ccccccc1111');
    gh.pr = { ...gh.pr, mergeable: false };
    await e.prs.poll();
    expect(path(await back('conflict'))).toEqual([['trigger', 'start'], ['ci', 'event'], ['checks', 'no'], ['back', 'done']]);
    expect(lastNote(e, c.id)).toContain('pr.conflict = « yes » ✗');

    // CI never finishes in 2 h: timed out (the stored deadline moved to the past).
    await again('ddddddd1111');
    await e.prs.poll();
    e.db.prepare("UPDATE workflow_run_steps SET deadline_at = '2000-01-01T00:00:00.000Z' WHERE run_id = ? AND node_id = 'ci'").run(lastRun(e, c.id)!.id);
    e.workflows.tick();
    expect(path(await back('timed out'))).toEqual([['trigger', 'start'], ['ci', 'timed out'], ['back', 'done']]);
    expect(lastNote(e, c.id)).toContain('CI finished on the PR: timed out');

    // Changes asked: the reviewer's reason, in its words.
    await again('eeeeeee1111');
    gh.pr = { ...gh.pr, ci: 'success' };
    await e.prs.poll();
    expect(path(await back('changes asked'))).toEqual([['trigger', 'start'], ['ci', 'event'], ['checks', 'yes'], ['review', 'changes asked'], ['back', 'done']]);
    expect(lastNote(e, c.id)).toContain('the limit has no test');
    expect(gh.merges()).toEqual([]);
  });

  it('GitHub unreadable: nothing moves; one Inbox item after 15 min; merged meanwhile → the run stops when it reads again', async () => {
    const { e, gh } = await setup();
    const c = await card(e);
    e.kanban.linkChatPrs(c.id, [URL], 'engine + tests');
    await atStep(e, c.id, 'ci');
    await e.prs.poll(); // one good read
    gh.down = 'gh: not logged in';
    gh.pr = { ...gh.pr, state: 'merged', mergeSha: 'e96a8e2ffff' }; // merged from a terminal, we can't see it
    await e.prs.poll();
    expect(e.kanban.get(c.id).prs[0]).toMatchObject({ error: 'gh: not logged in', state: 'open' });
    expect(lastRun(e, c.id)!.state).not.toBe('stopped');
    const unreadable = () => e.notifications.inbox().updates.filter((u) => u.kind === 'github.unreadable');
    expect(unreadable()).toEqual([]);

    clock.now += UNREADABLE_NOTIFY_MS + 1000;
    await e.prs.poll();
    await e.prs.poll();
    expect(unreadable()).toMatchObject([{ kind: 'github.unreadable', title: "Atlas can't read GitHub: gh: not logged in" }]);

    gh.down = null;
    await e.prs.poll();
    await eventually(() => lastRun(e, c.id)?.state === 'stopped', { what: 'the run stopped' });
    expect(lastRun(e, c.id)!.reason).toContain('PR #41 was merged on GitHub outside the workflow');
  });

  it('a PR closed without merging: the Review run stops', async () => {
    const { e, gh } = await setup();
    const c = await card(e);
    e.kanban.linkChatPrs(c.id, [URL], 'x');
    await atStep(e, c.id, 'ci');
    gh.pr = { ...gh.pr, state: 'closed' };
    await e.prs.poll();
    await eventually(() => lastRun(e, c.id)?.state === 'stopped', { what: 'the run stopped' });
    expect(lastRun(e, c.id)!.reason).toContain('PR #41 was closed on GitHub outside the workflow');
  });

  it('pr_link refuses a PR of another repo than the project’s, and a project without a repo', async () => {
    const { e } = await setup();
    const c = await card(e);
    expect(() => e.kanban.linkChatPrs(c.id, ['https://github.com/datinel/datinel/pull/7'], 'x')).toThrow(/is not in csoylu\/atlas, the repo of project Atlas/);
    const other = e.projects.create({ name: 'Notes' });
    const n = e.kanban.newChat(other.id);
    expect(() => e.kanban.linkChatPrs(n.id, [URL], 'x')).toThrow(/project Notes has no GitHub repo/);
    expect(reviewWorkflowOf(e.db, other.id)).toBe(null);
  });
});

describe('a restart in every state of a review (#263, rule 2)', () => {
  it('resumes the Review run from the store: the same run goes on, the review runs once, a merge while down stops it', { timeout: 30_000 }, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-prs-'));
    const dbFile = join(dataDir, 'atlas.db');
    const gh = fakeGitHub();
    let t = await setup({ dbFile, dataDir, gh, script: byAgent([]) });
    const c = await card(t.e);
    t.e.kanban.linkChatPrs(c.id, [URL], 'engine + tests');
    await atStep(t.e, c.id, 'ci');
    const before = lastRun(t.e, c.id)!;
    await t.e.stop();

    // Waiting on CI across the restart: the same run goes on when CI finishes, the review runs once.
    gh.pr.ci = 'success';
    t = await setup({ dbFile, dataDir, gh, script: byAgent([verdict('fail', 'tests red'), text('changes asked')]) });
    await t.e.prs.poll();
    const r = await ended(t.e, c.id);
    expect(r.id).toBe(before.id);
    expect(path(r).slice(-2)).toEqual([
      ['review', 'changes asked'],
      ['back', 'done'],
    ]);
    await t.idle(c.id);
    await t.e.stop();
    t = await setup({ dbFile, dataDir, gh, script: byAgent([]) });
    await t.e.prs.poll();
    expect(notes(t.e, c.id).filter((m) => JSON.stringify(m.content).includes('tests red'))).toHaveLength(1);

    // Linked again, merged while the engine was down: the run stops at the first poll after the restart.
    gh.pr.ci = 'pending';
    t.e.kanban.linkChatPrs(c.id, [URL], 'fixed');
    await eventually(() => (lastRun(t.e, c.id)?.id !== before.id ? lastRun(t.e, c.id) : null), { what: 'a second run' });
    await atStep(t.e, c.id, 'ci');
    await t.e.stop();
    gh.pr = { ...gh.pr, headSha: 'ddddddd4444', state: 'merged', mergeSha: 'fffffff0000' };
    t = await setup({ dbFile, dataDir, gh, script: byAgent([]) });
    await t.e.prs.poll();
    await eventually(() => lastRun(t.e, c.id)?.state === 'stopped', { what: 'the run stopped' });
  });
});
