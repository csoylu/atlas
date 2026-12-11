import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ChildChat, ContentBlock, ServerEvent } from '@atlas/shared';
import { launch, eventually } from '../test/kit/index.ts';
import type { ModelRequest, ModelResponse, OnDelta, Provider } from './providers/types.ts';
import { CHILD_DIR, PARENT_LEAD, TREE_STOP } from './children.ts';
import { startEngine } from './index.ts';

/**
 * The chat tree (#542): agent_run, message_parent, results, limits, stops, restarts. Every chat runs as atlas, so the fake
 * model answers per chat: the key is a word of the chat's first message (« JOB-A »), its answer a function of the request.
 */
type Answer = (req: ModelRequest, n: number) => ContentBlock[] | Promise<ContentBlock[]>;
class TreeFake implements Provider {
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
      new Promise<never>((_, no) =>
        signal.addEventListener('abort', () => no(signal.reason as Error), {
          once: true,
        }),
      ),
    ]);
    await new Promise((r) => setTimeout(r, 1));
    signal.throwIfAborted();
    return {
      content,
      stopReason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
      usage: { input: 1, output: 1 },
    };
  }
}

let ids = 0;
const use = (name: string, input: unknown): ContentBlock => ({
  type: 'tool_use',
  id: `t_${++ids}`,
  name,
  input,
});
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
/** The text of the last message the model was sent (its last user turn). */
const lastText = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content ?? '');
const toolNames = (req: ModelRequest) => (req.tools ?? []).map((t) => t.name);
/** The chat so far contains `s` (answers depend on what the chat holds, never on call order: notes come any time). */
const seen = (req: ModelRequest, s: string) => JSON.stringify(req.messages).includes(s);
/** The agent already called `name` in this chat. */
const called = (req: ModelRequest, name: string) => req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.name === name));
/** A turn that waits until the test opens its gate. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, wait: async <T>(v: T) => (await opened, v) };
}

async function setup(answers: Record<string, Answer>, o: Parameters<typeof launch>[0] = {}) {
  const fake = new TreeFake(answers);
  const t = await launch({ provider: fake, ...o });
  const events: ServerEvent[] = [];
  t.engine.bus.on((e) => e.type === 'chat.tree' && events.push(e));
  const children = (id: string) => t.call<ChildChat[]>('GET', `/cards/${id}/children`).then((r) => r.body);
  const texts = (id: string) =>
    t.engine.kanban.messages(id).map((m) => `${m.author}: ${m.content.map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? `(${String(b.content)})` : `[${b.type}]`)).join(' ')}`);
  return { ...t, fake, events, children, texts };
}

describe('agent_run and message_parent (#542)', () => {
  it('spawn → the child runs in its own folder → its result lands in the parent once and wakes it', async () => {
    const t = await setup({
      'PARENT-1': (req) => (seen(req, 'RESULT-A') ? text('Thanks, got 3.') : called(req, 'agent_run') ? text('Started a sub-agent.') : [use('agent_run', { prompt: 'JOB-A: count the files' })]),
      'JOB-A': () => text('RESULT-A: 3 files. Proof: ls output. Open: none.'),
    });
    const chat = await t.chat();
    await t.say(chat.id, 'PARENT-1: start a sub-agent');
    const [kid] = await eventually(
      async () => {
        const k = await t.children(chat.id);
        return k.length === 1 && k[0]!.state === 'done' && k;
      },
      { what: 'the child to finish' },
    );
    await eventually(() => t.texts(chat.id).at(-1) === 'chat: Thanks, got 3.', { what: 'the parent woken by the result' });
    await t.idle(chat.id);

    // The child: in the parent's project, linked to it, depth 1, its own folder.
    const card = t.engine.kanban.get(kid!.chatId);
    expect(card).toMatchObject({
      projectId: chat.projectId,
      parentChat: chat.id,
      title: 'JOB-A: count the files',
    });
    expect(kid).toMatchObject({
      depth: 1,
      agentId: 'chat',
      state: 'done',
      reason: null,
      workspace: join(t.workdir, CHILD_DIR, kid!.chatId),
      branch: null,
      children: 0,
    });
    expect(existsSync(kid!.workspace!)).toBe(true);
    expect(t.texts(kid!.chatId)).toEqual(['chat: JOB-A: count the files', 'chat: RESULT-A: 3 files. Proof: ls output. Open: none.']);
    // Its system prompt says who started it, its depth, how to end and how to ask; it works in its folder.
    const sys = t.fake.calls.find((c) => c.key === 'JOB-A')!.req.system;
    expect(sys).toContain(`(${chat.id}) started you with agent_run, at depth 1 of 2`);
    expect(sys).toContain('End your turn with your result as a short summary');
    expect(sys).toContain('message_parent');
    expect(sys).toContain(`Working directory: ${kid!.workspace}.`);
    expect(sys).toContain(`/api/files/chat@home/${CHILD_DIR}/${kid!.chatId}/<path>`);
    expect(toolNames(t.fake.calls.find((c) => c.key === 'JOB-A')!.req)).toEqual(expect.arrayContaining(['agent_run', 'message_parent']));
    // The parent: agent_run returned the id at once; one result note, with a link to the child.
    const parentTexts = t.texts(chat.id);
    expect(parentTexts.find((x) => x.startsWith('tool: (started sub-agent chat'))).toContain(kid!.chatId);
    const notes = parentTexts.filter((x) => x.includes('RESULT-A'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`(#/chat/${kid!.chatId})`);
    expect(toolNames(t.fake.calls.find((c) => c.key === 'PARENT-1')!.req)).not.toContain('message_parent');
    expect(t.engine.db.prepare('SELECT COUNT(*) FROM chat_wakes WHERE woken_at IS NULL').pluck().get()).toBe(0);
    expect(t.events.map((e) => e.type === 'chat.tree' && [e.kind, e.parentId, e.chatId, e.state])).toEqual([
      ['spawned', chat.id, kid!.chatId, 'waiting'],
      ['finished', chat.id, kid!.chatId, 'done'],
    ]);
  });

  it('message_parent asks the parent, the parent answers with agent_run(chat), and the child continues', async () => {
    let kidId: string;
    const t = await setup({
      'PARENT-2': (req) => {
        if (seen(req, 'RESULT-Q')) return text('All done.');
        if (!called(req, 'agent_run')) return [use('agent_run', { prompt: 'JOB-Q: build it' })];
        if (seen(req, 'Which port?') && !seen(req, 'sent to sub-agent chat'))
          return [
            use('agent_run', {
              chat: /started sub-agent chat (c_[\w-]+)/.exec(JSON.stringify(req.messages))![1],
              prompt: 'Use 4317.',
            }),
          ];
        return text('Waiting.');
      },
      'JOB-Q': (req) => {
        if (seen(req, '4317')) return text('RESULT-Q: built on 4317.');
        if (!called(req, 'message_parent')) return [use('message_parent', { text: 'Which port?' })];
        return text('Asked my parent.');
      },
    });
    const chat = await t.chat();
    await t.say(chat.id, 'PARENT-2: go');
    kidId = (await eventually(async () => (await t.children(chat.id))[0]?.chatId ?? false, { what: 'the child' }))!;
    await eventually(() => t.texts(chat.id).at(-1) === 'chat: All done.', {
      what: 'the final result in the parent',
      timeout: 8000,
    });
    await t.idle(kidId);
    const up = t.texts(chat.id).filter((x) => x.includes('Which port?'));
    expect(up).toHaveLength(1);
    expect(up[0]).toMatch(new RegExp(`^system: Sub-agent chat \\[JOB-Q: build it\\]\\(#/chat/${kidId}\\) \\(${kidId}\\) writes`));
    // The parent's answer is a message in the child from the parent's agent, marked as the parent's.
    expect(t.texts(kidId)).toContain(`chat: ${PARENT_LEAD}\nUse 4317.`);
    expect(t.texts(chat.id).filter((x) => x.includes('RESULT-Q'))).toHaveLength(1);
    expect(t.events.filter((e) => e.type === 'chat.tree' && e.kind === 'message')).toHaveLength(1);
    // Only one's own children can be continued.
    const other = await t.chat();
    expect(() => t.engine.children.send(other.id, 'atlas', kidId, 'x')).toThrow(/not a sub-agent chat of this chat/);
  });

  it('refuses a child past depth 2 and message_parent outside a child; the grandchild has no agent_run', async () => {
    const t = await setup({
      'PARENT-3': (req) => (!called(req, 'message_parent') ? [use('message_parent', { text: 'hi' })] : !called(req, 'agent_run') ? [use('agent_run', { prompt: 'JOB-D1: go deeper' })] : text('ok')),
      'JOB-D1': (req) => (!called(req, 'agent_run') ? [use('agent_run', { prompt: 'JOB-D2: deepest' })] : text('D1 done')),
      'JOB-D2': () => text('D2 done'),
    });
    const chat = await t.chat();
    await t.say(chat.id, 'PARENT-3: go');
    const d1 = (await eventually(async () => (await t.children(chat.id))[0]?.chatId ?? false))!;
    const d2 = (await eventually(async () => (await t.children(d1))[0]?.chatId ?? false))!;
    await eventually(async () => (await t.children(d1))[0]?.state === 'done', {
      what: 'the grandchild to finish',
    });
    expect(t.engine.children.depthOf(d2)).toBe(2);
    expect(() => t.engine.children.spawn(d2, 'atlas', 'JOB-D3')).toThrow(/depth limit: this chat is already at depth 2 of 2/);
    const d2req = t.fake.calls.find((c) => c.key === 'JOB-D2')!.req;
    expect(toolNames(d2req)).toContain('message_parent');
    expect(toolNames(d2req)).not.toContain('agent_run');
    expect(d2req.system).toContain('You are at the depth limit');
    // message_parent in Master's chat: a clear error to the model.
    expect(t.texts(chat.id).find((x) => x.includes('message_parent works only in a sub-agent chat'))).toBeTruthy();
    // The grandchild's result went to its parent only, not to Master's chat.
    await eventually(() => t.texts(d1).some((x) => x.includes('D2 done')));
    expect(t.texts(chat.id).some((x) => x.includes('D2 done'))).toBe(false);
  });

  it('runs at most N children per project: the others wait in order with the reason shown', async () => {
    const gates = { A: gate(), B: gate(), C: gate() };
    const t = await setup(
      {
        'PARENT-4': (req) =>
          !called(req, 'agent_run') ? [use('agent_run', { prompt: 'JOB-C-A' }), use('agent_run', { prompt: 'JOB-C-B' }), use('agent_run', { prompt: 'JOB-C-C' })] : text('waiting'),
        'JOB-C-A': () => gates.A.wait(text('A done')),
        'JOB-C-B': () => gates.B.wait(text('B done')),
        'JOB-C-C': () => gates.C.wait(text('C done')),
      },
      { maxRunningChildren: 2 },
    );
    const chat = await t.chat();
    await t.say(chat.id, 'PARENT-4: three');
    const states = async () => (await t.children(chat.id)).map((k) => `${k.title}:${k.state}`);
    await eventually(async () => expect(await states()).toEqual(['JOB-C-A:working', 'JOB-C-B:working', 'JOB-C-C:waiting']), { what: 'two running, one queued' });
    const queued = (await t.children(chat.id))[2]!;
    expect(queued.reason).toMatch(/^queued: 2 sub-agent chats already run in project .* \(at most 2\); it starts when one ends$/);
    expect(t.engine.kanban.get(queued.chatId).waiting).toBe(queued.reason);
    const running = (await t.children(chat.id))[0]!;
    expect(running.step).toBe('thinking');
    gates.B.open();
    await eventually(async () => expect(await states()).toEqual(['JOB-C-A:working', 'JOB-C-B:done', 'JOB-C-C:working']), { what: 'the queued one starts when a slot frees' });
    gates.A.open();
    gates.C.open();
    await eventually(async () => (await states()).every((s) => s.endsWith(':done')));
  });

  it('stopping a chat stops its whole tree, and nothing queued starts later; archiving does the same', async () => {
    const hold = gate();
    const t = await setup(
      {
        'PARENT-5': (req) => (!called(req, 'agent_run') ? [use('agent_run', { prompt: 'JOB-S1' }), use('agent_run', { prompt: 'JOB-S2' })] : text('waiting')),
        'JOB-S1': (req) => (!called(req, 'agent_run') ? [use('agent_run', { prompt: 'JOB-S1-G' })] : hold.wait(text('S1 done'))),
        'JOB-S1-G': () => hold.wait(text('G done')),
        'JOB-S2': () => hold.wait(text('S2 done')),
        'PARENT-6': (req) => (!called(req, 'agent_run') ? [use('agent_run', { prompt: 'JOB-S3' })] : text('waiting')),
        'JOB-S3': () => hold.wait(text('S3 done')),
      },
      { maxRunningChildren: 2 },
    );
    const chat = await t.chat();
    await t.say(chat.id, 'PARENT-5: go');
    // S1 and S2 run (the limit), S1's own child waits for a slot.
    await eventually(
      async () => {
        const [s1, s2] = await t.children(chat.id);
        const g = s1 ? (await t.children(s1.chatId))[0] : undefined;
        return s1?.state === 'working' && s2?.state === 'working' && g?.state === 'waiting';
      },
      { what: 'two working, a grandchild queued' },
    );
    const below = t.engine.children.descendants(chat.id);
    expect(below).toHaveLength(3);
    expect((await t.call('POST', `/cards/${chat.id}/stop`)).body).toEqual({
      stopped: true,
    });
    // (The grandchild never ran: it still owes its first turn, so wait for runs only.)
    for (const id of below) await eventually(() => t.engine.runner.current(id) === null, { what: `no run on ${id}` });
    const [s1, s2] = await t.children(chat.id);
    expect([s1!.state, s2!.state]).toEqual(['stopped', 'stopped']);
    expect((await t.children(s1!.chatId))[0]!.state).toBe('waiting'); // never ran; its wake is dropped:
    expect(t.engine.db.prepare('SELECT COUNT(*) FROM chat_wakes WHERE woken_at IS NULL').pluck().get()).toBe(0);
    const runs = t.engine.db.prepare(`SELECT status, error FROM runs WHERE card_id IN (${below.map(() => '?').join(',')}) ORDER BY started_at`).all(...below);
    expect(runs).toEqual([
      { status: 'stopped', error: TREE_STOP },
      { status: 'stopped', error: TREE_STOP },
    ]);
    hold.open();
    t.engine.children.pump();
    expect(t.engine.runner.current((await t.children(s1!.chatId))[0]!.chatId)).toBeNull();
    // A stopped child sends no result up.
    expect(t.texts(chat.id).some((x) => x.includes('finished its turn'))).toBe(false);

    // Archive: the same, in the archive's transaction.
    const chat2 = await t.chat();
    const hold2 = gate();
    t.fake.answers['JOB-S3'] = () => hold2.wait(text('S3 done'));
    await t.say(chat2.id, 'PARENT-6: go');
    const s3 = (await eventually(async () => {
      const k = (await t.children(chat2.id))[0];
      return k?.state === 'working' && k;
    }))!;
    expect((await t.call('PATCH', `/cards/${chat2.id}`, { status: 'archived' })).status).toBe(200);
    await eventually(() => t.engine.runner.current(s3.chatId) === null, { what: 'the archived child stopped' });
    expect(t.engine.db.prepare('SELECT status, error FROM runs WHERE card_id = ?').get(s3.chatId)).toEqual({
      status: 'stopped',
      error: 'stopped: its parent chat was archived',
    });
    hold2.open();
  });

  it('Master writes in a child: it wakes like any chat', async () => {
    const t = await setup({
      'PARENT-7': (req) => (!called(req, 'agent_run') ? [use('agent_run', { prompt: 'JOB-M' })] : text('ok')),
      'JOB-M': (req) => text(seen(req, 'also check') ? 'checked' : 'first result'),
    });
    const chat = await t.chat();
    await t.say(chat.id, 'PARENT-7: go');
    const kid = (await eventually(async () => {
      const k = (await t.children(chat.id))[0];
      return k?.state === 'done' && k;
    }))!;
    await t.say(kid.chatId, 'also check the tests');
    await eventually(() => t.texts(kid.chatId).at(-1) === 'chat: checked', {
      what: 'the child to answer Master',
    });
    // Its turn's end goes up as a result too: the parent sees what Master got done there.
    await eventually(() => t.texts(chat.id).filter((x) => x.includes('finished its turn')).length === 2);
  });

  it('a child of a project with a checkout works in its own git worktree from origin, on its own branch', async () => {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, stdio: 'pipe' }).toString();
    const src = mkdtempSync(join(tmpdir(), 'atlas-src-'));
    git(src, 'init', '-q', '-b', 'main');
    writeFileSync(join(src, 'README.md'), 'v1\n');
    git(src, 'add', '.');
    git(src, 'commit', '-q', '-m', 'one');
    const bare = join(mkdtempSync(join(tmpdir(), 'atlas-bare-')), 'o', 'r.git');
    git(src, 'clone', '-q', '--bare', src, bare);
    let moved = false;
    // The project's checkout for chats is cloned from the bare origin; origin moves on after that, so the child starts
    // from origin, not from the stale checkout.
    const clone = async (_repo: string, dir: string) => {
      mkdirSync(join(dir, '..'), { recursive: true });
      git(join(dir, '..'), 'clone', '-q', bare, dir);
      if (moved) return;
      moved = true;
      writeFileSync(join(src, 'README.md'), 'v2\n');
      git(src, 'commit', '-q', '-am', 'two');
      git(src, 'push', '-q', bare, 'main');
    };
    const t = await setup(
      {
        'PARENT-8': (req) => (!called(req, 'agent_run') ? [use('agent_run', { prompt: 'JOB-W' })] : text('ok')),
        'JOB-W': (req) =>
          !called(req, 'shell')
            ? [
                use('shell', {
                  command: 'cat README.md && git branch --show-current',
                }),
              ]
            : text('done'),
      },
      { projects: { clone } },
    );
    t.engine.projects.create({ name: 'Repo', repo: 'o/r' });
    const chat = await t.chat('repo');
    const ws = t.engine.children.dir(t.engine.kanban.get(chat.id));
    await t.say(chat.id, 'PARENT-8: go');
    const kid = (await eventually(
      async () => {
        const k = (await t.children(chat.id))[0];
        return k?.state === 'done' && k;
      },
      { timeout: 15_000 },
    ))!;
    expect(kid.branch).toBe(`atlas/${kid.chatId}`);
    expect(kid.workspace).toBe(join(dirname(ws), kid.chatId));
    expect(t.texts(kid.chatId).find((x) => x.startsWith('tool:'))).toMatch(/v2\n.*atlas\/c_/s);
    // The parent's own worktree is untouched and doesn't list the children's folders.
    expect(git(ws, 'status', '--porcelain')).toBe('');
  });
});

describe('the chat tree across a restart (#542, rule 2)', () => {
  it('a child mid-run resumes and its result is delivered once; a wake a kill left unsent is sent', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-tree-'));
    const dbFile = join(dataDir, 'atlas.db');
    const hold = gate();
    const answers: Record<string, Answer> = {
      'PARENT-9': (req) => (seen(req, 'R done') ? text('parent saw R') : called(req, 'agent_run') ? text('waiting') : [use('agent_run', { prompt: 'JOB-R' })]),
      'JOB-R': () => hold.wait(text('R done')),
    };
    const first = await startEngine({
      dbFile,
      dataDir,
      port: 0,
      memoryReview: false,
      manageLocal: false,
      providers: () => new TreeFake(answers),
      env: {},
      sandbox: { enabled: false },
    });
    first.projects.create({ name: 'Home', repo: null });
    const chat = first.kanban.newChat('home');
    first.kanban.update(chat.id, { modelId: 'sonnet' }, 'user');
    first.kanban.appendMessage(chat.id, 'user', 'user', text('PARENT-9: go'));
    first.children.userWrote(chat.id);
    const kid = await eventually(() => first.children.list(chat.id).find((k) => k.state === 'working') ?? false, { what: 'the child running' });
    await first.stop();
    hold.open();

    const fake = new TreeFake(answers);
    const second = await startEngine({
      dbFile,
      dataDir,
      port: 0,
      memoryReview: false,
      manageLocal: false,
      providers: () => fake,
      env: {},
      sandbox: { enabled: false },
    });
    try {
      await eventually(
        () =>
          second.kanban
            .messages(chat.id)
            .at(-1)
            ?.content.some((b) => b.type === 'text' && b.text === 'parent saw R') ?? false,
        { what: "the resumed child's result in the parent", timeout: 8000 },
      );
      const notes = second.kanban.messages(chat.id).filter((m) => m.author === 'system' && JSON.stringify(m.content).includes('R done'));
      expect(notes).toHaveLength(1);
      expect(second.children.list(chat.id)[0]).toMatchObject({
        chatId: kid.chatId,
        state: 'done',
      });

      // A kill right after a message of the tree committed, before its wake ran: the next start sends it.
      second.db.transaction(() => {
        const m = second.kanban.insertInTx(kid.chatId, 'user', 'chat', text(`${PARENT_LEAD}\nagain`));
        second.db.prepare("INSERT INTO chat_wakes (chat_id, reason, from_chat, message_id, at) VALUES (?, 'prompt', ?, ?, ?)").run(kid.chatId, chat.id, m.id, new Date().toISOString());
      })();
      second.children.stop(); // no pump in this engine: as if killed here
    } finally {
      await second.stop();
    }
    const third = await startEngine({
      dbFile,
      dataDir,
      port: 0,
      memoryReview: false,
      manageLocal: false,
      providers: () => new TreeFake(answers),
      env: {},
      sandbox: { enabled: false },
    });
    try {
      await eventually(() => third.kanban.messages(chat.id).filter((m) => m.author === 'system' && JSON.stringify(m.content).includes('R done')).length === 2, {
        what: "the second turn's result",
        timeout: 8000,
      });
      expect(third.db.prepare('SELECT COUNT(*) FROM chat_wakes WHERE woken_at IS NULL').pluck().get()).toBe(0);
      await eventually(() => !third.runner.current(chat.id) && !third.runner.current(kid.chatId));
    } finally {
      await third.stop();
    }
  });

  it('an agent_run cut by a kill after its child was made answers with that child, never a twin', async () => {
    const t = await setup({ 'PARENT-10': () => text('x') });
    const chat = t.engine.kanban.newChat('atlas');
    const out = t.engine.children.spawn(chat.id, 'atlas', 'JOB-T', undefined, 'toolu_cut').output;
    expect(t.engine.children.answered('toolu_cut')).toBe(out.replace(/, queued.*$/, '.'));
    expect(t.engine.children.answered('toolu_other')).toBeNull();
  });
});
