import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@atlas/shared';
import { launch, eventually } from '../test/kit/index.ts';
import { FakeProvider } from './providers/fake.ts';
import type { ModelRequest, ModelResponse, Provider } from './providers/types.ts';
import { afterTools, FAIL_TURNS_LIMIT, freshGuard, REPEAT_LIMIT, stopNote, type GuardCall } from './loopGuard.ts';

const call = (name: string, input: unknown, output: string, isError = false): GuardCall => ({ name, input, output, isError });
let n = 0;
const use = (name: string, input: unknown): ContentBlock[] => [{ type: 'tool_use', id: 'u' + ++n, name, input }];
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
/** The same call that fails the same way every time. */
const missing = () => use('read_file', { path: 'nowhere/missing.txt' });

describe('loop guard rules (#239)', () => {
  it('stops on the same call with the same result REPEAT_LIMIT times in a row, saying what repeated', () => {
    let s = freshGuard();
    const npm = call('shell', { command: 'npm test' }, 'exit 1\nFAIL src/a.test.ts', true);
    for (let i = 1; i < REPEAT_LIMIT; i++) {
      const r = afterTools(s, [npm]);
      expect(r.stop).toBeNull();
      s = r.state;
    }
    const r = afterTools(s, [npm]);
    expect(r.stop).toBe('`npm test` failed the same way 5 times in a row (exit 1)');
  });

  it('does not stop on the same call with a different result, nor on distinct calls', () => {
    let s = freshGuard();
    for (let i = 0; i < 50; i++) {
      const r = afterTools(s, [call('shell', { command: 'npm test' }, `exit 1\nrun ${i}`, true), call('read_file', { path: `f${i}` }, 'x')]);
      expect(r.stop).toBeNull();
      s = r.state;
    }
    expect(s.failStreak).toBe(0); // one call of each turn succeeded
  });

  it('stops after FAIL_TURNS_LIMIT turns in a row where every call failed, and a success resets the count', () => {
    let s = freshGuard();
    for (let i = 0; i < FAIL_TURNS_LIMIT - 1; i++) s = afterTools(s, [call('shell', { command: `try ${i}` }, `error ${i}`, true)]).state;
    s = afterTools(s, [call('shell', { command: 'ok' }, 'fine')]).state;
    expect(s.failStreak).toBe(0);
    let stop: string | null = null;
    for (let i = 0; i < FAIL_TURNS_LIMIT; i++) ({ state: s, stop } = afterTools(s, [call('shell', { command: `try ${i}` }, `error ${i}`, true)]));
    expect(stop).toBe('every tool call failed for 30 turns in a row (last: `try 29`: error 29)');
  });

  it('a turn without tool calls changes nothing', () => {
    const s = { turns: 3, failStreak: 2, repeatStreak: 4, repeatKey: 'k' };
    expect(afterTools(s, [])).toEqual({ state: s, stop: null });
  });
});

