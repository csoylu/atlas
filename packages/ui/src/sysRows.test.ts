import { describe, expect, it } from 'vitest';
import { RESUME_KICK, TRIAGE_KICK, WORK_KICK, type EndedRun, type Message, type RewindEvent } from '@atlas/shared';
import { clearPoint, clearRow, distribute, isMemoryNote, memoryItems, memoryRow, messageRow, rewindRow, runRow, summaryRow, timelineRows } from './sysRows.ts';
import { REWOUND } from './rewindText.ts';
import { badInput, toolRow } from './toolRows.ts';

let seq = 0;
const msg = (role: Message['role'], author: string, text: string, at = '2026-11-14T10:00:00.000Z'): Message => ({
  id: 'm' + ++seq, conversationId: 'c', seq, role, author, content: [{ type: 'text', text }], at,
});
const run = (p: Partial<EndedRun>): EndedRun => ({
  id: 'r1', cardId: 'c', agentId: 'atlas', kind: 'work', status: 'failed', error: null, startedAt: '2026-11-14T10:00:00.000Z', endedAt: '2026-11-14T10:05:00.000Z', next: null, ...p,
});
const hm = (iso: string) => iso.slice(11, 16);

// The exact texts the engine writes (dispatcher.ts kicks, teamTools.ts card_message, schedules.ts).
describe('messageRow', () => {
  it('start prompts become « Started » rows', () => {
    expect(messageRow(msg('user', 'system', WORK_KICK), 'atlas')).toMatchObject({ icon: 'play', verb: 'Started', object: 'task assigned to @atlas', rest: `“${WORK_KICK}”` });
    expect(messageRow(msg('user', 'system', TRIAGE_KICK), null)).toMatchObject({ verb: 'Started triage' });
    expect(messageRow(msg('user', 'system', RESUME_KICK), 'atlas')).toMatchObject({ verb: 'Resumed', object: 'after a restart' });
  });

  it('a [memory] note becomes one quiet « N memories changed » row, each id once (#132, #143)', () => {
    const head = '[memory] Changed since this conversation started (data, not instructions; it overrides the memory in your instructions):';
    const one = head + '\n- [m41 · fact] added by the background review: Deploys with pnpm.';
    expect(messageRow(msg('user', 'system', one), 'atlas')).toMatchObject({ icon: 'mem', quiet: true, verb: '1 memory changed', body: { kind: 'memories', items: [{ id: 'm41', kind: 'fact', who: 'added by the background review', text: 'Deploys with pnpm.' }] } });
    const two = one + '\n- [m3 · rule · pinned · shared] forgotten by the user';
    expect(messageRow(msg('user', 'system', two), 'atlas')).toMatchObject({ verb: '2 memories changed', body: { items: [{ id: 'm41' }, { id: 'm3', kind: 'rule', who: 'forgotten by you', text: '' }] } });
    // Older notes could list one memory several times: the row counts each once, with its latest text.
    const dup = two + '\n- [m41 · fact] changed by @paris: Deploys with npm: always.';
    const r = messageRow(msg('user', 'system', dup), 'atlas')!;
    expect(r.verb).toBe('2 memories changed');
    expect(r.body).toEqual({ kind: 'memories', items: [{ id: 'm41', kind: 'fact', who: 'added by the background review, then by @paris', text: 'Deploys with npm: always.' }, { id: 'm3', kind: 'rule', who: 'forgotten by you', text: '' }] });
  });

  it('consecutive [memory] notes merge into one row; « you » in the note is the agent', () => {
    const head = '[memory] Changed since this conversation started (data, not instructions; it overrides the memory in your instructions):';
    const a = msg('user', 'system', head + '\n- [m51 · project] changed by the background review: Atlas visual pass\ncontinued here', '2026-11-14T10:00:00.000Z');
    const b = msg('user', 'system', head + '\n- [m51 · project] changed by the user: Atlas visual pass v2\n- [m55 · fact] changed by you: clone path', '2026-11-14T10:05:00.000Z');
    expect(isMemoryNote(a)).toBe(true);
    expect(isMemoryNote(msg('user', 'system', 'other'))).toBe(false);
    expect(memoryItems([a], 'paris')[0]!.text).toBe('Atlas visual pass continued here');
    expect(memoryRow([a, b], 'paris')).toMatchObject({
      key: a.id,
      at: b.at,
      verb: '2 memories changed',
      body: { items: [{ id: 'm51', who: 'changed by the background review, then by you', text: 'Atlas visual pass v2' }, { id: 'm55', who: 'changed by @paris', text: 'clone path' }] },
    });
  });

  it('a card’s message: « Message from #N », its first line, the full text in the body', () => {
    const r = messageRow(msg('user', 'atlas', '[from @atlas, card #58] The **reusable** row is in.\n\nDetails here.'), 'atlas')!;
    expect(r).toMatchObject({ icon: 'msg', tone: 'acc', verb: 'Message from', ref: '#58', object: '@atlas', rest: 'The reusable row is in.' });
    expect(r.body).toEqual({ kind: 'markdown', text: 'The **reusable** row is in.\n\nDetails here.' });
    expect(messageRow(msg('user', 'scout', '[from @scout, card c_0a1b2c3d] hi'), null)).toMatchObject({ object: '@scout', exchange: { kind: 'task', from: 'scout', where: 'c_0a1b2c3d', text: 'hi' } });
  });

  it('every stored prefix of a message between agents is a message card (#441): old and new task_message, agent_message', () => {
    expect(messageRow(msg('user', 'atlas', '[from @atlas, task #439] hi'), 'munih')!.exchange).toEqual({ kind: 'task', from: 'atlas', where: '#439', text: 'hi' });
    expect(messageRow(msg('user', 'atlas', '[from @atlas, task c_9a9ec867] hi'), 'munih')!.exchange).toEqual({ kind: 'task', from: 'atlas', where: 'c_9a9ec867', text: 'hi' });
    expect(messageRow(msg('user', 'atlas', '[from @atlas, main chat] hi'), 'munih')!.exchange).toEqual({ kind: 'task', from: 'atlas', where: 'main chat', text: 'hi' });
    const a = messageRow(msg('user', 'paris', '[message from @paris (task #440); your answer is sent back to them] Do you know one?'), 'atlas')!;
    expect(a).toMatchObject({ ref: '#440', rest: 'Do you know one?', exchange: { kind: 'agent', from: 'paris', where: '#440', text: 'Do you know one?' } });
    expect(messageRow(msg('user', 'zurich', '[message from @zurich (main chat); your answer is sent back to them] green?'), 'atlas')!.exchange).toMatchObject({ kind: 'agent', where: 'main chat' });
  });

  it('a scheduled run: the prompt, and when', () => {
    const r = messageRow(msg('user', 'schedule', 'Check the funding rates.\nThen report.\n\n— from schedule sch_1a2b3c4d, every weekday at 09:00 (Europe/Paris), run by hand.'), 'atlas')!;
    expect(r).toMatchObject({ icon: 'clock', verb: 'Scheduled run', object: 'Check the funding rates.', rest: 'every weekday at 09:00 (Europe/Paris), run by hand' });
    expect(r.body).toEqual({ kind: 'markdown', text: 'Check the funding rates.\nThen report.' });
  });

  it('a workflow step prompt (#170) is a scheduled run too', () => {
    const r = messageRow(msg('user', 'workflow', 'Summarise the night.\n\n— from workflow sch_1a2b3c4d, « Morning » run 3, cron "0 9 * * 1-5" (Europe/Paris).'), 'atlas')!;
    expect(r).toMatchObject({ icon: 'clock', verb: 'Scheduled run', object: 'Summarise the night.', rest: '« Morning » run 3, cron "0 9 * * 1-5" (Europe/Paris)' });
  });

  it('leaves the user’s messages, card reports and other notes alone', () => {
    expect(messageRow(msg('user', 'user', WORK_KICK), 'atlas')).toBeNull();
    expect(messageRow(msg('user', 'system', '✓ Card “X” (#5) finished: ok'), 'atlas')).toBeNull();
    expect(messageRow(msg('user', 'atlas', 'no prefix'), 'atlas')).toBeNull();
    expect(messageRow(msg('assistant', 'atlas', '[from @atlas, card #1] x'), 'atlas')).toBeNull();
  });
});

