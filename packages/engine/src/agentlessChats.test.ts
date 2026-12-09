import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Card, ChildChat, ContentBlock } from '@atlas/shared';
import { launch, eventually } from '../test/kit/index.ts';
import type { ModelRequest, ModelResponse, OnDelta, Provider } from './providers/types.ts';
import type { SecretStore } from './secrets.ts';
import { CHILD_DIR } from './children.ts';
import { cloneDir, freeChatsDir, projectFilesDir } from './projects.ts';
import { agentlessTool } from './runner.ts';
import { startEngine, type EngineOptions } from './index.ts';

/**
 * #560 (Atlas v2 build 2/4): chats without a named agent. A chat in a project or free runs as the built-in `chat`, on
 * its own model, in its own folder. The fake model answers per chat: the key is a word of the chat's first message.
 */
type Answer = (req: ModelRequest, n: number) => ContentBlock[] | Promise<ContentBlock[]>;
class KeyedFake implements Provider {
  calls: { key: string; req: ModelRequest }[] = [];
  private count = new Map<string, number>();
  constructor(public answers: Record<string, Answer>) {}
  async complete(req: ModelRequest, _onText: OnDelta, signal: AbortSignal): Promise<ModelResponse> {
    const first = JSON.stringify(req.messages[0]?.content ?? '');
    const key = Object.keys(this.answers).find((k) => first.includes(k));
    if (!key) throw new Error(`fake: no answer for a chat starting ${first.slice(0, 120)}`);
    const n = this.count.get(key) ?? 0;
    this.count.set(key, n + 1);
    this.calls.push({ key, req: structuredClone(req) });
    const content = await Promise.race([
      this.answers[key]!(req, n),
      new Promise<never>((_, no) => signal.addEventListener('abort', () => no(signal.reason as Error), { once: true })),
    ]);
    signal.throwIfAborted();
    return { content, stopReason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: { input: 1, output: 1 } };
  }
}

class MemoryStore implements SecretStore {
  label = 'test store';
  map = new Map<string, string>();
  names = () => [...this.map.keys()];
  get = (n: string) => this.map.get(n);
  set = (n: string, v: string) => void this.map.set(n, v);
  delete = (n: string) => void this.map.delete(n);
}

let ids = 0;
const use = (name: string, input: unknown): ContentBlock => ({ type: 'tool_use', id: `t_${++ids}`, name, input });
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const called = (req: ModelRequest, name: string) => req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.name === name));
const seen = (req: ModelRequest, s: string) => JSON.stringify(req.messages).includes(s);
const toolNames = (req: ModelRequest) => (req.tools ?? []).map((t) => t.name);
/** Run one shell command, then end with `done`. */
const shellThen = (command: string, done = 'done'): Answer => (req) => (called(req, 'shell') ? text(done) : [use('shell', { command })]);
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, wait: async <T>(v: T) => (await opened, v) };
}
const GH = 'gh-token-value-0987654321';

async function setup(answers: Record<string, Answer>, o: Parameters<typeof launch>[0] = {}) {
  const fake = new KeyedFake(answers);
  const store = new MemoryStore();
  const t = await launch({ provider: fake, secrets: store, env: {}, ...o });
  const e = t.engine;
  e.projects.create({ name: 'Immobilier', repo: null, lead: 'atlas', members: [] });
  const newChat = async (project: string | null) => {
    const r = await t.call<Card>('POST', '/chats', { project });
    expect(r.status).toBe(201);
    return r.body;
  };
  const texts = (id: string) =>
    e.kanban.messages(id).map((m) => `${m.author}: ${m.content.map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? `(${String(b.content)})` : `[${b.type}]`)).join(' ')}`);
  /** The chat's last answer once its run ended. */
  const answered = (id: string, what: string) => eventually(() => texts(id).at(-1) === `chat: ${what}`, { what: `« ${what} » in ${id}`, timeout: 10_000 });
  const ready = (id: string) =>
    eventually(() => (e.db.prepare('SELECT state FROM chat_spaces WHERE chat_id = ?').pluck().get(id) as string) === 'ready', { what: `the folder of ${id}`, timeout: 15_000 });
  const toolOut = (id: string) => texts(id).find((x) => x.startsWith('tool:')) ?? '';
  return { ...t, fake, store, newChat, texts, answered, ready, toolOut };
}

