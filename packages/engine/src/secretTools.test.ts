import { describe, expect, it } from 'vitest';
import { testChat } from '../test/kit/index.ts';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Card, ContentBlock, SecretInfo, SecretList } from '@atlas/shared';
import { eventually, launch } from '../test/kit/index.ts';
import type { ModelRequest } from './providers/types.ts';
import type { SecretStore } from './secrets.ts';

/** #207: secret_set / secret_delete, and « needs secret X » on task_block. */

class MemoryStore implements SecretStore {
  label = 'test store';
  map = new Map<string, string>();
  names = () => [...this.map.keys()];
  get = (n: string) => this.map.get(n);
  set = (n: string, v: string) => void this.map.set(n, v);
  delete = (n: string) => void this.map.delete(n);
}

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const use = (id: string, name: string, input: Record<string, unknown>): ContentBlock[] => [{ type: 'tool_use', id, name, input }];
const results = (req: ModelRequest) => req.messages.at(-1)!.content.flatMap((b) => (b.type === 'tool_result' ? [b.content] : []));
const rev = (s: string) => [...s].reverse().join('');
const MODEL_KEY = 'sk-ant-model-key-0000000000';

async function setup(script: ConstructorParameters<typeof import('./providers/fake.ts').FakeProvider>[0], more: Partial<Parameters<typeof launch>[0]> = {}) {
  const store = more.secrets instanceof MemoryStore ? more.secrets : new MemoryStore();
  if (!store.map.size) store.set('ANTHROPIC_API_KEY', MODEL_KEY);
  const l = await launch({ script, secrets: store, dispatch: false, env: {}, ...more });
  return { ...l, store };
}

async function run(l: Awaited<ReturnType<typeof setup>>, msg = 'go') {
  const card = await testChat(l.engine, { title: 'secrets' });
  l.engine.kanban.appendMessage(card.id, 'user', 'user', text(msg));
  l.engine.runner.wake(card.id);
  await l.engine.runner.settled(card.id);
  return card;
}

/** Everything stored about the conversation: messages, tool calls (input and output). */
const stored = (l: Awaited<ReturnType<typeof setup>>) =>
  JSON.stringify(l.engine.db.prepare('SELECT content FROM messages').all()) + JSON.stringify(l.engine.db.prepare('SELECT input, output FROM tool_calls').all());
const info = async (l: Awaited<ReturnType<typeof setup>>, name: string) =>
  (await l.call<SecretList>('GET', '/secrets')).body.secrets.find((s) => s.name === name);