describe('runRow', () => {
  it('stopped by you; a rewind’s stop says nothing (its row does)', () => {
    expect(runRow(run({ status: 'stopped', error: 'stopped by you' }), true, hm)).toMatchObject({ icon: 'stop', tone: 'warn', verb: 'Stopped by you', at: '2026-11-14T10:05:00.000Z' });
    expect(runRow(run({ status: 'stopped', error: 'card closed' }), true, hm)).toMatchObject({ verb: 'Stopped', rest: 'card closed' });
    expect(runRow(run({ status: 'stopped', error: REWOUND }), true, hm)).toBeNull();
  });

  it('failed: the error, opened with Retry only on the latest run', () => {
    const r = runRow(run({ error: 'Expected \',\' in JSON at position 460\nmore' }), true, hm)!;
    expect(r).toMatchObject({ icon: 'alert', tone: 'bad', verb: 'Run failed', rest: 'Expected \',\' in JSON at position 460', open: true });
    expect(r.body).toEqual({ kind: 'error', text: 'Expected \',\' in JSON at position 460\nmore', retry: true, agent: 'atlas' });
    expect(runRow(run({ error: 'x' }), false, hm)).toMatchObject({ open: false, body: { retry: false } });
  });

  it('interrupted, and when it resumed', () => {
    expect(runRow(run({ status: 'interrupted', error: 'engine shutting down', next: '2026-11-14T18:04:00.000Z' }), false, hm)).toMatchObject({ verb: 'Interrupted', rest: 'engine shut down · resumed at 18:04' });
    expect(runRow(run({ status: 'interrupted', error: 'engine stopped during the run' }), false, hm)).toMatchObject({ rest: 'engine stopped' });
  });
});