describe('a chat without a named agent: its model (#560)', () => {
  it("its own pick, else its project's default, else the app's default; none: the run stops with a clear error", async () => {
    const t = await setup({ 'JOB-M': () => text('hi') });
    const e = t.engine;
    expect((await t.call('PATCH', '/settings', { defaultModel: null })).status).toBe(200);
    const chat = await t.newChat('immobilier');
    expect(chat).toMatchObject({ assignee: 'chat', projectId: 'immobilier', board: 'direct', runChat: false });
    await t.ready(chat.id);
    await t.say(chat.id, 'JOB-M: hello');
    await eventually(() => e.db.prepare("SELECT error FROM runs WHERE card_id = ? AND status = 'failed'").pluck().get(chat.id) !== undefined, { what: 'the failed run' });
    expect(e.db.prepare('SELECT error FROM runs WHERE card_id = ?').pluck().get(chat.id)).toMatch(/^no model for this chat: pick one above the composer/);
    expect(t.fake.calls.filter((c) => c.req.tools?.length)).toHaveLength(0);

    // The app's default (Settings → Models).
    expect((await t.call('PATCH', '/settings', { defaultModel: 'nope' })).status).toBe(409);
    expect((await t.call<{ defaultModel: string }>('PATCH', '/settings', { defaultModel: 'sonnet' })).body.defaultModel).toBe('sonnet');
    // The chat's turns (not its title, made by another call).
    const lastModel = () => t.fake.calls.filter((c) => c.req.tools?.length).at(-1)!.req.model;
    const his = (n: number) => eventually(() => t.texts(chat.id).filter((x) => x === 'chat: hi').length === n && !e.runner.current(chat.id), { what: `${n} answers` });
    await t.say(chat.id, 'again');
    await his(1);
    expect(lastModel()).toBe('claude-sonnet-5-5');
    // The app's default can't be removed.
    e.models.create({ id: 'spare', provider: 'anthropic', name: 'claude-spare-test' });
    await t.call('PATCH', '/settings', { defaultModel: 'spare' });
    expect(() => e.models.remove('spare')).toThrow(/default model/);
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });

    // The project's default wins over the app's.
    e.models.create({ id: 'opus', provider: 'anthropic', name: 'claude-opus-test' });
    await t.call('PATCH', '/projects/immobilier', { defaultModel: 'opus' });
    await t.say(chat.id, 'again');
    await his(2);
    expect(lastModel()).toBe('claude-opus-test');

    // The chat's own pick wins over both.
    expect((await t.call('PATCH', `/cards/${chat.id}`, { modelId: 'sonnet' })).status).toBe(200);
    await t.say(chat.id, 'again');
    await his(3);
    expect(lastModel()).toBe('claude-sonnet-5-5');
  });
});

describe('a chat without a named agent: its prompt and tools (#560)', () => {
  it('has « How to work » word for word, the project and its instructions; no team, no task, no lead; no task or team tools', async () => {
    const t = await setup({ 'JOB-P': () => text('ok') });
    const e = t.engine;
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });
    await t.call('PATCH', '/projects/immobilier', { instructions: 'Four houses: keep every quote.' });
    const chat = await t.newChat('immobilier');
    await t.ready(chat.id);
    await t.say(chat.id, 'JOB-P: go');
    await t.answered(chat.id, 'ok');
    const req = t.fake.calls[0]!.req;
    const how = (s: string) => s.slice(s.indexOf('# How to work'), s.indexOf('# Workspace'));
    // The same « How to work » as a named agent's chat.
    const named = e.kanban.newChat('atlas', 'immobilier');
    t.fake.answers['JOB-N'] = () => text('named');
    await t.say(named.id, 'JOB-N: go');
    await eventually(() => t.fake.calls.length === 2);
    await t.idle(named.id);
    expect(how(req.system)).toContain('- Before building anything non-trivial');
    expect(how(req.system)).toBe(how(t.fake.calls[1]!.req.system));
    expect(req.system).toContain('A chat with');
    expect(req.system).toContain('# Immobilier: instructions');
    expect(req.system).toContain('Four houses: keep every quote.');
    expect(req.system).not.toContain('# Team');
    expect(req.system).not.toContain('# Current task');
    expect(req.system).not.toContain('led by');
    expect(req.system).toContain(`Working directory: ${projectFilesDir(t.dataDir, 'immobilier')}.`);
    const tools = toolNames(req);
    expect(tools).toEqual(expect.arrayContaining(['shell', 'memory_add', 'artifact_create', 'agent_run', 'history_search', 'secret_set']));
    for (const n of tools) expect(n.startsWith('task_') || n.startsWith('schedule_') || n === 'agent_message').toBe(false);
    expect(tools).not.toContain('message_parent');
    expect(agentlessTool('task_create', 'immobilier')).toBe(false);
    expect(agentlessTool('secret_set', 'free')).toBe(false);
    expect(agentlessTool('secret_set', 'immobilier')).toBe(true);
  });

  it('a tool not offered is refused, never run', async () => {
    const t = await setup({ 'JOB-X': (req) => (called(req, 'task_create') ? text('refused') : [use('task_create', { title: 'x' })]) });
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });
    const chat = await t.newChat('immobilier');
    await t.ready(chat.id);
    const before = t.engine.kanban.list().length;
    await t.say(chat.id, 'JOB-X: go');
    await t.answered(chat.id, 'refused');
    expect(t.toolOut(chat.id)).toContain('task_create is not available in this chat');
    expect(t.engine.kanban.list().length).toBe(before);
  });
});

