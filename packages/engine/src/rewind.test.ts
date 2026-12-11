import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, RewindPreview, RewindResult, Timeline } from '@atlas/shared';
import type { FakeProvider } from './providers/fake.ts';
import { eventually, launch } from '../test/kit/index.ts';
import { buildMessages } from './context.ts';
import type { ModelRequest } from './providers/types.ts';

const json = { 'content-type': 'application/json' };

/** A Home chat's engine: every Home chat shares the project's one folder (`work`), like a project without a repo. */
async function setup(script: ConstructorParameters<typeof FakeProvider>[0], o: { dataDir?: string; dbFile?: string } = {}) {
  const l = await launch({ script, ...o });
  const { fake, dataDir } = l;
  const u = l.api;
  const work = l.workdir;
  const file = (p: string) => (existsSync(join(work, p)) ? readFileSync(join(work, p), 'utf8') : null);
  const e = l.engine;
  const say = async (cardId: string, text: string) => {
    const r = await fetch(u + `/cards/${cardId}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text }) });
    expect(r.status).toBe(201);
  };
  const idle = (cardId: string) => expect.poll(() => e.runner.current(cardId), { timeout: 8000 }).toBeNull();
  const rewind = async (cardId: string, seq: number) =>
    (await (await fetch(u + `/cards/${cardId}/rewind`, { method: 'POST', headers: json, body: JSON.stringify({ seq }) })).json()) as RewindResult;
  const undo = (id: string) => fetch(u + `/rewinds/${id}/undo`, { method: 'POST' });
  const chat = () => l.chat();
  return { fake, e, u, work, dataDir, file, say, idle, rewind, undo, chat };
}
const write = (cmd: string) => [{ type: 'tool_use' as const, id: 't' + Math.random().toString(36).slice(2, 8), name: 'shell', input: { command: cmd } }];
const text = (t: string) => [{ type: 'text' as const, text: t }];
const userTexts = (ms: Message[]) => ms.filter((m) => m.author === 'user').map((m) => (m.content[0] as { text: string }).text);

describe('rewind', () => {
  it('« Rewind to here » hides that message and the rest, restores the files, and Undo brings both back', async () => {
    const t = await setup([write('echo one > a.txt'), text('wrote one'), write('echo two > a.txt && echo new > b.txt && rm keep.txt'), text('wrote two')]);
    writeFileSync(join(t.work, 'keep.txt'), 'keep');
    const c = await t.chat();
    await t.say(c.id, 'write one');
    await t.idle(c.id);
    await t.say(c.id, 'write two');
    await t.idle(c.id);
    expect([t.file('a.txt'), t.file('b.txt'), t.file('keep.txt')]).toEqual(['two\n', 'new\n', null]);
    const second = t.e.kanban.messages(c.id).filter((m) => m.author === 'user')[1]!;

    const preview = (await (await fetch(t.u + `/cards/${c.id}/rewind?seq=${second.seq}`)).json()) as RewindPreview;
    expect(preview).toMatchObject({ seq: second.seq, hidden: 3, filesError: null });
    expect(preview.files).toEqual([
      { path: 'a.txt', change: 'restored' },
      { path: 'b.txt', change: 'deleted' },
      { path: 'keep.txt', change: 'recreated' },
    ]);

    const r = (await t.rewind(c.id, second.seq))!;
    expect(r).toMatchObject({ text: 'write two', hidden: 3, filesError: null });
    expect(r.files).toHaveLength(3);
    expect([t.file('a.txt'), t.file('b.txt'), t.file('keep.txt')]).toEqual(['one\n', null, 'keep']);
    // Gone from the chat and the model's view; still in the transcript, marked.
    expect(userTexts(t.e.kanban.messages(c.id))).toEqual(['write one']);
    expect(userTexts(t.e.kanban.messages(c.id, { rewound: true }))).toEqual(['write one', 'write two']);
    expect(t.e.kanban.messages(c.id, { rewound: true }).filter((m) => m.rewound).length).toBeGreaterThan(3);
    const view = await (await fetch(t.u + `/cards/${c.id}/messages`)).json() as Message[];
    expect(view.every((m) => !m.rewound)).toBe(true);

    expect((await t.undo(r.id)).status).toBe(200);
    expect([t.file('a.txt'), t.file('b.txt'), t.file('keep.txt')]).toEqual(['two\n', 'new\n', null]);
    expect(userTexts(t.e.kanban.messages(c.id))).toEqual(['write one', 'write two']);
    // Once only.
    expect((await t.undo(r.id)).status).toBe(409);
  });

  it('rewound messages never reach the model; a summary covering them is dropped', async () => {
    const t = await setup([text('a1'), text('a2'), (req: ModelRequest) => text(JSON.stringify(req.messages))]);
    const c = await t.chat();
    await t.say(c.id, 'first');
    await t.idle(c.id);
    await t.say(c.id, 'second secret');
    await t.idle(c.id);
    const second = t.e.kanban.messages(c.id).filter((m) => m.author === 'user')[1]!;
    t.e.db.prepare('UPDATE conversations SET summary = ?, summary_upto_seq = ? WHERE id = ?').run('summary mentions second secret', second.seq + 1, c.conversationId);
    await t.rewind(c.id, second.seq);
    expect(t.e.db.prepare('SELECT summary, summary_upto_seq FROM conversations WHERE id = ?').get(c.conversationId)).toEqual({ summary: null, summary_upto_seq: null });
    await t.say(c.id, 'third');
    await t.idle(c.id);
    const sent = JSON.stringify(t.fake.calls.at(-1)!.messages);
    expect(sent).toContain('third');
    expect(sent).not.toContain('second secret');
    expect(buildMessages).toBeTypeOf('function');
  });

  it('Stop during a running tool just stops (#374): messages and the partial answer stay, files stay, the command is killed', async () => {
    const t = await setup([[...text('on it'), ...write('echo changed > a.txt && sleep 20')], text('next answer')]);
    writeFileSync(join(t.work, 'a.txt'), 'orig');
    const c = await t.chat();
    await t.say(c.id, 'change a.txt');
    await expect.poll(() => t.file('a.txt'), { timeout: 8000 }).toBe('changed\n');
    const r = await fetch(t.u + `/cards/${c.id}/stop`, { method: 'POST' });
    expect(await r.json()).toEqual({ stopped: true });
    await t.idle(c.id);
    expect(t.e.runner.runs(c.id)[0]).toMatchObject({ status: 'stopped', error: 'stopped by you' });
    // The command was killed with the run; its row says so.
    expect(t.e.db.prepare('SELECT status, output FROM tool_calls').all()).toEqual([{ status: 'error', output: 'interrupted: stopped by you' }]);
    // Nothing rewound: the user's message and the agent's partial answer stay, the file keeps the change.
    const ms = t.e.kanban.messages(c.id);
    expect(userTexts(ms)).toEqual(['change a.txt']);
    expect(ms.flatMap((m) => m.content).some((b) => b.type === 'text' && b.text === 'on it')).toBe(true);
    expect(ms.some((m) => m.rewound)).toBe(false);
    expect(t.e.db.prepare('SELECT COUNT(*) AS n FROM rewinds').get()).toEqual({ n: 0 });
    expect(t.file('a.txt')).toBe('changed\n');
    // A direct chat isn't blocked by a stop, and no run starts on its own; the next message gets an answer.
    expect(t.e.kanban.get(c.id).status).not.toBe('blocked');
    expect(t.fake.calls).toHaveLength(1);
    await t.say(c.id, 'go on');
    await t.idle(c.id);
    expect(t.e.kanban.messages(c.id).flatMap((m) => m.content).some((b) => b.type === 'text' && b.text === 'next answer')).toBe(true);
    // A rewind needs a message to rewind to.
    expect((await fetch(t.u + `/cards/${c.id}/rewind`, { method: 'POST', headers: json, body: '{}' })).status).toBe(400);
  });

  it('Undo of « Rewind to here » made during a run puts the agent back to work where it stopped', async () => {
    const t = await setup([write('sleep 20'), text('finished after undo')]);
    const c = await t.chat();
    await t.say(c.id, 'do the long thing');
    await expect.poll(() => t.e.db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE status = 'running'").get(), { timeout: 8000 }).toEqual({ n: 1 });
    const r = (await t.rewind(c.id, t.e.kanban.messages(c.id)[0]!.seq))!;
    expect(t.e.runner.runs(c.id)[0]).toMatchObject({ status: 'stopped', error: 'rewound by you' });
    expect(t.e.kanban.messages(c.id)).toEqual([]);
    const u = (await (await t.undo(r.id)).json()) as { resume: boolean };
    expect(u.resume).toBe(true);
    await expect
      .poll(() => t.e.kanban.messages(c.id).flatMap((m) => m.content).some((b) => b.type === 'text' && b.text === 'finished after undo'), { timeout: 8000 })
      .toBe(true);
  });

  it('Undo of « Rewind to here » on an answered chat does not start a run', async () => {
    const t = await setup([text('a1'), text('a2')]);
    const c = await t.chat();
    await t.say(c.id, 'first');
    await t.idle(c.id);
    const r = (await t.rewind(c.id, t.e.kanban.messages(c.id)[0]!.seq))!;
    const u = (await (await t.undo(r.id)).json()) as { resume: boolean };
    expect(u.resume).toBe(false);
    expect(t.fake.calls).toHaveLength(1);
  });

  it('the timeline (#66) lists failed runs (Retry answers again), the summary point and the rewind with Undo', async () => {
    const t = await setup([
      () => {
        throw new Error('boom');
      },
      text('answered'),
      write('echo x > a.txt'),
      text('wrote'),
    ]);
    const c = await t.chat();
    const timeline = async () => (await (await fetch(t.u + `/cards/${c.id}/timeline`)).json()) as Timeline;
    await t.say(c.id, 'hi');
    await t.idle(c.id);
    expect((await timeline()).runs).toMatchObject([{ status: 'failed', error: 'boom', next: null }]);
    expect((await fetch(t.u + `/cards/${c.id}/retry`, { method: 'POST' })).status).toBe(200);
    await expect.poll(() => t.e.kanban.messages(c.id).some((m) => m.content.some((b) => b.type === 'text' && b.text === 'answered')), { timeout: 8000 }).toBe(true);
    await t.idle(c.id);
    const tl = await timeline();
    expect(tl.runs).toHaveLength(1);
    expect(tl.runs[0]!.next).not.toBeNull();
    expect(tl.summary).toBeNull();
    const first = t.e.kanban.messages(c.id)[0]!;
    t.e.db.prepare('UPDATE conversations SET summary = ?, summary_upto_seq = ? WHERE id = ?').run('the summary', first.seq, c.conversationId);
    expect((await timeline()).summary).toEqual({ uptoSeq: first.seq, text: 'the summary' });

    await t.say(c.id, 'write');
    await t.idle(c.id);
    const second = t.e.kanban.messages(c.id).filter((m) => m.author === 'user').at(-1)!;
    const r = (await t.rewind(c.id, second.seq))!;
    expect((await timeline()).rewinds).toEqual([{ id: r.id, fromSeq: second.seq, at: expect.any(String), hidden: 3, files: [{ path: 'a.txt', change: 'deleted' }], filesError: null, effects: [], undoable: true }]);
    expect((await t.undo(r.id)).status).toBe(200);
    expect((await timeline()).rewinds).toEqual([]);
  });

  it('a restart mid-rewind finishes restoring the files', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-rw-'));
    const dbFile = join(dataDir, 'k.db');
    let t = await setup([write('echo two > a.txt'), text('ok')], { dataDir, dbFile });
    writeFileSync(join(t.work, 'a.txt'), 'one');
    const c = await t.chat();
    await t.say(c.id, 'go');
    await t.idle(c.id);
    expect(t.file('a.txt')).toBe('two\n');
    const seq = t.e.kanban.messages(c.id)[0]!.seq;
    // Kill after the transaction, before the files: what rewind() commits first.
    const ch = t.e.db.prepare("SELECT * FROM file_changes WHERE card_id = ? AND path = 'a.txt'").get(c.id) as Record<string, string>;
    const ops = [{ workdir: t.work, path: 'a.txt', from: { sha: ch.after_sha, mode: ch.after_mode }, to: { sha: ch.before_sha, mode: ch.before_mode } }];
    t.e.db.transaction(() => {
      t.e.db
        .prepare("INSERT INTO rewinds (id, card_id, from_seq, upto_seq, workdir, ops, card_before, state, at) VALUES ('rw_x', ?, ?, ?, ?, ?, '{}', 'restoring', ?)")
        .run(c.id, seq, 99, t.work, JSON.stringify(ops), new Date().toISOString());
      t.e.db.prepare("UPDATE messages SET rewind_id = 'rw_x' WHERE conversation_id = ? AND seq >= ?").run(c.conversationId, seq);
    })();
    await t.e.stop();
    t = await setup([], { dataDir, dbFile });
    expect(t.file('a.txt')).toBe('one');
    expect(t.e.db.prepare("SELECT state, files FROM rewinds WHERE id = 'rw_x'").get()).toEqual({ state: 'done', files: JSON.stringify([{ path: 'a.txt', change: 'restored' }]) });
    expect(t.e.kanban.messages(c.id)).toEqual([]);
  });

  // #68: a rewind wiped another card's work in the shared workdir.
  it('a rewind only puts back its own chat\'s files: another chat\'s new file and edit stay, and Undo too', async () => {
    const t = await setup([
      write('echo A > a.txt'), text('A done'),
      write('echo B > b.txt && echo B-edit > shared.txt'), text('B done'),
    ]);
    writeFileSync(join(t.work, 'shared.txt'), 'orig');
    const a = await t.chat();
    const b = await t.chat();
    await t.say(a.id, 'write a');
    await t.idle(a.id);
    await t.say(b.id, 'write b');
    await t.idle(b.id);
    const seq = t.e.kanban.messages(a.id)[0]!.seq;
    const r = (await t.rewind(a.id, seq))!;
    expect(r).toMatchObject({ filesError: null, files: [{ path: 'a.txt', change: 'deleted' }] });
    expect([t.file('a.txt'), t.file('b.txt'), t.file('shared.txt')]).toEqual([null, 'B\n', 'B-edit\n']);
    expect((await t.undo(r.id)).status).toBe(200);
    expect([t.file('a.txt'), t.file('b.txt'), t.file('shared.txt')]).toEqual(['A\n', 'B\n', 'B-edit\n']);
  });

  it('a file changed by both chats is a conflict: nothing is restored, the conflict is listed', async () => {
    const t = await setup([
      write('echo A > x.txt && echo A > mine.txt'), text('A done'),
      write('echo B > x.txt'), text('B done'),
    ]);
    const a = await t.chat();
    const b = await t.chat();
    await t.say(a.id, 'write');
    await t.idle(a.id);
    await t.say(b.id, 'write');
    await t.idle(b.id);
    const seq = t.e.kanban.messages(a.id)[0]!.seq;
    const preview = (await (await fetch(t.u + `/cards/${a.id}/rewind?seq=${seq}`)).json()) as RewindPreview;
    expect(preview.files).toEqual([]);
    expect(preview.filesError).toMatch(/files not restored.*x\.txt was also changed by the chat/);
    const r = (await t.rewind(a.id, seq))!;
    expect(r.files).toEqual([]);
    expect(r.filesError).toMatch(/x\.txt was also changed/);
    expect([t.file('x.txt'), t.file('mine.txt')]).toEqual(['B\n', 'A\n']);
    expect(t.e.kanban.messages(a.id)).toEqual([]); // the messages are still rewound
  });

  it('a file edited by hand since the chat changed it is a conflict too; Undo refuses to overwrite a later change', async () => {
    const t = await setup([write('echo A > x.txt'), text('A done'), write('echo A > y.txt'), text('done')]);
    const a = await t.chat();
    await t.say(a.id, 'write');
    await t.idle(a.id);
    writeFileSync(join(t.work, 'x.txt'), 'by hand');
    const seq = t.e.kanban.messages(a.id)[0]!.seq;
    const r = (await t.rewind(a.id, seq))!;
    expect(r.filesError).toMatch(/x\.txt was changed by something else since/);
    expect(t.file('x.txt')).toBe('by hand');

    const c = await t.chat();
    await t.say(c.id, 'write y');
    await t.idle(c.id);
    const r2 = (await t.rewind(c.id, t.e.kanban.messages(c.id)[0]!.seq))!;
    expect(r2.files).toEqual([{ path: 'y.txt', change: 'deleted' }]);
    writeFileSync(join(t.work, 'y.txt'), 'someone else');
    const u = await t.undo(r2.id);
    expect(u.status).toBe(409);
    expect(((await u.json()) as { error: string }).error).toMatch(/y\.txt changed since the rewind/);
    expect(t.file('y.txt')).toBe('someone else');
  });

  it('another chat\'s write during this chat\'s command is not taken for this chat\'s change', async () => {
    const t = await setup([
      write('touch ../../ready; while [ ! -f ../../gate ]; do sleep 0.02; done'),
      [{ type: 'tool_use', id: 'w1', name: 'write_file', input: { path: 'b.txt', content: 'B' } }],
      text('B done'),
      text('A done'),
    ]);
    const a = await t.chat();
    const b = await t.chat();
    await t.say(a.id, 'wait');
    // The command touches `ready` once it runs, i.e. after the engine took its « before » snapshot: B must write after that.
    await eventually(() => existsSync(join(t.dataDir, 'ready')), { timeout: 8000, what: "A's command to start" });
    await t.say(b.id, 'write b');
    await t.idle(b.id);
    // A's command ends only now, so it is certain to have seen b.txt appear (no timing guess: it waited for this gate).
    writeFileSync(join(t.dataDir, 'gate'), '');
    await t.idle(a.id);
    // A's command saw b.txt appear; it was B's write.
    expect(t.e.db.prepare("SELECT COUNT(*) AS n FROM file_changes WHERE card_id = ? AND path = 'b.txt'").get(a.id)).toEqual({ n: 1 });
    const r = (await t.rewind(a.id, t.e.kanban.messages(a.id)[0]!.seq))!;
    expect(r).toMatchObject({ files: [], filesError: null });
    expect(t.file('b.txt')).toBe('B');
    // And B's rewind takes its own file back.
    const rb = (await t.rewind(b.id, t.e.kanban.messages(b.id)[0]!.seq))!;
    expect(rb).toMatchObject({ files: [{ path: 'b.txt', change: 'deleted' }], filesError: null });
    expect(t.file('b.txt')).toBeNull();
  });

  // #138: what the rewound part did outside the chat and its files.
  const call = (name: string, input: Record<string, unknown>) => ({ type: 'tool_use' as const, id: 't' + Math.random().toString(36).slice(2, 8), name, input });
  it('lists every side effect of the rewound part; takes back what it can and Undo brings it back; what was acted on is kept', async () => {
    const t = await setup([
      [
        call('memory_add', { kind: 'fact', text: 'the build lives in dist' }),
        call('schedule_create', { prompt: 'digest', title: 'Daily digest', cron: '0 9 * * *' }),
        call('artifact_create', { kind: 'markdown', title: 'Sketch', content: '# Sketch' }),
        ...write('echo git push origin main'),
      ],
      text('did things'),
    ]);
    const c = await t.chat();
    await t.say(c.id, 'do things');
    await t.idle(c.id);
    const first = t.e.kanban.messages(c.id)[0]!;

    const preview = (await (await fetch(t.u + `/cards/${c.id}/rewind?seq=${first.seq}`)).json()) as RewindPreview;
    expect(preview.effects.map((e) => [e.kind, e.outcome, e.action])).toEqual([
      ['memory', 'undone', 'archived'],
      ['schedule', 'undone', 'turned off'],
      ['artifact', 'kept', 'stays'],
      ['push', 'kept', 'stays'],
    ]);
    const sched = () => (t.e.db.prepare("SELECT enabled FROM workflows WHERE name = 'Daily digest'").get() as { enabled: number }).enabled;
    // The preview changes nothing.
    expect(sched()).toBe(1);

    const r = (await t.rewind(c.id, first.seq))!;
    expect(r.effects).toEqual(preview.effects);
    const memory = t.e.db.prepare("SELECT id, status FROM memories WHERE text = 'the build lives in dist'").get() as { id: number; status: string };
    expect([memory.status, sched()]).toEqual(['archived', 0]);
    const tl = (await (await fetch(t.u + `/cards/${c.id}/timeline`)).json()) as Timeline;
    expect(tl.rewinds[0]!.effects).toEqual(preview.effects);

    expect((await t.undo(r.id)).status).toBe(200);
    const mem2 = t.e.db.prepare('SELECT status FROM memories WHERE id = ?').get(memory.id) as { status: string };
    expect([mem2.status, sched()]).toEqual(['active', 1]);
    // A rewind again lists them again (the records are free once undone).
    const again = (await (await fetch(t.u + `/cards/${c.id}/rewind?seq=${first.seq}`)).json()) as RewindPreview;
    expect(again.effects).toHaveLength(4);
  });

  it('a restart after a rewind keeps what it did; Undo still brings it back (one transaction, rule 2)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-rw-'));
    const dbFile = join(dataDir, 'k.db');
    let t = await setup([[call('memory_add', { kind: 'fact', text: 'the port is 4317' })], text('noted')], { dataDir, dbFile });
    const c = await t.chat();
    await t.say(c.id, 'note it');
    await t.idle(c.id);
    const status = () => (t.e.db.prepare("SELECT status FROM memories WHERE text = 'the port is 4317'").get() as { status: string }).status;
    const r = (await t.rewind(c.id, t.e.kanban.messages(c.id)[0]!.seq))!;
    expect(status()).toBe('archived');
    await t.e.stop();
    t = await setup([], { dataDir, dbFile });
    expect(status()).toBe('archived');
    expect(((await (await fetch(t.u + `/cards/${c.id}/timeline`)).json()) as Timeline).rewinds[0]).toMatchObject({ undoable: true, effects: [{ kind: 'memory', outcome: 'undone' }] });
    expect((await t.undo(r.id)).status).toBe(200);
    expect(status()).toBe('active');
  });

  it('two rewinds in a row are one row in the chat, and its Undo undoes both', async () => {
    const t = await setup([write('echo one > a.txt'), text('one'), [call('memory_add', { kind: 'fact', text: 'T' })], text('two')]);
    const c = await t.chat();
    await t.say(c.id, 'first');
    await t.idle(c.id);
    await t.say(c.id, 'second');
    await t.idle(c.id);
    const [m1, m2] = t.e.kanban.messages(c.id).filter((m) => m.author === 'user');
    const r2 = (await t.rewind(c.id, m2!.seq))!;
    const r1 = (await t.rewind(c.id, m1!.seq))!;
    const tl = (await (await fetch(t.u + `/cards/${c.id}/timeline`)).json()) as Timeline;
    expect(tl.rewinds).toHaveLength(1);
    expect(tl.rewinds[0]).toMatchObject({ id: r1.id, fromSeq: m1!.seq, hidden: 6, undoable: true, files: [{ path: 'a.txt', change: 'deleted' }], effects: [{ kind: 'memory', action: 'archived' }] });
    expect(r2.effects).toHaveLength(1);
    expect((await t.undo(r1.id)).status).toBe(200);
    expect(userTexts(t.e.kanban.messages(c.id))).toEqual(['first', 'second']);
    expect(t.file('a.txt')).toBe('one\n');
    expect(t.e.db.prepare("SELECT status FROM memories WHERE text = 'T'").get()).toEqual({ status: 'active' });
    expect((await (await fetch(t.u + `/cards/${c.id}/timeline`)).json() as Timeline).rewinds).toEqual([]);
  });
});