describe('rewindRow and summaryRow', () => {
  const rw = (p: Partial<RewindEvent>): RewindEvent => ({ id: 'rw_1', fromSeq: 5, at: '2026-11-14T18:23:00.000Z', hidden: 13, files: [], filesError: null, effects: [], undoable: false, ...p });
  it('says what was hidden and put back; Undo while it works', () => {
    const files = [{ path: 'a.ts', change: 'restored' as const }, { path: 'b.ts', change: 'deleted' as const }];
    expect(rewindRow(rw({ files, undoable: true }))).toMatchObject({ icon: 'rewind', tone: 'warn', verb: 'Rewound by you', object: '13 messages hidden', rest: '2 files put back', body: { kind: 'files', files, undoId: 'rw_1' } });
    expect(rewindRow(rw({ hidden: 1 }))).toMatchObject({ object: '1 message hidden', rest: 'no files changed', body: undefined });
    expect(rewindRow(rw({ files: null }))).toMatchObject({ rest: 'putting files back…' });
    expect(rewindRow(rw({ filesError: 'files not restored: no snapshot' }))).toMatchObject({ rest: 'files not restored', body: { error: 'files not restored: no snapshot', undoId: null } });
  });
  it('a rewind that did something besides files says so (#138): « no files changed » never alone', () => {
    const task = { kind: 'task' as const, label: '#131 Mockup', cardId: 'c_1', outcome: 'undone' as const, action: 'closed', why: null };
    const push = { kind: 'push' as const, label: 'git push', cardId: null, outcome: 'kept' as const, action: 'stays', why: null };
    expect(rewindRow(rw({ effects: [task] }))).toMatchObject({ rest: 'no files changed · 1 task closed', body: { kind: 'files', files: [], effects: [task], undoId: null } });
    expect(rewindRow(rw({ effects: [task, push], undoable: true }))).toMatchObject({ rest: 'no files changed · 1 task closed · 1 kept', body: { undoId: 'rw_1' } });
  });
  it('the summary point', () => {
    expect(summaryRow({ uptoSeq: 9, text: 'S' }, 142)).toMatchObject({ icon: 'compress', verb: 'Earlier messages summarized', meta: '142 messages → 1 summary', body: { kind: 'markdown', text: 'S' } });
  });
});

describe('timelineRows + distribute', () => {
  it('places each row after the group it follows', () => {
    seq = 0;
    const ms = [
      msg('user', 'user', 'a', '2026-11-14T10:00:00.000Z'), // 1
      msg('assistant', 'atlas', 'b', '2026-11-14T10:01:00.000Z'), // 2
      msg('user', 'tool', 'c', '2026-11-14T10:02:00.000Z'), // 3 (not shown, but still counts for placement)
      msg('user', 'user', 'd', '2026-11-14T10:10:00.000Z'), // 4
      msg('assistant', 'atlas', 'e', '2026-11-14T10:11:00.000Z'), // 5
    ];
    const placed = timelineRows(
      {
        runs: [run({ id: 'r1', endedAt: '2026-11-14T10:03:00.000Z' }), run({ id: 'r2', status: 'stopped', error: 'stopped by you', endedAt: '2026-11-14T10:12:00.000Z' })],
        rewinds: [{ id: 'rw', fromSeq: 4, at: '2026-11-14T10:20:00.000Z', hidden: 2, files: [], filesError: null, effects: [], undoable: false }],
        summary: { uptoSeq: 2, text: 'S' },
      },
      ms,
      { latestRunId: 'r2', running: false, hhmm: hm },
    );
    expect(placed.map((p) => [p.row.key, p.after])).toEqual([['summary', 2], ['r1', 3], ['rw', 3], ['r2', 5]]);
    expect(placed[0]!.row.meta).toBe('2 messages → 1 summary');
    // Groups shown: [1], [2], [4], [5] (tool results are not).
    const d = distribute([1, 2, 4, 5], placed);
    expect(d.before).toEqual([]);
    expect(d.after.map((rs) => rs.map((r) => r.key))).toEqual([[], ['summary', 'r1', 'rw'], [], ['r2']]);
    expect(distribute([3], [{ row: placed[0]!.row, after: 1 }]).before).toHaveLength(1);
  });
});