describe('a chat without a named agent: its workspace (#560)', () => {
  it('a free chat gets its own scratch folder', async () => {
    const t = await setup({ 'JOB-F': shellThen('pwd') });
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });
    const a = await t.newChat(null);
    const b = await t.newChat(null);
    expect(a.projectId).toBe('free');
    await t.ready(a.id);
    await t.ready(b.id);
    const dir = join(freeChatsDir(t.dataDir), CHILD_DIR, a.id);
    expect(t.engine.db.prepare('SELECT workspace, branch FROM chat_spaces WHERE chat_id = ?').get(a.id)).toEqual({ workspace: dir, branch: null });
    expect(t.engine.db.prepare('SELECT workspace FROM chat_spaces WHERE chat_id = ?').pluck().get(b.id)).toBe(join(freeChatsDir(t.dataDir), CHILD_DIR, b.id));
    await t.say(a.id, 'JOB-F: where are you');
    await t.answered(a.id, 'done');
    expect(t.toolOut(a.id)).toContain(realpathSync(dir));
    // The free project is never listed, but its chats are.
    expect((await t.call<{ id: string }[]>('GET', '/projects')).body.map((p) => p.id)).not.toContain('free');
    expect((await t.call<Card[]>('GET', '/chats')).body.map((c) => c.id)).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it("a chat in a project without a repo works in the project's shared folder", async () => {
    const t = await setup({ 'JOB-S': shellThen('pwd') });
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });
    const chat = await t.newChat('Immobilier'); // by name too
    expect(chat.projectId).toBe('immobilier');
    await t.ready(chat.id);
    const dir = projectFilesDir(t.dataDir, 'immobilier');
    expect(t.engine.db.prepare('SELECT workspace FROM chat_spaces WHERE chat_id = ?').pluck().get(chat.id)).toBe(dir);
    await t.say(chat.id, 'JOB-S: where are you');
    await t.answered(chat.id, 'done');
    expect(t.toolOut(chat.id)).toContain(realpathSync(dir));
    expect((await t.call('POST', '/chats', { project: 'nope' })).status).toBe(404);
  });

  it("a chat in a repo project gets its own git worktree of the project's checkout, fresh from origin, on its own branch", async () => {
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, stdio: 'pipe' }).toString();
    const src = mkdtempSync(join(tmpdir(), 'atlas-src-'));
    git(src, 'init', '-q', '-b', 'main');
    writeFileSync(join(src, 'README.md'), 'v1\n');
    writeFileSync(join(src, 'AGENTS.md'), 'Repo rule: run the tests.\n');
    git(src, 'add', '.');
    git(src, 'commit', '-q', '-m', 'one');
    const bare = join(mkdtempSync(join(tmpdir(), 'atlas-bare-')), 'o', 'r.git');
    git(src, 'clone', '-q', '--bare', src, bare);
    let clones = 0;
    const t = await setup(
      { 'JOB-G': shellThen('cat README.md && git branch --show-current') },
      {
        projects: {
          clone: async (_repo, dir) => {
            clones++;
            mkdirSync(dir, { recursive: true });
            git(dir, 'clone', '-q', bare, '.');
          },
        },
      } as Partial<EngineOptions>,
    );
    const e = t.engine;
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });
    e.projects.create({ name: 'Repo', repo: 'o/r', lead: 'atlas', members: [] });
    await eventually(() => e.projects.get('repo').members.every((m) => m.cloneState !== 'cloning'), { timeout: 15_000 });
    const before = clones;
    // origin moves on: the chat starts from origin.
    writeFileSync(join(src, 'README.md'), 'v2\n');
    git(src, 'commit', '-q', '-am', 'two');
    git(src, 'push', '-q', bare, 'main');
    const [a, b] = [await t.newChat('repo'), await t.newChat('repo')];
    await t.ready(a.id);
    await t.ready(b.id);
    expect(clones - before).toBe(1); // one checkout for the project's chats
    const checkout = cloneDir(t.dataDir, 'chat', 'repo');
    expect(t.engine.db.prepare('SELECT workspace, branch FROM chat_spaces WHERE chat_id = ?').get(a.id)).toEqual({ workspace: join(checkout, CHILD_DIR, a.id), branch: `atlas/${a.id}` });
    await t.say(a.id, 'JOB-G: go');
    await t.answered(a.id, 'done');
    expect(t.toolOut(a.id)).toMatch(new RegExp(`v2\\n.*atlas/${a.id}`, 's'));
    // The repo's AGENTS.md is in its prompt; the checkout itself is untouched.
    expect(t.fake.calls[0]!.req.system).toContain('Repo rule: run the tests.');
    expect(t.fake.calls[0]!.req.system).toContain(`on branch atlas/${a.id}`);
    expect(t.fake.calls[0]!.req.system).toContain('pr_link');
    expect(toolNames(t.fake.calls[0]!.req)).toContain('pr_link');
    expect(git(checkout, 'status', '--porcelain')).toBe('');
  });

  it('a folder that could not be made says so in the chat; writing again tries again', async () => {
    const t = await setup({ 'JOB-E': () => text('ok') }, { projects: { clone: async () => { throw new Error('no network'); } } } as Partial<EngineOptions>);
    const e = t.engine;
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });
    e.projects.create({ name: 'Repo', repo: 'o/r', lead: 'atlas', members: [] });
    const chat = await t.newChat('repo');
    await eventually(() => e.db.prepare('SELECT state FROM chat_spaces WHERE chat_id = ?').pluck().get(chat.id) === 'failed', { timeout: 10_000 });
    expect(t.texts(chat.id).at(-1)).toMatch(/^system: This chat could not start: its workspace could not be made \(.*no network/);
    await t.say(chat.id, 'JOB-E: try');
    await eventually(() => e.db.prepare('SELECT state FROM chat_spaces WHERE chat_id = ?').pluck().get(chat.id) === 'failed' && t.texts(chat.id).filter((x) => x.startsWith('system: This chat could not start')).length === 2, { timeout: 10_000 });
    expect(t.fake.calls).toHaveLength(0);
  });
});