describe('secret_set and secret_delete', () => {
  it('command form: the output is stored unseen, granted to its creator only, usable as $NAME; failures store nothing', async () => {
    const V = 'gen-secret-value-1234567';
    const l = await setup([
      use('t1', 'secret_set', { name: 'GEN_KEY', description: 'made by a command', command: 'cat key.txt' }),
      use('t2', 'shell', { command: 'printf "%s" "$GEN_KEY" | rev' }),
      use('t3', 'secret_set', { name: 'BAD_KEY', command: 'cat key.txt; echo "oops: no keychain item" >&2; exit 3' }),
      use('t4', 'secret_set', { name: 'EMPTY_KEY', command: 'true' }),
      use('t5', 'secret_set', { name: 'BOTH', command: 'echo x', value: 'y' }),
      use('t6', 'secret_set', { name: 'NEITHER' }),
      text('done'),
    ]);
    writeFileSync(join(l.workdir, 'key.txt'), `  ${V}\n`); // e.g. a keychain lookup's output
    const card = await run(l);
    expect(results(l.fake.calls[1]!)[0]).toBe('stored GEN_KEY, 24 chars, granted to you only. Use it as $GEN_KEY in shell commands.');
    expect(l.store.get('GEN_KEY')).toBe(V);
    expect(results(l.fake.calls[2]!)[0]).toBe(`exit 0\n${rev(V)}\n`);
    const bad = results(l.fake.calls[3]!)[0]!;
    expect(bad).toMatch(/exited with 3: nothing stored/);
    expect(bad).toContain('oops: no keychain item');
    expect(results(l.fake.calls[4]!)[0]).toMatch(/printed nothing/);
    expect(results(l.fake.calls[5]!)[0]).toMatch(/exactly one of command or value/);
    expect(results(l.fake.calls[6]!)[0]).toMatch(/exactly one of command or value/);
    for (const n of ['BAD_KEY', 'EMPTY_KEY', 'BOTH', 'NEITHER']) {
      expect(l.store.get(n)).toBeUndefined();
      expect(await info(l, n)).toBeUndefined();
    }
    expect(await info(l, 'GEN_KEY')).toMatchObject({ kind: 'agent', grant: 'agents', agents: ['atlas'], createdBy: 'atlas', createdCard: card.id, description: 'made by a command', hasValue: true });
    // The value never reached the provider, the transcript or the tool calls.
    for (const req of l.fake.calls) expect(JSON.stringify(req)).not.toContain(V);
    expect(stored(l)).not.toContain(V);
    // Granted to atlas only: listed in its instructions from the next turn on, never to another agent.
    expect(l.fake.calls[2]!.system).toContain('- $GEN_KEY: made by a command');
    expect(l.engine.secrets.granted('zurich', 'atlas').map((s) => s.name)).not.toContain('GEN_KEY');
  });

  it('value form: stored, and [secret NAME] in the stored tool call and in every later request', async () => {
    const V = 'typed-secret-value-98765';
    const l = await setup([use('t1', 'secret_set', { name: 'TYPED_KEY', value: V }), use('t2', 'shell', { command: 'printf "%s" "$TYPED_KEY"' }), text('done')]);
    await run(l);
    expect(l.store.get('TYPED_KEY')).toBe(V);
    expect(results(l.fake.calls[1]!)[0]).toMatch(/^stored TYPED_KEY, 24 chars/);
    expect(results(l.fake.calls[2]!)[0]).toBe('exit 0\n[secret TYPED_KEY]');
    expect(stored(l)).not.toContain(V);
    expect(stored(l)).toContain('[secret TYPED_KEY]');
    // The provider saw it only in its own answer: no later request carries it.
    for (const req of l.fake.calls.slice(1)) expect(JSON.stringify(req)).not.toContain(V);
  });

  it("ownership: an agent overwrites and deletes only its own secrets, never the user's, another agent's or a model key", async () => {
    const l = await setup([
      use('t1', 'secret_set', { name: 'MINE', value: 'mine-value-000000001' }),
      use('t2', 'secret_set', { name: 'MINE', value: 'mine-value-000000002', description: 'rotated' }),
      use('t3', 'secret_set', { name: 'USERS', value: 'overwrite-attempt-1' }),
      use('t4', 'secret_set', { name: 'ZURICHS', value: 'overwrite-attempt-2' }),
      use('t5', 'secret_set', { name: 'ANTHROPIC_API_KEY', value: 'overwrite-attempt-3' }),
      use('t6', 'secret_delete', { name: 'USERS' }),
      use('t7', 'secret_delete', { name: 'ZURICHS' }),
      use('t8', 'secret_delete', { name: 'ANTHROPIC_API_KEY' }),
      use('t9', 'secret_set', { name: 'PATH', value: 'overwrite-attempt-4' }),
      use('t10', 'secret_delete', { name: 'MINE' }),
      text('done'),
    ]);
    l.engine.agents.create({ id: 'zurich', rolePrompt: '', modelId: 'sonnet' } as Parameters<typeof l.engine.agents.create>[0]);
    expect((await l.call('POST', '/secrets', { name: 'USERS', value: 'user-value-123456789' })).status).toBe(201);
    expect((await l.call('POST', '/projects/atlas/secrets/USERS')).status).toBe(200);
    l.engine.secrets.agentSet('zurich', 'atlas', null, 'ZURICHS', 'zurich-value-12345678');
    await run(l);
    const r = (i: number) => results(l.fake.calls[i]!)[0]!;
    expect(r(1)).toMatch(/^stored MINE/);
    expect(r(2)).toMatch(/^stored MINE, 20 chars \(replaced its value\)/);
    expect(r(3)).toMatch(/USERS belongs to the user/);
    expect(r(4)).toMatch(/ZURICHS belongs to @zurich/);
    expect(r(5)).toMatch(/ANTHROPIC_API_KEY is a model key/);
    expect(r(6)).toMatch(/USERS belongs to the user/);
    expect(r(7)).toMatch(/ZURICHS belongs to @zurich/);
    expect(r(8)).toMatch(/model key/);
    expect(r(9)).toMatch(/PATH is a variable every shell needs/);
    expect(r(10)).toBe('deleted MINE');
    expect(l.store.get('USERS')).toBe('user-value-123456789');
    expect(l.store.get('ZURICHS')).toBe('zurich-value-12345678');
    expect(l.store.get('ANTHROPIC_API_KEY')).toBe(MODEL_KEY);
    expect(l.store.get('MINE')).toBeUndefined();
    expect(await info(l, 'MINE')).toBeUndefined();
  });
});

