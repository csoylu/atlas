import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import type { Card } from '@atlas/shared';
import { startEngine, type Engine } from '../../src/index.ts';
import { FakeProvider } from '../../src/providers/fake.ts';
import { eventually } from './wait.ts';
import { reviewGraphV2, reviewWorkflowOf, type ReviewSetup } from '../../src/reviewFlow.ts';
import { projectFilesDir } from '../../src/projects.ts';
import type { Provider } from '../../src/providers/types.ts';

type EngineOptions = Parameters<typeof startEngine>[0];
type Script = ConstructorParameters<typeof FakeProvider>[0];

export interface LaunchOptions extends Partial<EngineOptions> {
  /** A model script for the fake provider (or pass `provider`). */
  script?: Script;
  /** Any Provider: the injected model. */
  provider?: Provider;
}

const json = { 'content-type': 'application/json' };
/** Tests never reach GitHub: a project repo is cloned only with an injected `projects.clone` (#214). */
const noClone = async () => {
  throw new Error('no clone in this test: pass projects.clone');
};

/**
 * A throwaway engine, every dependency injectable: the model (`script` or `provider`), and anything startEngine takes
 * (`updates.fetch`, `dispatch`, `leaseMs`, a `dbFile` to restart on…). Defaults make a test fast and isolated: in-memory
 * SQLite, a temp data dir, port 0, no local model manager, no memory review. It stops itself when the test ends
 * (onTestFinished), so there is no afterEach to forget.
 * Chats (#562, Atlas v2: no named agents): the engine starts with a project « Home » without a repo (its chats share
 * its folder, `workdir`) and the global default model `sonnet` (any model id reaches the injected provider). `chat()`
 * makes a chat there (or in `project`; null: a free chat) and waits for its folder.
 * The agent command sandbox is off unless the test asks for it (`sandbox: { enabled: true }`): tests run inside an
 * agent's own sandbox, where a nested one cannot start (#316). The sandbox has its own tests.
 */
