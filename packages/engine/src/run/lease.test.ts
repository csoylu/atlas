import { describe, expect, it } from 'vitest';
import { testChat } from '../../test/kit/index.ts';
import type { ContentBlock } from '@atlas/shared';
import { eventually, launch } from '../../test/kit/index.ts';
import type { ModelRequest, ModelResponse, OnDelta, Provider } from '../providers/types.ts';
import { LEASE_LOST, LeaseLost, Leases } from './lease.ts';

/**
 * The run and lease rules of #496 (R1–R4, R6, W2), each with the bug it prevents (docs/496 design, §4).
 */

/** A model that sends the scripted steps, then hangs: on the abort (polite) or until `answer` is called (deaf, #375/#452). */
class Hanging implements Provider {
  answer: ((content: ContentBlock[]) => void) | null = null;
  constructor(
    private steps: ContentBlock[][],
    private deaf = false,
  ) {}
  async complete(_req: ModelRequest, _onText: OnDelta, signal: AbortSignal): Promise<ModelResponse> {
    const step = this.steps.shift();
    if (step) return { content: step, stopReason: 'tool_use', usage: { input: 1, output: 1 } };
    return new Promise<ModelResponse>((ok, fail) => {
      this.answer = (content) => ok({ content, stopReason: 'end_turn', usage: { input: 1, output: 1 } });
      if (!this.deaf) signal.addEventListener('abort', () => fail(signal.reason), { once: true });
    });
  }
}

async function engine(provider: Provider, o: { leaseMs?: number; letGoMs?: number } = {}) {
  const l = await launch({ dispatch: false, env: {}, provider, ...o });
  const card = await testChat(l.engine, { title: 'a task' });
  l.engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
  const db = l.engine.db;
  const row = (id: string) => db.prepare('SELECT status, error, owner, resumes FROM runs WHERE id = ?').get(id) as { status: string; error: string | null; owner: string; resumes: string | null };
  return { ...l, card, db, row };
}

describe('R4: the write fence', () => {
  it('tx writes only while the row is running and this engine owns it; else LeaseLost and nothing is written', async () => {
    const l = await engine(new Hanging([]));
    const leases = new Leases(l.db, 'e_test', 60_000);
    expect(leases.claim({ runId: 'r_a', cardId: l.card.id, agentId: 'atlas', kind: 'work', resumes: null })).toBe(true);
    // A second claim on the same card is refused (one run per card, any engine).
    expect(leases.claim({ runId: 'r_b', cardId: l.card.id, agentId: 'atlas', kind: 'work', resumes: null })).toBe(false);
    expect(leases.tx('r_a', () => 1)).toBe(1);
    l.db.prepare("UPDATE runs SET status = 'interrupted' WHERE id = 'r_a'").run();
    const before = l.engine.kanban.messages(l.card.id).length;
    expect(() => leases.tx('r_a', () => l.engine.kanban.appendMessage(l.card.id, 'assistant', 'atlas', [{ type: 'text', text: 'zombie' }]))).toThrow(LeaseLost);
    expect(l.engine.kanban.messages(l.card.id)).toHaveLength(before);
    // Another engine's row is not this one's to write under.
    expect(new Leases(l.db, 'e_other', 60_000).claim({ runId: 'r_c', cardId: l.card.id, agentId: 'atlas', kind: 'work', resumes: null })).toBe(true);
    expect(() => leases.tx('r_c', () => 1)).toThrow(LEASE_LOST);
  });
});

describe('R1/R2: a running row of this engine no loop holds is closed at the next tick, whatever its lease (#470)', () => {
  it('closes it as interrupted and resumes it in a run that names it (R6)', async () => {
    const l = await engine(new Hanging([]), { leaseMs: 600 });
    // A row this engine owns with a lease far in the future, and no loop: before, it held the card until the lease ran out.
    const instance = l.engine.runner.instance;
    l.db
      .prepare(
        `INSERT INTO runs (id, card_id, agent_id, kind, status, started_at, owner, lease_until, turns, fail_streak, repeat_streak) VALUES ('r_orphan', ?, 'atlas', 'work', 'running', ?, ?, ?, 3, 0, 0)`,
      )
      .run(l.card.id, new Date().toISOString(), instance, new Date(Date.now() + 3_600_000).toISOString());
    await eventually(() => l.row('r_orphan').status !== 'running', { what: 'the tick to close the unheld row' });
    expect(l.row('r_orphan').status).toBe('interrupted');
    const next = await eventually(() => l.engine.runner.runs(l.card.id).find((r) => r.id !== 'r_orphan') ?? null, { what: 'the resumed run' });
    expect(l.row(next.id).resumes).toBe('r_orphan');
    // The loop guard's counters carried over (#239).
    expect(l.db.prepare('SELECT turns FROM runs WHERE id = ?').pluck().get(next.id)).toBeGreaterThanOrEqual(3);
  });
});