describe('needs secret X (task_block with secret)', () => {
  const V = 'dune-api-key-abcdef123456';
  const blockThenUse = () => [
    use('t1', 'task_block', { kind: 'capability', question: 'I need a Dune API key to run the query.', secret: 'DUNE_API_KEY', secret_description: 'Dune Analytics API key' }),
    use('t2', 'shell', { command: 'printf "%s" "$DUNE_API_KEY" | rev' }),
    use('t3', 'task_complete', { summary: 'ran it' }),
  ];

  it('blocks with a « no value » row; adding the value restarts the task by itself; Dismiss deletes the row', async () => {
    const l = await setup(blockThenUse(), { dispatch: true });
    const card = await testChat(l.engine, { title: 'dune query' });
    await eventually(() => l.engine.kanban.get(card.id).status === 'blocked', { timeout: 8000, what: 'the task to block' });
    const c = l.engine.kanban.get(card.id);
    expect(c.block).toMatchObject({ kind: 'capability' });
    expect(c.block!.reason).toContain('Needs secret DUNE_API_KEY');
    expect(await info(l, 'DUNE_API_KEY')).toMatchObject<Partial<SecretInfo>>({ kind: 'agent', hasValue: false, grant: 'agents', agents: ['atlas'], createdBy: 'atlas', createdCard: card.id, waitingCard: card.id, description: 'Dune Analytics API key' });

    expect((await l.call('PUT', '/secrets/DUNE_API_KEY', { value: V })).status).toBe(204);
    await eventually(() => l.engine.kanban.get(card.id).status === 'done', { timeout: 8000, what: 'the task to resume and finish' });
    expect(JSON.stringify(l.fake.calls[1]!.messages.at(-1))).toContain('The secret DUNE_API_KEY now has a value');
    expect(results(l.fake.calls[2]!)[0]).toBe(`exit 0\n${rev(V)}\n`);
    expect(await info(l, 'DUNE_API_KEY')).toMatchObject({ hasValue: true, waitingCard: null });

    // Dismiss: another request, deleted without a value.
    l.engine.secrets.need('atlas', 'atlas', card.id, 'OTHER_KEY');
    expect(await info(l, 'OTHER_KEY')).toMatchObject({ hasValue: false });
    expect((await l.call('DELETE', '/secrets/OTHER_KEY')).status).toBe(204);
    expect(await info(l, 'OTHER_KEY')).toBeUndefined();
  });

  it('refuses a model key, a dependency block, and a secret the agent already has', async () => {
    const l = await setup([
      use('t1', 'task_block', { kind: 'capability', question: 'q', secret: 'ANTHROPIC_API_KEY' }),
      use('t2', 'task_block', { kind: 'transient', question: 'q', secret: 'X_KEY' }),
      use('t3', 'task_block', { kind: 'capability', question: 'q', secret: 'HAVE_IT' }),
      text('ok'),
    ]);
    expect((await l.call('POST', '/secrets', { name: 'HAVE_IT', value: 'have-it-value-1234567' })).status).toBe(201);
    expect((await l.call('POST', '/projects/atlas/secrets/HAVE_IT')).status).toBe(200);
    const card = await run(l);
    expect(results(l.fake.calls[1]!)[0]).toMatch(/model key/);
    expect(results(l.fake.calls[2]!)[0]).toMatch(/kind capability/);
    expect(results(l.fake.calls[3]!)[0]).toMatch(/already has a value and is granted to you/);
    expect(l.engine.kanban.get(card.id).status).not.toBe('blocked');
    expect(await info(l, 'X_KEY')).toBeUndefined();
  });

  it('restart-safe: the row survives a restart, and a value written just before a crash resumes the task at start', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-sec7-'));
    const dbFile = join(dataDir, 'atlas.db');
    const store = new MemoryStore();
    const a = await setup(blockThenUse().slice(0, 1), { dbFile, dataDir, secrets: store, dispatch: true });
    const card = await testChat(a.engine, { title: 'dune query' });
    await eventually(() => a.engine.kanban.get(card.id).status === 'blocked', { timeout: 8000, what: 'the task to block' });
    await a.engine.stop();
    // The value reached the store, then the engine died before the task moved.
    store.set('DUNE_API_KEY', V);
    const b = await setup(blockThenUse().slice(1), { dbFile, dataDir, secrets: store, dispatch: true });
    await eventually(() => b.engine.kanban.get(card.id).status === 'done', { timeout: 8000, what: 'the task to resume after the restart' });
    expect(results(b.fake.calls[1]!)[0]).toBe(`exit 0\n${rev(V)}\n`);
    expect(await info(b, 'DUNE_API_KEY')).toMatchObject({ kind: 'agent', hasValue: true, waitingCard: null, createdBy: 'atlas' });
  });
});