describe('a chat without a named agent: secrets and memory (#560)', () => {
  it("a project chat gets its project's grants only; a free chat no secrets and only the global memory (5a)", async () => {
    const t = await setup({
      // Each chat's later message (« remember ») asks for a memory_add.
      'JOB-1': (req, n) =>
        !seen(req, 'remember') ? shellThen('echo "G=[$GH_TOKEN]"')(req, n) : called(req, 'memory_add') ? text('saved') : [use('memory_add', { kind: 'rule', scope: 'self', text: 'chat self rule' })],
      'JOB-2': (req, n) =>
        !seen(req, 'remember')
          ? shellThen('echo "G=[$GH_TOKEN]"')(req, n)
          : called(req, 'memory_add')
            ? text(seen(req, 'only the global memory') ? 'refused' : 'saved?')
            : [use('memory_add', { kind: 'rule', scope: 'shared', text: 'free shared' })],
    });
    const e = t.engine;
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });
    // Granted to every agent (the old grant) and to Immobilier.
    expect((await t.call('POST', '/secrets', { name: 'GH_TOKEN', value: GH })).status).toBe(201);
    expect((await t.call('POST', '/projects/atlas/secrets/GH_TOKEN')).status).toBe(200);
    expect(e.secrets.envFor('chat', 'immobilier', {}, 'echo').GH_TOKEN).toBeUndefined();
    await t.call('POST', '/projects/immobilier/secrets/GH_TOKEN');
    expect(e.secrets.envFor('chat', 'immobilier', {}, 'echo').GH_TOKEN).toBe(GH);
    await t.call('POST', '/projects/atlas/secrets/GH_TOKEN').catch(() => undefined);
    expect(e.secrets.envFor('chat', 'free', {}, 'echo').GH_TOKEN).toBeUndefined();

    await t.call('POST', '/memories', { kind: 'rule', scope: 'global', text: 'GLOBAL-RULE answer briefly' });
    await t.call('POST', '/memories', { kind: 'rule', scope: 'shared', projectId: 'immobilier', text: 'IMMO-RULE keep invoices' });
    await t.call('POST', '/memories', { kind: 'rule', scope: 'agent:atlas', projectId: 'immobilier', text: 'ATLAS-OWN rule' });

    const proj = await t.newChat('immobilier');
    const free = await t.newChat(null);
    await t.ready(proj.id);
    await t.ready(free.id);
    await t.say(proj.id, 'JOB-1: go');
    await t.say(free.id, 'JOB-2: go');
    await t.answered(proj.id, 'done');
    await t.answered(free.id, 'done');
    expect(t.toolOut(proj.id)).toContain('G=[[secret GH_TOKEN]]');
    // A free chat never gets the value: the command is refused (or the variable is empty).
    expect(t.toolOut(free.id)).toMatch(/G=\[\]|not granted/);
    expect(t.texts(free.id).join('\n')).not.toContain('[secret GH_TOKEN]');
    const sys = (key: string) => t.fake.calls.find((c) => c.key === key)!.req;
    expect(sys('JOB-1').system).toContain('$GH_TOKEN');
    expect(sys('JOB-1').system).toContain('IMMO-RULE keep invoices');
    expect(sys('JOB-1').system).toContain('GLOBAL-RULE answer briefly');
    expect(sys('JOB-1').system).not.toContain('ATLAS-OWN');
    expect(sys('JOB-1').system).not.toContain('Yours in');
    expect(sys('JOB-2').system).not.toContain('GH_TOKEN');
    expect(sys('JOB-2').system).toContain('GLOBAL-RULE answer briefly');
    expect(sys('JOB-2').system).not.toContain('IMMO-RULE');
    expect(sys('JOB-2').system).not.toContain('Project Free chats');
    expect(toolNames(sys('JOB-2'))).not.toContain('secret_set');
    expect(() => e.secrets.agentSet('chat', 'free', free.id, 'X_KEY', 'v')).toThrow(/a free chat has no secrets/);

    // memory_add: shared is refused in a free chat; « self » in a project chat is the project's memory.
    await t.say(free.id, 'remember');
    await t.answered(free.id, 'refused');
    await t.say(proj.id, 'remember');
    await t.answered(proj.id, 'saved');
    expect(e.db.prepare("SELECT scope, project_id FROM memories WHERE text = 'chat self rule'").get()).toEqual({ scope: 'shared', project_id: 'immobilier' });
    expect(e.db.prepare("SELECT 1 FROM memories WHERE text = 'free shared'").get()).toBeUndefined();
  });
});