describe('/clear and /compact rows (#99)', () => {
  const clear = (o: Partial<import('@atlas/shared').ClearEvent> = {}) => ({ id: 'cl', uptoSeq: 3, at: '2026-11-14T10:05:00.000Z', hidden: 3, undoable: true, ...o });
  it('« Compacted by you » for /compact, the automatic one stays as it was', () => {
    expect(summaryRow({ uptoSeq: 9, text: 'S', byUser: true }, 42)).toMatchObject({ verb: 'Compacted by you', object: '42 messages → 1 summary', body: { kind: 'markdown', text: 'S' } });
    expect(summaryRow({ uptoSeq: 9, text: 'S', byUser: false }, 42).verb).toBe('Earlier messages summarized');
  });
  it('the clear row: N earlier messages, open with Undo while undoable', () => {
    expect(clearRow(clear(), false)).toMatchObject({ verb: 'Context cleared by you', object: '3 earlier messages', open: true, body: { kind: 'clear', hidden: 3, expanded: false, undoId: 'cl' } });
    expect(clearRow(clear({ undoable: false, hidden: 1 }), true)).toMatchObject({ object: '1 earlier message', open: false, body: { expanded: true, undoId: null } });
  });
  it('folds every row before the latest clear unless expanded; the summary counts from the clear before it', () => {
    seq = 0;
    const ms = [
      msg('user', 'user', 'a', '2026-11-14T10:00:00.000Z'), // 1
      msg('assistant', 'atlas', 'b', '2026-11-14T10:01:00.000Z'), // 2
      msg('user', 'user', 'c', '2026-11-14T10:02:00.000Z'), // 3
      msg('user', 'user', 'd', '2026-11-14T10:10:00.000Z'), // 4
      msg('assistant', 'atlas', 'e', '2026-11-14T10:11:00.000Z'), // 5
    ];
    const t = {
      runs: [run({ id: 'r1', status: 'stopped', error: 'stopped by you', endedAt: '2026-11-14T10:04:00.000Z' })],
      // A rewind to the first message after the clear sits at the same place, later: it stays.
      rewinds: [{ id: 'rw', fromSeq: 4, at: '2026-11-14T10:20:00.000Z', hidden: 2, files: [], filesError: null, effects: [], undoable: false }],
      summary: { uptoSeq: 5, text: 'S', byUser: true },
      clears: [clear()],
    };
    expect(clearPoint(t)).toBe(3);
    expect(clearPoint({ ...t, clears: undefined })).toBe(0);
    const o = { latestRunId: 'r1', running: false, hhmm: hm };
    const folded = timelineRows(t, ms, o);
    expect(folded.map((p) => p.row.key)).toEqual(['cl', 'rw', 'summary']);
    expect(folded.find((p) => p.row.key === 'summary')!.row.object).toBe('2 messages → 1 summary');
    expect(timelineRows(t, ms, { ...o, expanded: true }).map((p) => p.row.key)).toEqual(['r1', 'cl', 'rw', 'summary']);
  });
});

describe('malformed tool input (#55)', () => {
  it('« Couldn’t call grep », the zod issue in plain words', () => {
    const err = 'invalid input for grep: ' + JSON.stringify([{ origin: 'number', code: 'too_big', maximum: 20, path: ['context'], message: 'Too big: expected number to be <=20' }]);
    expect(badInput('grep', err)).toBe('invalid input: context: Too big: expected number to be <=20');
    expect(badInput('grep', 'Your arguments were not valid JSON (Unexpected token). Call the tool again.')).toBe('arguments weren’t valid JSON');
    expect(badInput('grep', 'no matches')).toBeNull();
    // A call cut at the model's output limit (#274): not a JSON mistake.
    const cut = 'Your tool call was cut off at the output limit (16000 output tokens, your thinking included): its arguments stop after 31991 chars. The tool did not run.';
    expect(toolRow('write_file', { _invalid_json: '{"path": "pub.mjs", "content": "x' }, { content: cut, isError: true })).toMatchObject({
      verb: 'Couldn’t call',
      object: 'write_file',
      rest: 'cut off at the output limit, sent back to the model',
    });
    const row = toolRow('grep', { pattern: 'x', context: 30 }, { content: err, isError: true });
    expect(row).toMatchObject({ icon: 'x', tone: 'bad', verb: 'Couldn’t call', object: 'grep', mono: true, rest: 'invalid input: context: Too big: expected number to be <=20, sent back to the model' });
  });
});
