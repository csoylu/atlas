import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type { ContentBlock, Project, ProjectFile, SecretInfo } from '@atlas/shared';
import { launch } from '../test/kit/index.ts';
import { migrate } from './store/db.ts';
import type { SecretStore } from './secrets.ts';

/** #559 (Atlas v2 build 1/4): projects as briefs: instructions, default model, project secrets, the shared folder. */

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

const MFP_KEY = 'mfp-client-key-1234567890';
const GH = 'gh-token-value-0987654321';

async function setup(script: ContentBlock[][] = []) {
  const store = new MemoryStore();
  const l = await launch({ script, secrets: store, dispatch: false, env: {}, memoryReview: false });
  const e = l.engine;
  const immo = e.projects.create({ name: 'Immobilier', repo: null, lead: 'atlas', members: [] });
  const mfp = e.projects.create({ name: 'monfairepart', repo: null, lead: 'atlas', members: [] });
  return { ...l, store, immo, mfp };
}

describe('projects as briefs (#559)', () => {
  it('0085 adds instructions (empty), no default model and the project grants table to existing projects', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'store', 'migrations');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const f of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0085').sort()) {
      const sql = readFileSync(join(dir, f), 'utf8');
      const off = sql.startsWith('-- atlas: foreign_keys off');
      if (off) db.pragma('foreign_keys = OFF');
      db.exec(sql);
      if (off) db.pragma('foreign_keys = ON');
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, 'x');
    }
    const before = db.prepare('SELECT id FROM projects').all() as { id: string }[];
    expect(before.length).toBeGreaterThan(0);
    expect(migrate(db)).toContain('0085_project_brief.sql');
    expect(db.prepare("SELECT id, instructions, default_model FROM projects WHERE id != 'free'").all()).toEqual(before.map((p) => ({ id: p.id, instructions: '', default_model: null })));
    expect(db.prepare('SELECT * FROM secret_projects').all()).toEqual([]);
    db.close();
  });

  it('the instructions set on the page start every run in the project, and only there', async () => {
    const l = await setup([text('ok'), text('ok')]);
    const e = l.engine;
    const res = await l.call<Project>('PATCH', '/projects/immobilier', { instructions: '  Four houses: keep every quote and invoice in the files.  ' });
    expect(res.status).toBe(200);
    expect(res.body.instructions).toBe('Four houses: keep every quote and invoice in the files.');
    expect((await l.call('PATCH', '/projects/immobilier', { instructions: 'x'.repeat(20_001) })).status).toBe(400);

    const inImmo = e.kanban.newChat('atlas', 'immobilier');
    e.kanban.appendMessage(inImmo.id, 'user', 'user', text('hi'));
    e.runner.wake(inImmo.id);
    await e.runner.settled(inImmo.id);
    expect(l.fake.calls[0]!.system).toContain('# Immobilier: instructions');
    expect(l.fake.calls[0]!.system).toContain('Four houses: keep every quote and invoice in the files.');

    const inMfp = e.kanban.newChat('atlas', 'monfairepart');
    e.kanban.appendMessage(inMfp.id, 'user', 'user', text('hi'));
    e.runner.wake(inMfp.id);
    await e.runner.settled(inMfp.id);
    expect(l.fake.calls[1]!.system).not.toContain('Four houses');
    expect(l.fake.calls[1]!.system).not.toContain(': instructions');
  });

  it("a chat with no model of its own runs on the project's default model, before the agent's; its own model wins", async () => {
    const l = await setup([text('one'), text('two'), text('three')]);
    const e = l.engine;
    e.models.create({ id: 'opus', provider: 'anthropic', name: 'claude-opus-test' });
    expect((await l.call('PATCH', '/projects/immobilier', { defaultModel: 'nope' })).status).toBe(404);
    expect((await l.call<Project>('PATCH', '/projects/immobilier', { defaultModel: 'opus' })).body.defaultModel).toBe('opus');

    const say = async (c: { id: string }) => {
      e.kanban.appendMessage(c.id, 'user', 'user', text('hi'));
      e.runner.wake(c.id);
      await e.runner.settled(c.id);
      return l.fake.calls.at(-1)!.model;
    };
    const chat = e.kanban.newChat('atlas', 'immobilier');
    expect(await say(chat)).toBe('claude-opus-test');
    // Another project without a default: the agent's model.
    expect(await say(e.kanban.newChat('atlas', 'monfairepart'))).toBe('claude-sonnet-5-5');
    // The chat's own pick wins over the project's.
    e.kanban.update(chat.id, { modelId: 'sonnet' }, 'user');
    expect(await say(chat)).toBe('claude-sonnet-5-5');
    // A model in use as a project's default can't be removed.
    expect(() => e.models.remove('opus')).toThrow(/default model of Immobilier/);
    await l.call('PATCH', '/projects/immobilier', { defaultModel: null });
    expect(e.kanban.modelOf(e.kanban.get(chat.id))).toBe('sonnet');
  });

  it("a project's secrets reach that project's runs only; a global one can go to several projects, a project's own to one", async () => {
    const l = await setup([use('t1', 'shell', { command: 'echo "M=[$MFP_KEY] G=[$GH_TOKEN]"' }), text('done'), use('t2', 'shell', { command: 'echo "M=[$MFP_KEY] G=[$GH_TOKEN]"' }), text('done')]);
    const e = l.engine;
    expect((await l.call('POST', '/secrets', { name: 'MFP_KEY', value: MFP_KEY, grant: 'none', project: 'monfairepart' })).status).toBe(201);
    expect((await l.call('POST', '/secrets', { name: 'GH_TOKEN', value: GH, grant: 'none' })).status).toBe(201);
    // Nothing granted yet: no run gets them.
    expect(e.projects.get('monfairepart').secrets).toEqual([]);
    expect(e.secrets.envFor('atlas', 'monfairepart', {}, 'echo').MFP_KEY).toBeUndefined();

    expect((await l.call<Project>('POST', '/projects/monfairepart/secrets/MFP_KEY')).body.secrets).toEqual(['MFP_KEY']);
    expect((await l.call<Project>('POST', '/projects/monfairepart/secrets/GH_TOKEN')).body.secrets).toEqual(['GH_TOKEN', 'MFP_KEY']);
    expect((await l.call<Project>('POST', '/projects/immobilier/secrets/GH_TOKEN')).body.secrets).toEqual(['GH_TOKEN']);
    // The client's key belongs to monfairepart: it can't go to another project.
    const refused = await l.call<{ error: string }>('POST', '/projects/immobilier/secrets/MFP_KEY');
    expect(refused.status).toBe(409);
    const gh = (await l.call<{ secrets: SecretInfo[] }>('GET', '/secrets')).body.secrets.find((s) => s.name === 'GH_TOKEN')!;
    expect(gh.projects.sort()).toEqual(['immobilier', 'monfairepart']);

    const run = async (project: string) => {
      const c = e.kanban.newChat('atlas', project);
      e.kanban.appendMessage(c.id, 'user', 'user', text('go'));
      e.runner.wake(c.id);
      await e.runner.settled(c.id);
    };
    await run('monfairepart');
    await run('immobilier');
    const out = l.fake.calls.flatMap((c) => c.messages.at(-1)!.content.flatMap((b) => (b.type === 'tool_result' ? [b.content] : [])));
    expect(out).toEqual(['exit 0\nM=[[secret MFP_KEY]] G=[[secret GH_TOKEN]]\n', 'exit 0\nM=[] G=[[secret GH_TOKEN]]\n']);
    expect(JSON.stringify(l.fake.calls)).not.toContain(MFP_KEY);
    // Another project's run (Atlas, the agent's first project) gets neither.
    const env = e.secrets.envFor('atlas', 'atlas', {}, 'echo');
    expect(env.MFP_KEY).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();

    // Revoked: the next command runs without it.
    expect((await l.call<Project>('DELETE', '/projects/immobilier/secrets/GH_TOKEN')).body.secrets).toEqual([]);
    expect(e.secrets.envFor('atlas', 'immobilier', {}, 'echo').GH_TOKEN).toBeUndefined();
    expect((await l.call('DELETE', '/projects/immobilier/secrets/GH_TOKEN')).status).toBe(404);
  });

  it('a project without a repo has one shared folder: files go in by upload, are listed and removed; with a repo there is none', async () => {
    const l = await setup();
    const e = l.engine;
    const dir = e.projects.get('immobilier').filesDir!;
    expect(dir).toBe(join(l.dataDir, 'project-files', 'immobilier'));
    expect(existsSync(dir)).toBe(true);
    expect((await l.call<ProjectFile[]>('GET', '/projects/immobilier/files')).body).toEqual([]);

    const staged = await fetch(`${e.url}/api/uploads?name=${encodeURIComponent('devis maçon.txt')}`, { method: 'POST', body: 'Quote: 12 000 EUR' });
    expect(staged.status).toBe(201);
    const { id } = (await staged.json()) as { id: string };
    const added = await l.call<ProjectFile[]>('POST', '/projects/immobilier/files', { uploads: [id] });
    expect(added.status).toBe(201);
    // The name is made safe as for every upload; no date prefix in the shared folder.
    expect(added.body.map((f) => [f.path, f.size])).toEqual([['devis-mac-on.txt', 17]]);
    expect(readFileSync(join(dir, 'devis-mac-on.txt'), 'utf8')).toBe('Quote: 12 000 EUR');
    // What a chat writes there shows up too; dot files don't.
    writeFileSync(join(dir, 'plan.md'), '# Plan');
    writeFileSync(join(dir, '.DS_Store'), '');
    expect((await l.call<ProjectFile[]>('GET', '/projects/immobilier/files')).body.map((f) => f.path).sort()).toEqual(['devis-mac-on.txt', 'plan.md']);

    expect((await l.call('DELETE', `/projects/immobilier/files?path=${encodeURIComponent('../../secrets')}`)).status).toBe(400);
    expect((await l.call<ProjectFile[]>('DELETE', '/projects/immobilier/files?path=plan.md')).body.map((f) => f.path)).toEqual(['devis-mac-on.txt']);
    // Each project has its own folder.
    expect((await l.call<ProjectFile[]>('GET', '/projects/monfairepart/files')).body).toEqual([]);
    // With a repo: no shared folder (each chat gets its own worktree, task 2).
    const atlas = e.projects.get('atlas');
    expect(atlas.repo).toBeTruthy();
    expect(atlas.filesDir).toBeNull();
    expect((await l.call('GET', '/projects/atlas/files')).status).toBe(409);
  });
});