describe('sub-agents of a chat without a named agent (#560)', () => {
  it("agent_run works: the child inherits the project, runs in its own folder, and its result wakes the parent", async () => {
    const t = await setup({
      'PARENT-A': (req) => (seen(req, 'K done') ? text('parent saw K') : called(req, 'agent_run') ? text('waiting') : [use('agent_run', { prompt: 'JOB-K' })]),
      'JOB-K': shellThen('pwd', 'K done'),
    });
    await t.call('PATCH', '/settings', { defaultModel: 'sonnet' });
    const chat = await t.newChat('immobilier');
    await t.ready(chat.id);
    await t.say(chat.id, 'PARENT-A: go');
    await t.answered(chat.id, 'parent saw K');
    const kids = (await t.call<ChildChat[]>('GET', `/cards/${chat.id}/children`)).body;
    expect(kids).toHaveLength(1);
    const kid = t.engine.kanban.get(kids[0]!.chatId);
    expect(kid).toMatchObject({ assignee: 'chat', projectId: 'immobilier', parentChat: chat.id });
    expect(kids[0]!.workspace).toBe(join(projectFilesDir(t.dataDir, 'immobilier'), CHILD_DIR, kid.id));
    expect(t.toolOut(kid.id)).toContain(realpathSync(kids[0]!.workspace!));
    // The child's prompt: a sub-agent's lines, with message_parent; no team.
    const childReq = t.fake.calls.find((c) => c.key === 'JOB-K')!.req;
    expect(childReq.system).toContain('A sub-agent chat');
    expect(toolNames(childReq)).toContain('message_parent');
    expect(childReq.system).not.toContain('# Team');
  });
});