/** Every file under a folder (database, its WAL, logs, workspaces), read as bytes. */
const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });

describe('the secret box in the chat (#297)', () => {
  const V = 'box-typed-value-9f8e7d6c5b4a';
  const script = () => [
    use('t1', 'task_block', { kind: 'capability', question: 'I need a Dune API key to run the query.', secret: 'DUNE_API_KEY', secret_description: 'Dune Analytics API key' }),
    use('t2', 'shell', { command: 'printf "%s" "$DUNE_API_KEY" | rev; echo "$DUNE_API_KEY"' }),
    use('t3', 'task_complete', { summary: 'ran it' }),
  ];

  it('the blocked task names its secret; a value typed in the box resumes it with $NAME, and the value is nowhere but the store', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-box-'));
    const l = await setup(script(), { dbFile: join(dataDir, 'atlas.db'), dataDir, dispatch: true });
    const events: string[] = [];
    l.engine.bus.on((e) => void events.push(JSON.stringify(e)));
    const logs: string[] = [];
    const spies = (['log', 'error', 'warn', 'info'] as const).map((k) => {
      const orig = console[k];
      console[k] = (...a: unknown[]) => (logs.push(a.map(String).join(' ')), orig(...a));
      return () => (console[k] = orig);
    });
    const answers: string[] = [];
    const call = async <T,>(method: string, path: string, body?: unknown) => {
      const r = await l.call<T>(method, path, body);
      answers.push(JSON.stringify(r.body));
      return r;
    };
    try {
      const card = await testChat(l.engine, { title: 'dune query' });
      await eventually(() => l.engine.kanban.get(card.id).status === 'blocked', { timeout: 8000, what: 'the task to block' });
      const blocked = (await call<Card>('GET', `/cards/${card.id}`)).body;
      expect(blocked.block?.secret).toEqual({ name: 'DUNE_API_KEY', description: 'Dune Analytics API key' });
      expect(blocked.block?.reason).toContain('type its value in the box below');

      // Empty, blank or multi-line: a clear error, nothing stored, still blocked.
      for (const bad of ['', '   ', 'a\nb']) {
        const r = await call<{ error: string }>('POST', `/cards/${card.id}/secret`, { value: bad });
        expect(r.status).toBe(409);
        expect(r.body.error).toMatch(/nothing stored/);
      }
      expect(l.store.get('DUNE_API_KEY')).toBeUndefined();
      expect(l.engine.kanban.get(card.id).status).toBe('blocked');

      const ok = await call('POST', `/cards/${card.id}/secret`, { value: `  ${V}  ` });
      expect(ok.status).toBe(204);
      expect(l.store.get('DUNE_API_KEY')).toBe(V);
      await eventually(() => l.engine.kanban.get(card.id).status === 'done', { timeout: 8000, what: 'the task to resume and finish' });
      // The resumed run had $DUNE_API_KEY in its shell; its output reached the model redacted.
      expect(results(l.fake.calls[2]!)[0]).toBe(`exit 0\n${rev(V)}\n[secret DUNE_API_KEY]\n`);
      expect(await info(l, 'DUNE_API_KEY')).toMatchObject({ hasValue: true, waitingCard: null, grant: 'agents', agents: ['atlas'] });
      // Nothing waits any more: the box answers that, and the card no longer names the secret.
      expect((await call('POST', `/cards/${card.id}/secret`, { value: 'again-value-123' })).status).toBe(404);
      expect((await call<Card>('GET', `/cards/${card.id}`)).body.block).toBeNull();
      await call('GET', `/cards/${card.id}/messages`);
      await call('GET', '/secrets');

      // Rule 5: never in SQLite (database, WAL), a file, the transcript, an event, an answer, a log or a model request.
      await l.engine.stop();
      for (const f of filesUnder(dataDir)) expect(readFileSync(f).includes(V), f).toBe(false);
      expect(events.length).toBeGreaterThan(0);
      for (const e of events) expect(e).not.toContain(V);
      for (const a of answers) expect(a).not.toContain(V);
      for (const line of logs) expect(line).not.toContain(V);
      for (const req of l.fake.calls) expect(JSON.stringify(req)).not.toContain(V);
    } finally {
      spies.forEach((undo) => undo());
    }
  });

  it("grants an existing row to the asking agent, and never overwrites a value that is already there", async () => {
    const l = await setup([text('ok')]);
    const card = await testChat(l.engine, { title: 'x' });
    // A row the user made without granting it (no value yet), then one with a value.
    expect((await l.call('POST', '/secrets', { name: 'HAS_VALUE', value: 'kept-value-1234567' })).status).toBe(201);
    l.engine.db.prepare("INSERT INTO secrets (name, kind, created_by, created_at, updated_at, updated_by) VALUES ('NO_VALUE', 'agent', 'user', 'x', 'x', 'user')").run();
    l.engine.secrets.need('atlas', 'atlas', card.id, 'NO_VALUE');
    l.engine.kanban.block(card.id, { kind: 'capability', reason: 'Needs secret NO_VALUE' }, 'atlas');
    expect((await l.call('POST', `/cards/${card.id}/secret`, { value: 'new-value-1234567' })).status).toBe(204);
    expect(await info(l, 'NO_VALUE')).toMatchObject({ hasValue: true, grant: 'agents', agents: ['atlas'], waitingCard: null });

    const other = await testChat(l.engine, { title: 'y' });
    l.engine.secrets.need('atlas', 'atlas', other.id, 'HAS_VALUE');
    l.engine.kanban.block(other.id, { kind: 'capability', reason: 'Needs secret HAS_VALUE' }, 'atlas');
    const r = await l.call<{ error: string }>('POST', `/cards/${other.id}/secret`, { value: 'replaced-value-1234567' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/already has a value/);
    expect(l.store.get('HAS_VALUE')).toBe('kept-value-1234567');
    expect(await info(l, 'HAS_VALUE')).toMatchObject({ grant: 'none' });
  });
});
