// Child engine for review-crash.test.ts (#549): started and SIGKILLed repeatedly while sub-agent chats' PRs go through
// the Review workflow (CI, the review chat, its verdict, the merge, the builder told). A start with `fresh` = 1 adds a
// sub-agent chat that links a new PR (its id added to a file), so the kills keep landing in a review's life.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startEngine } from '../src/index.ts';
import { LEASE_MS } from './crash-fixture.ts';
import { REPO, ReviewProvider, fileGitHub } from './review-crash-fixture.ts';
import { fakeClone, setReview } from './kit/engine.ts';
import { reviewWorkflowOf } from '../src/reviewFlow.ts';

const [dbFile, dataDir, fresh] = process.argv.slice(2) as [string, string, string];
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
// Atlas (a seeded project) on the repo, its Review set up as Master does: once.
if (!reviewWorkflowOf(engine.db, 'atlas')?.enabled) {
  engine.projects.update('atlas', { repo: REPO });
  engine.settings.update({ defaultModel: 'sonnet' });
  setReview(engine, 'atlas');
}
await engine.projects.chatCheckout('atlas');
// What this start found mid-way (the test checks the kills did land inside reviews): open Review runs.
appendFileSync(join(dataDir, 'open-at-start'), `${engine.db.prepare("SELECT COUNT(*) FROM workflow_runs WHERE state IN ('running', 'waiting')").pluck().get() as number}\n`);
engine.workflows.start(150);
engine.reviewFlow.start();
engine.prs.start();
const idFile = join(dataDir, 'kids');
if (fresh === '1') {
  const n = (existsSync(idFile) ? readFileSync(idFile, 'utf8').trim().split('\n').length : 0) + 100;
  github.open(n);
  const parent = engine.kanban.newChat('atlas');
  const dir = join(dataDir, 'kid-' + n);
  mkdirSync(dir, { recursive: true });
  const kid = engine.db.transaction(() => {
    const c = engine.kanban.insertChildChat('atlas', null, 'test');
    engine.db
      .prepare("INSERT INTO chat_children (chat_id, parent_id, depth, workspace, workspace_state, created_at) VALUES (?, ?, 1, ?, 'ready', ?)")
      .run(c.id, parent.id, dir, new Date().toISOString());
    return c.id;
  })();
  engine.kanban.linkChatPrs(kid, [`https://github.com/${REPO}/pull/${n}`], null);
  appendFileSync(idFile, `${kid} ${n}\n`);
}
process.stdout.write(`ready ${readFileSync(idFile, 'utf8').trim().split('\n').length}\n`);