describe('a chat without a named agent across a restart (#560, rule 2)', () => {
  it('a running chat with a running child resumes and gets the result once; a folder a kill left half-made is made at the next start', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-agentless-'));
    mkdirSync(join(dataDir, 'workspaces', 'atlas'), { recursive: true });
    const dbFile = join(dataDir, 'atlas.db');
    const hold = gate();
    const answers: Record<string, Answer> = {
      'PARENT-R': (req) => (seen(req, 'R done') ? text('parent saw R') : called(req, 'agent_run') ? text('waiting') : [use('agent_run', { prompt: 'JOB-R' })]),
      'JOB-R': () => hold.wait(text('R done')),
      'JOB-L': () => text('late ok'),
    };
    const opts = (fake: KeyedFake) => ({ dbFile, dataDir, port: 0, memoryReview: false, manageLocal: false, providers: () => fake, env: {}, sandbox: { enabled: false } }) as EngineOptions;
    const first = await startEngine(opts(new KeyedFake(answers)));
    first.settings.update({ defaultModel: 'sonnet' });
    first.projects.create({ name: 'Immobilier', repo: null, lead: 'atlas', members: [] });
    const chat = first.kanban.newAgentlessChat('immobilier');
    await eventually(() => first.children.hasSpace(chat.id) && first.db.prepare('SELECT state FROM chat_spaces WHERE chat_id = ?').pluck().get(chat.id) === 'ready');
    first.kanban.appendMessage(chat.id, 'user', 'user', text('PARENT-R: go'));
    first.dispatcher.onUserMessage(chat.id);
    const kid = await eventually(() => first.children.list(chat.id).find((k) => k.state === 'working') ?? false, { what: 'the child running' });
    // A chat made as the engine dies: its folder is still pending.
    first.children.stop();
    const late = first.kanban.newAgentlessChat(null);
    expect(first.db.prepare('SELECT state FROM chat_spaces WHERE chat_id = ?').pluck().get(late.id)).toBe('pending');
    await first.stop();
    hold.open();

    const second = await startEngine(opts(new KeyedFake(answers)));
    try {
      await eventually(() => second.kanban.messages(chat.id).at(-1)?.content.some((b) => b.type === 'text' && b.text === 'parent saw R') ?? false, {
        what: "the resumed child's result in the parent",
        timeout: 10_000,
      });
      expect(second.kanban.messages(chat.id).filter((m) => m.author === 'system' && JSON.stringify(m.content).includes('R done'))).toHaveLength(1);
      expect(second.children.list(chat.id)[0]).toMatchObject({ chatId: kid.chatId, state: 'done' });
      await eventually(() => second.db.prepare('SELECT state FROM chat_spaces WHERE chat_id = ?').pluck().get(late.id) === 'ready', { what: 'the late folder' });
      expect(existsSync(join(freeChatsDir(dataDir), CHILD_DIR, late.id))).toBe(true);
      second.kanban.appendMessage(late.id, 'user', 'user', text('JOB-L: hi'));
      second.dispatcher.onUserMessage(late.id);
      await eventually(() => second.kanban.messages(late.id).at(-1)?.content.some((b) => b.type === 'text' && b.text === 'late ok') ?? false, { what: 'the late chat answering' });
      await eventually(() => !second.runner.current(chat.id) && !second.runner.current(kid.chatId));
    } finally {
      await second.stop();
    }
  });
});
