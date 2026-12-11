import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startEngine } from '../src/index.ts';
import { eventually } from './kit/index.ts';
import { fakeClone } from './kit/engine.ts';
import { LEASE_MS } from './crash-fixture.ts';
import { ReviewProvider, fileGitHub } from './review-crash-fixture.ts';

/**
 * #549, rule 2: SIGKILLs at random instants while sub-agent chats' PRs go through the Review workflow: the run waits for
 * CI, makes the review chat, which gives its verdict there, the merge step merges and the builder chat is told. The last
 * engine must find every review whole: one review chat per round (no twin), one merge per PR, the builder told once,
 * nothing owed left unwoken. `CRASH_KILLS=n` shortens it (default 20).
 */
const KILLS = Number(process.env.CRASH_KILLS ?? 20);
const child = join(import.meta.dirname, 'review-crash-child.ts');

function runChild(dbFile: string, dataDir: string, fresh: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', child, dbFile, dataDir, fresh ? '1' : '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    let killed = false;
    p.stdout.on('data', (d: Buffer) => {
      if (killed || !d.toString().includes('ready')) return;
      killed = true;
      setTimeout(() => p.kill('SIGKILL'), Math.random() * 600);
    });
    p.on('exit', () => resolve());
    p.on('error', reject);
  });
}

describe("a chat PR's review survives a kill (#549)", () => {
  it(`${KILLS} random SIGKILLs around the review chat, its verdict and the merge: no twin review chat, no double merge`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-rcrash-'));
    const dbFile = join(dataDir, 'atlas.db');
    for (let i = 0; i < KILLS; i++) await runChild(dbFile, dataDir, i % 2 === 0);
    const kids = readFileSync(join(dataDir, 'kids'), 'utf8').trim().split('\n').map((l) => l.split(' ') as [string, string]);
    expect(kids.length).toBeGreaterThan(0);
    // Some starts found a review mid-way: the kills landed inside reviews, not only between them.
    const resumed = readFileSync(join(dataDir, 'open-at-start'), 'utf8').trim().split('\n').filter((x) => Number(x) > 0);
    expect(resumed.length).toBeGreaterThan(0);
    const github = fileGitHub(dataDir);
    const engine = await startEngine({
      dbFile,
      dataDir,
      port: 0,
      leaseMs: LEASE_MS,
      providers: () => new ReviewProvider(),
      env: {},
      sandbox: { enabled: false },
      memoryReview: false,
      manageLocal: false,
      prs: { read: github.read, intervalMs: 100, validate: { gh: github.gh } },
      // A repo project: its chats (the review chats too) make worktrees of a checkout cloned from a local origin.
      projects: { clone: fakeClone },
    });
    engine.workflows.start(150);
    engine.reviewFlow.start();
    engine.prs.start();
    try {
      if (process.env.CRASH_PEEK) console.log('runs', engine.db.prepare('SELECT status, COUNT(*) n FROM runs GROUP BY status').all(), 'open at start', readFileSync(join(dataDir, 'open-at-start'), 'utf8').trim().split('\n').join(' '));
      const runOf = (kid: string) => engine.db.prepare('SELECT id, state FROM workflow_runs WHERE subject_card = ? ORDER BY started_at DESC, rowid DESC').all(kid) as { id: string; state: string }[];
      const running = () => engine.db.prepare("SELECT COUNT(*) FROM runs WHERE status = 'running'").pluck().get() as number;
      const open = () => engine.db.prepare('SELECT COUNT(*) FROM chat_wakes WHERE woken_at IS NULL').pluck().get() as number;
      const where = () =>
        kids
          .filter(([kid]) => runOf(kid)[0]?.state !== 'done')
          .map(([kid]) => {
            const st = engine.db.prepare('SELECT node_id, state, couldnt, card_id, data FROM workflow_run_steps WHERE run_id = ? ORDER BY id DESC LIMIT 1').get(runOf(kid)[0]?.id ?? '') as { card_id: string | null } | undefined;
            const rr = st?.card_id ? engine.db.prepare('SELECT id, status, error, started_at FROM runs WHERE card_id = ? ORDER BY started_at, rowid').all(st.card_id) : [];
            const ev = st?.card_id ? engine.db.prepare('SELECT id, kind FROM card_events WHERE card_id = ? ORDER BY id').all(st.card_id) : [];
            return `${kid}: ${runOf(kid)[0]?.state ?? 'no run'} at ${JSON.stringify(st)} runs ${JSON.stringify(rr)} events ${JSON.stringify(ev)}`;
          })
          .join('; ');
      await eventually(
        () => {
          if (kids.every(([kid]) => runOf(kid)[0]?.state === 'done') && running() === 0 && open() === 0) return true;
          throw new Error(`open: ${where() || 'none'}; runs running ${running()}, wakes owed ${open()}`);
        },
        { timeout: 60_000, what: 'every review to end after the kills' },
      );
      for (const [kid, n] of kids) {
        // One round per PR (linked once), its path to the end.
        const runs = runOf(kid);
        expect(runs, kid).toHaveLength(1);
        const steps = engine.workflows.run(runs[0]!.id).steps!.map((s) => [s.nodeId, s.exit]);
        expect(steps.slice(-2), kid).toEqual([
          ['review', 'approved'],
          ['merge', 'merged'],
        ]);
        // No twin review chat; its verdict given there.
        const reviews = engine.db.prepare('SELECT chat_id FROM chat_children WHERE parent_id = ? AND review_pr IS NOT NULL').pluck().all(kid) as string[];
        expect(reviews, kid).toHaveLength(1);
        expect(engine.kanban.eventCount(reviews[0]!, 'pr_verdict')).toBeGreaterThanOrEqual(1);
        // Merged once on GitHub; the builder told once.
        expect(github.merges().filter((x) => x === n), kid).toHaveLength(1);
        const told = engine.kanban.messages(kid).filter((m) => m.author === 'system' && JSON.stringify(m.content).includes('was merged by'));
        expect(told, kid).toHaveLength(1);
      }
    } finally {
      await engine.stop();
    }
  }, 180_000);
});