describe('R3: clock jumps never reap a live run (#495)', () => {
  it('a background process of this engine with its lease in the past survives recover; another engine\'s is reaped', async () => {
    const l = await engine(new Hanging([]));
    const bg = l.engine.runner.background;
    const dir = l.engine.runner.outputsDir('atlas');
    const p = bg.start({ agentId: 'atlas', cardId: l.card.id, command: 'sleep 30', cwd: dir, logDir: dir, env: {} });
    l.db.prepare('UPDATE background_processes SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 3_600_000).toISOString(), p.id);
    expect(bg.recover()).toEqual([]);
    expect(bg.get(p.id)!.status).toBe('running');
    // Another engine's row whose lease expired (that engine died): reaped.
    l.db.prepare("UPDATE background_processes SET owner = 'e_dead' WHERE id = ?").run(p.id);
    expect(bg.recover().map((x) => x.id)).toEqual([p.id]);
    expect(bg.get(p.id)!.status).toBe('lost');
  });
});

describe('W2: a call that ignores Stop no longer holds the card (#375, #452, #496 G4)', () => {
  it('Stop lets go of the card after letGoMs: the run ends stopped, the end is routed, the late answer is dropped', async () => {
    const deaf = new Hanging([], true);
    const l = await engine(deaf, { letGoMs: 50 });
    const runId = l.engine.runner.wake(l.card.id, { kind: 'work' })!;
    await eventually(() => deaf.answer, { what: 'the model call to hang' });
    const ends: string[] = [];
    const prev = l.engine.runner.onRunEnd;
    l.engine.runner.onRunEnd = (e) => {
      ends.push(e.run.status);
      prev(e);
    };
    expect(l.engine.runner.stop(l.card.id)).toBe(true);
    await l.engine.runner.settled(l.card.id);
    expect(l.engine.runner.current(l.card.id)).toBeNull();
    expect(l.row(runId)).toMatchObject({ status: 'stopped' });
    expect(l.row(runId).error).toContain('ignored the stop');
    expect(ends).toEqual(['stopped']);
    // The call answers at last: the fence drops it, nothing is stored, no second end.
    const before = l.engine.kanban.messages(l.card.id).length;
    deaf.answer!([{ type: 'text', text: 'too late' }]);
    await eventually(() => l.engine.runner.refusal(l.card.id) === null, { what: 'the zombie loop to end' });
    expect(l.engine.kanban.messages(l.card.id)).toHaveLength(before);
    expect(l.row(runId).status).toBe('stopped');
    expect(ends).toEqual(['stopped']);
  });

  it('a call that honours Stop ends the run at once, as before', async () => {
    const polite = new Hanging([]);
    const l = await engine(polite, { letGoMs: 60_000 });
    const runId = l.engine.runner.wake(l.card.id, { kind: 'work' })!;
    await eventually(() => polite.answer, { what: 'the model call to hang' });
    l.engine.runner.stop(l.card.id);
    await l.engine.runner.settled(l.card.id);
    expect(l.row(runId)).toMatchObject({ status: 'stopped', error: 'stopped by you' });
  });
});

describe('R5: a run ends in one transaction with the card move it causes (#496 G2)', () => {
  it('the dispatcher moves the card inside the transaction that ends the run row', async () => {
    const l = await launch({ dispatch: false, env: {}, script: [[{ type: 'text', text: 'I stopped here.' }]] });
    const db = l.engine.db;
    const card = l.engine.kanban.create({ title: 'Job', status: 'running', assignee: 'atlas' }, 'user');
    l.engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
    const seen: { inTx: boolean; status: string }[] = [];
    const route = l.engine.runner.onRunEnd;
    l.engine.runner.onRunEnd = (e) => {
      seen.push({ inTx: db.inTransaction, status: db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(e.run.id) as string });
      route(e);
    };
    l.engine.runner.wake(card.id, { kind: 'work' });
    await l.engine.runner.settled(card.id);
    expect(seen).toEqual([{ inTx: true, status: 'done' }]);
    // The run ended without a finish call: the task is blocked, by the same commit.
    expect(l.engine.kanban.get(card.id).status).toBe('blocked');
  });

  it('a dispatcher that throws does not undo the run\'s end', async () => {
    const l = await launch({ dispatch: false, env: {}, script: [[{ type: 'text', text: 'done' }]] });
    const card = l.engine.kanban.create({ title: 'Job', status: 'running', assignee: 'atlas' }, 'user');
    l.engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
    l.engine.runner.onRunEnd = () => {
      l.engine.kanban.appendMessage(card.id, 'user', 'system', [{ type: 'text', text: 'half a move' }]);
      throw new Error('routing failed');
    };
    const runId = l.engine.runner.wake(card.id, { kind: 'work' })!;
    await l.engine.runner.settled(card.id);
    expect(l.engine.runner.runs(card.id).find((r) => r.id === runId)!.status).toBe('done');
    // Its half-done move was rolled back with its savepoint.
    expect(l.engine.kanban.messages(card.id).some((m) => m.content.some((b) => b.type === 'text' && b.text === 'half a move'))).toBe(false);
  });
});
