import { describe, expect, it } from 'vitest';
import { testChat } from '../test/kit/index.ts';
import type { ContentBlock } from '@atlas/shared';
import { eventually, launch } from '../test/kit/index.ts';
import { LEASE_LOST } from './runner.ts';
import type { ModelRequest, ModelResponse, OnDelta, Provider } from './providers/types.ts';

/**
 * #495: after a Mac sleep, the periodic recover() found the lease of a run its own engine still held expired, marked it
 * interrupted, and could not resume it: the loop (blocked in a tool) kept the card, nothing showed a Stop, nothing would
 * ever abort it. A run this engine holds is alive; a live loop whose row someone else ended lets go of the card.
 */

/** A model that sends the scripted steps, then waits for the abort. */
class Waiting implements Provider {
  constructor(private steps: ContentBlock[][]) {}
  async complete(_req: ModelRequest, _onText: OnDelta, signal: AbortSignal): Promise<ModelResponse> {
    const step = this.steps.shift();
    if (step) return { content: step, stopReason: 'tool_use', usage: { input: 1, output: 1 } };
    return new Promise<never>((_ok, fail) => signal.addEventListener('abort', () => fail(signal.reason), { once: true }));
  }
}

const sleepCall: ContentBlock[] = [{ type: 'tool_use', id: 't_sleep', name: 'shell', input: { command: 'sleep 30' } }];

/** An engine with a work run blocked in a shell command. */
async function blocked(leaseMs?: number) {
  const l = await launch({ dispatch: false, env: {}, provider: new Waiting([sleepCall]), ...(leaseMs ? { leaseMs } : {}) });
  const card = await testChat(l.engine, { title: 'blocked in a tool' });
  l.engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
  const runId = l.engine.runner.wake(card.id, { kind: 'work' })!;
  expect(runId).toBeTruthy();
  const db = l.engine.db;
  await eventually(() => !!db.prepare("SELECT 1 FROM tool_calls WHERE run_id = ? AND name = 'shell' AND status = 'running'").get(runId), {
    what: 'the shell call to be running',
  });
  const row = (id: string) => db.prepare('SELECT status, error, lease_until FROM runs WHERE id = ?').get(id) as { status: string; error: string | null; lease_until: string };
  return { ...l, card, runId, row };
}

describe('leases of live runs (#495)', () => {
  it('recover() never reaps a run this engine still holds, even with its lease in the past: it renews it', async () => {
    const l = await blocked();
    // The wall clock jumped (a sleep): the lease looks expired when recover() runs before renew().
    l.engine.db.prepare('UPDATE runs SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 3_600_000).toISOString(), l.runId);
    l.engine.runner.recover();
    const r = l.row(l.runId);
    expect(r.status).toBe('running');
    expect(r.error).toBeNull();
    expect(Date.parse(r.lease_until)).toBeGreaterThan(Date.now());
    const call = l.engine.db.prepare("SELECT status FROM tool_calls WHERE run_id = ? AND name = 'shell'").get(l.runId) as { status: string };
    expect(call.status).toBe('running');
    // Still a live run with a Stop: stopping it ends it.
    expect(l.engine.runner.current(l.card.id)).not.toBeNull();
    expect(l.engine.runner.stop(l.card.id)).toBe(true);
    await l.engine.runner.settled(l.card.id);
    expect(l.row(l.runId).status).toBe('stopped');
  });

  it('a live loop whose row was ended behind its back is aborted by the next renew, and the card starts a new run', async () => {
    const l = await blocked(600);
    // Another engine's recover reaped it (or a removal stopped it): the row is no longer running.
    const reaped = 'engine stopped during the run';
    l.engine.db.prepare("UPDATE runs SET status = 'interrupted', error = ?, ended_at = ? WHERE id = ?").run(reaped, new Date().toISOString(), l.runId);
    // The renew timer (every leaseMs/3) finds no row to renew and aborts the loop: the card is let go.
    const call = () => l.engine.db.prepare("SELECT status, output FROM tool_calls WHERE run_id = ? AND name = 'shell'").get(l.runId) as { status: string; output: string };
    await eventually(() => call().status !== 'running', { what: 'the reaped run to let go of its tool call' });
    // The row stays as whoever ended it left it; its tool call is closed with the reason.
    expect(l.row(l.runId)).toMatchObject({ status: 'interrupted', error: reaped });
    expect(call().status).toBe('error');
    // The card is free: the next recover resumes the interrupted run in a new one.
    await eventually(
      () => {
        const next = l.engine.runner.current(l.card.id);
        return next && next.id !== l.runId ? next : null;
      },
      { what: 'a new run on the card' },
    );
    expect(l.engine.runner.runs(l.card.id).filter((r) => r.status === 'running')).toHaveLength(1);
    expect(LEASE_LOST).toMatch(/ended outside this engine/);
  });
});