export async function launch(o: LaunchOptions = {}) {
  const { script, provider, ...rest } = o;
  const fake = provider ?? new FakeProvider(script ?? []);
  const ownDir = !rest.dataDir;
  const dataDir = rest.dataDir ?? mkdtempSync(join(tmpdir(), 'atlas-t-'));
  const engine: Engine = await startEngine({ dbFile: ':memory:', port: 0, manageLocal: false, memoryReview: false, providers: () => fake, ...rest, sandbox: { enabled: false, ...rest.sandbox }, projects: { clone: noClone, ...rest.projects }, dataDir } as EngineOptions);
  onTestFinished(async () => {
    await engine.stop().catch(() => {});
    if (ownDir) rmSync(dataDir, { recursive: true, force: true });
  });
  if (!engine.db.prepare("SELECT 1 FROM projects WHERE id = 'home'").get()) engine.projects.create({ name: 'Home', repo: null });
  if (!engine.settings.get().defaultModel) engine.settings.update({ defaultModel: 'sonnet' });
  mkdirSync(projectFilesDir(dataDir, 'home'), { recursive: true });
  const api = engine.url + '/api';
  // With a password (server mode), calls carry the session of one login.
  let session: Record<string, string> = {};
  if (rest.password) {
    const r = await fetch(api + '/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ password: rest.password }) });
    session = { cookie: (r.headers.get('set-cookie') ?? '').split(';')[0]! };
  }
  /** Plain JSON call; returns status and parsed body. */
  const call = async <T = unknown>(method: string, path: string, body?: unknown) => {
    const r = await fetch(api + path, { method, headers: { ...json, ...session }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as T };
  };
  return {
    engine,
    provider: fake as Provider,
    /** The scripted provider when launched with `script`. */
    fake: fake as FakeProvider,
    dataDir,
    /** The folder of Home's chats (a project without a repo: one shared folder). */
    workdir: projectFilesDir(dataDir, 'home'),
    api,
    call,
    /** A new chat in `project` (default Home; null: free), once its folder is made. */
    chat: async (project: string | null = 'home') => {
      const r = await call<Card>('POST', '/chats', { project });
      if (r.status !== 201) throw new Error(`chat: ${r.status} ${JSON.stringify(r.body)}`);
      await chatReady(engine, r.body.id);
      return engine.kanban.get(r.body.id);
    },
    say: async (cardId: string, text: string) => {
      const r = await call('POST', `/cards/${cardId}/messages`, { text });
      if (r.status !== 201) throw new Error(`say: ${r.status} ${JSON.stringify(r.body)}`);
    },
    /**
     * Resolves once no run is active on the chat and none is owed: a message just sent may wait in its tree's queue
     * (#542) before its run starts. A run that failed leaves the reply owed: it times out naming the error.
     */
    idle: (cardId: string, timeout = 8000) =>
      eventually(
        () => {
          if (engine.runner.current(cardId) !== null) return false;
          const last = engine.runner.runs(cardId).at(-1);
          if (last?.status === 'failed') throw new Error(`the run on ${cardId} failed: ${last.error}`);
          return !engine.runner.owesReply(cardId);
        },
        { timeout, what: `the run on ${cardId} to end` },
      ),
  };
}
export type Launched = Awaited<ReturnType<typeof launch>>;

/** Resolves once the chat's own folder is made (#560); throws on a failed one. */
export function chatReady(engine: Engine, chatId: string, timeout = 15_000): Promise<unknown> {
  return eventually(
    () => {
      const r = engine.db.prepare('SELECT state, error FROM chat_spaces WHERE chat_id = ?').get(chatId) as { state: string; error: string | null } | undefined;
      if (r?.state === 'failed') throw new Error(`the folder of ${chatId} failed: ${r.error}`);
      return !r || r.state === 'ready';
    },
    { timeout, what: `the folder of chat ${chatId}` },
  );
}

/**
 * Set up `projectId`'s Review workflow (#561, as Master does): the review model and how PRs merge (default: sonnet, by
 * itself), turned on. Makes the workflow if missing.
 */
export function setReview(engine: Engine, projectId: string, setup: Partial<ReviewSetup> = {}): string {
  const id = reviewWorkflowOf(engine.db, projectId)?.id ?? engine.workflows.createReview(projectId);
  engine.db.prepare('UPDATE projects SET review_seeded = 1 WHERE id = ?').run(projectId);
  const w = engine.workflows.get(id);
  const g = reviewGraphV2({ modelId: 'sonnet', when: 'self', ...setup });
  engine.workflows.saveGraph(id, { revision: w.revision, nodes: g.nodes, edges: g.edges }, 'user');
  if (!engine.workflows.get(id).enabled) engine.workflows.update(id, { enabled: true });
  return id;
}

/**
 * A chat made straight on an engine (#562: what `kanban.create({ assignee: 'atlas' })` was), for tests that start their
 * own engine: free (`project` null, the default) or in a project, titled, on `model` (default sonnet), its folder made.
 * `dir` is where its runs work.
 */
export async function testChat(engine: Engine, o: { project?: string | null; title?: string; model?: string | null } = {}): Promise<Card & { dir: string }> {
  const c = engine.kanban.newChat(o.project ?? null);
  if (o.title) engine.kanban.renameChat(c.id, o.title);
  if (o.model !== null) engine.kanban.update(c.id, { modelId: o.model ?? 'sonnet' }, 'user');
  await chatReady(engine, c.id);
  const card = engine.kanban.get(c.id);
  return { ...card, dir: engine.children.dir(card) };
}

let origin: string | null = null;
/**
 * A stand-in for `git clone` of a project's repo (#562: a repo project's chats each get a worktree of its checkout):
 * clones a local bare origin with one commit on main, made once per test file.
 */
export async function fakeClone(_repo: string, dir: string): Promise<void> {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'ignore' });
  if (!origin) {
    const src = mkdtempSync(join(tmpdir(), 'atlas-origin-'));
    git(src, 'init', '-q');
    writeFileSync(join(src, 'README.md'), '# repo\n');
    git(src, 'add', '-A');
    git(src, 'commit', '-qm', 'first');
    origin = join(src, '..', `${src.split('/').pop()}.git`);
    git(src, 'clone', '-q', '--bare', src, origin);
  }
  mkdirSync(join(dir, '..'), { recursive: true });
  git(join(dir, '..'), 'clone', '-q', origin, dir);
}
