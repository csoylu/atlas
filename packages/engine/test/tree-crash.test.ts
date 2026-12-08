import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startEngine } from '../src/index.ts';
import { eventually, expectNoProcessLeft } from './kit/index.ts';
import { LEASE_MS } from './crash-fixture.ts';
import { JOBS, TreeProvider } from './tree-crash-fixture.ts';

/**
 * #542, rule 2: SIGKILLs at random instants while a chat starts two sub-agents (agent_run), they run, and their results
 * go up to the parent and wake it. The last engine must find the tree whole: no twin child, one result note per child
 * run, nothing owed left unwoken, the parent's last turn seeing both results. `CRASH_KILLS=n` shortens it (default 25).
 */
const KILLS = Number(process.env.CRASH_KILLS ?? 25);
const child = join(import.meta.dirname, 'tree-crash-child.ts');

function runChild(dbFile: string, dataDir: string, marker: string, fresh: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', child, dbFile, dataDir, marker, fresh ? '1' : '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    let killed = false;
    p.stdout.on('data', (d: Buffer) => {
      if (killed || !d.toString().includes('ready')) return;
      killed = true;
      // At spawn, mid child run, at result delivery: the tree's whole life is about 1.5 s.
      setTimeout(() => p.kill('SIGKILL'), Math.random() * 700);
    });
    p.on('exit', () => resolve());
    p.on('error', reject);
  });
}

describe('the chat tree survives a kill (#542)', () => {
  it(`${KILLS} random SIGKILLs around agent_run, child runs and result delivery: nothing lost, nothing twice`, async (ctx) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-tcrash-'));
    const dbFile = join(dataDir, 'atlas.db');
    const marker = 'atlas-tcrash-' + randomUUID().slice(0, 8);
    // A new tree every third start: about 3 kills per tree's life.
    for (let i = 0; i < KILLS; i++) await runChild(dbFile, dataDir, marker, i % 3 === 0);
    const parents = readFileSync(join(dataDir, 'parent-chats'), 'utf8').trim().split('\n');
    expect(parents.length).toBeGreaterThan(0);

    const engine = await startEngine({
      dbFile,
      dataDir,
      port: 0,
      dispatch: false,
      leaseMs: LEASE_MS,
      providers: () => new TreeProvider(marker),
      env: {},
      sandbox: { enabled: false },
      memoryReview: false,
      manageLocal: false,
    });
    try {
      const lastText = (parent: string) =>
        engine.kanban
          .messages(parent)
          .filter((m) => m.role === 'assistant')
          .at(-1)
          ?.content.map((b) => (b.type === 'text' ? b.text : ''))
          .join('');
      const running = () => engine.db.prepare("SELECT COUNT(*) FROM runs WHERE status = 'running'").pluck().get() as number;
      const open = () => engine.db.prepare('SELECT COUNT(*) FROM chat_wakes WHERE woken_at IS NULL').pluck().get() as number;
      await eventually(() => parents.every((p) => lastText(p) === 'parent done') && running() === 0 && open() === 0, { timeout: 60_000, what: 'every tree to finish after the kills' });
      // A child chat never became a parent chat's twin, and only the parents have no parent.
      expect(engine.db.prepare('SELECT COUNT(*) FROM chat_children').pluck().get()).toBe(parents.length * JOBS.length);
      for (const parent of parents) {
        // No twin: one child per job, at depth 1, done.
        const kids = engine.children.list(parent);
        expect(kids.map((k) => k.title).sort()).toEqual(JOBS);
        for (const k of kids) expect(k, k.title).toMatchObject({ depth: 1, state: 'done' });
        // One result note per ended child run, each from its own run; one per child here (each child had one job).
        const notes = engine.kanban.messages(parent).filter((m) => m.author === 'system' && m.content.some((b) => b.type === 'text' && b.text.includes('finished its turn')));
        const results = engine.db.prepare("SELECT run_id, from_chat FROM chat_wakes WHERE reason = 'result' AND chat_id = ?").all(parent) as { run_id: string; from_chat: string }[];
        expect(notes).toHaveLength(results.length);
        expect(results.map((r) => r.from_chat).sort()).toEqual(kids.map((k) => k.chatId).sort());
        for (const k of kids) {
          const texts = notes.filter((m) => JSON.stringify(m.content).includes(k.chatId));
          expect(texts, k.title).toHaveLength(1);
          expect(JSON.stringify(texts[0]!.content)).toContain(`result of ${k.title}`);
          // The child's transcript has exactly one final answer.
          expect(
            engine.kanban.messages(k.chatId).filter((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'text' && b.text.startsWith('result of'))),
            k.title,
          ).toHaveLength(1);
        }
        // Every agent_run of the parent got its result (a cut one: the child it made, or « interrupted » before it made one).
        const uses = engine.kanban.messages(parent).flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])));
        const answered = new Set(engine.kanban.messages(parent).flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : []))));
        expect(uses.filter((u) => !answered.has(u))).toEqual([]);
      }
    } finally {
      await engine.stop();
    }
    expectNoProcessLeft(marker, ctx);
  }, 180_000);
});