describe('loop guard in runs (#239)', () => {
  it('300 distinct progressing turns are not paused', async () => {
    const script = Array.from({ length: 300 }, (_, i) => use('todo_write', { todos: [{ content: `step ${i}`, status: 'in_progress' }] }));
    const t = await launch({ script: [...script, text('all 300 steps done')] });
    const chat = await t.chat();
    await t.say(chat.id, 'build it');
    await t.idle(chat.id, 60_000);
    expect(t.fake.calls).toHaveLength(301);
    expect(t.engine.kanban.messages(chat.id).some((m) => m.author === 'system' && m.role === 'assistant')).toBe(false);
  }, 90_000);

  it("a repeated failing call stops the chat's run at the limit, with the reason in the chat", async () => {
    const t = await launch({ script: Array.from({ length: REPEAT_LIMIT }, missing) });
    const chat = await t.chat();
    await t.say(chat.id, 'read it');
    await t.idle(chat.id);
    const reason = '`read_file {"path":"nowhere/missing.txt"}` failed the same way 5 times in a row';
    expect(t.engine.runner.runs(chat.id)[0]).toMatchObject({ status: 'done', error: null });
    expect(t.engine.runner.runs(chat.id)[0]!.limit).toContain(reason);
    const last = t.engine.kanban.messages(chat.id).at(-1)!;
    expect(last).toMatchObject({ role: 'assistant', author: 'system' });
    expect(JSON.stringify(last.content)).toContain('failed the same way 5 times in a row');
    expect(t.fake.calls).toHaveLength(REPEAT_LIMIT);
    expect(t.engine.runner.owesReply(chat.id)).toBe(false);
  });

  it('the safety ceiling stops a chat with a message in the chat', async () => {
    const t = await launch({ script: [use('todo_write', { todos: [{ content: 'a', status: 'in_progress' }] }), use('todo_write', { todos: [{ content: 'b', status: 'in_progress' }] })], maxTurns: 2 });
    const chat = await t.chat();
    await t.say(chat.id, 'go');
    await t.idle(chat.id);
    expect(t.engine.kanban.messages(chat.id).at(-1)).toMatchObject({ role: 'assistant', author: 'system', content: text(stopNote('reached the safety ceiling of 2 turns in one run')) });
    expect(t.engine.runner.owesReply(chat.id)).toBe(false);
  });

  it('a kill mid-count resumes from the counters, not from zero', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-guard-'));
    const dbFile = join(dataDir, 'a.db');
    const copy = join(dataDir, 'b.db');
    // First engine: 3 identical failures, then the 4th call hangs (the engine is "killed" while it waits).
    const fake1 = new FakeProvider(Array.from({ length: 3 }, missing));
    let hung = false;
    const hanging: Provider = {
      complete: (req: ModelRequest, onText, signal): Promise<ModelResponse> => {
        if (fake1.calls.length < 3) return fake1.complete(req, onText, signal);
        hung = true;
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      },
    } as Provider;
    const a = await launch({ provider: hanging, dbFile, dataDir, leaseMs: 300 });
    const chat = await a.chat();
    await a.say(chat.id, 'read it');
    await eventually(() => expect(hung).toBe(true), { what: 'the 4th model call' });
    expect(a.engine.db.prepare("SELECT turns, repeat_streak FROM runs WHERE status = 'running'").get()).toEqual({ turns: 3, repeat_streak: 3 });
    // A hard kill: the database as it is now, run still 'running' with a lease that will expire.
    await a.engine.db.backup(copy);
    await a.engine.stop();

    const b = await launch({ script: Array.from({ length: 2 }, missing), dbFile: copy, dataDir, leaseMs: 300 });
    await eventually(() => expect(b.engine.runner.runs(chat.id).some((r) => r.limit)).toBe(true), { what: 'stopped after the restart' });
    await b.idle(chat.id);
    expect(b.fake.calls).toHaveLength(2); // 3 before the kill + 2 after = 5
    const runs = b.engine.runner.runs(chat.id);
    expect(runs.map((r) => r.status).sort()).toEqual(['done', 'interrupted']);
    const limited = runs.find((r) => r.limit)!;
    expect(limited.limit).toMatch(/5 times in a row/);
    expect(b.engine.db.prepare('SELECT turns FROM runs WHERE id = ?').get(limited.id)).toEqual({ turns: 5 });
  }, 30_000);

  it('a run killed right after its stop is not resumed nor stopped twice', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-guard-'));
    const dbFile = join(dataDir, 'a.db');
    const a = await launch({ dbFile, dataDir });
    const chat = await a.chat();
    a.engine.kanban.appendMessage(chat.id, 'user', 'user', text('go'));
    a.engine.kanban.appendMessage(chat.id, 'assistant', 'system', text(stopNote('x repeated')));
    a.engine.db
      .prepare("INSERT INTO runs (id, card_id, agent_id, kind, status, started_at, lease_until, limit_reason) VALUES ('r_dead', ?, 'chat', 'chat', 'running', ?, ?, 'x repeated')")
      .run(chat.id, new Date().toISOString(), new Date(Date.now() - 1000).toISOString());
    await a.engine.stop();

    const b = await launch({ dbFile, dataDir });
    await eventually(() => expect(b.engine.runner.runs(chat.id)).toEqual([expect.objectContaining({ id: 'r_dead', status: 'done', limit: 'x repeated' })]), { what: 'the stopped run closed' });
    await b.idle(chat.id);
    expect(b.fake.calls).toHaveLength(0);
    expect(b.engine.kanban.messages(chat.id).filter((m) => m.author === 'system')).toHaveLength(1);
  });
});
