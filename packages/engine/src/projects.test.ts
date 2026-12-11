import { afterEach, describe, expect, it } from 'vitest';
import { testChat } from '../test/kit/index.ts';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startEngine, type Engine } from './index.ts';
import { FakeProvider } from './providers/fake.ts';
import { runTeamTool } from './teamTools.ts';
import { runDocTool } from './docTools.ts';
import type { CloneRun, GhRun } from './projects.ts';

/** A clone that makes the folder with one file (no git, no network). */
const fakeClone: CloneRun = async (_repo, dir) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), 'hi');
};

const engines: Engine[] = [];
afterEach(async () => {
  for (const e of engines.splice(0)) await e.stop();
});

async function setup(gh?: GhRun, fake = new FakeProvider([])) {
  const e = await startEngine({
    memoryReview: false,
    dbFile: ':memory:',
    dataDir: mkdtempSync(join(tmpdir(), 'atlas-')),
    port: 0,
    providers: () => fake,
    env: {},
    sandbox: { enabled: false },
    projects: { gh: gh ?? (async () => Promise.reject(new Error('no gh in this test'))), clone: fakeClone },
  });
  engines.push(e);
  e.settings.update({ defaultModel: 'sonnet' });
  return e;
}

/** Atlas and Datinel (no repo: one shared folder). */
async function twoProjects(gh?: GhRun) {
  const e = await setup(gh);
  const datinel = e.projects.create({ name: 'Datinel' });
  return { e, datinel };
}

const api = async (e: Engine, method: string, path: string, body?: unknown) => {
  const r = await fetch(e.url + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: r.status === 204 ? null : ((await r.json()) as unknown) };
};

describe('projects (#213, Atlas v2 #562: no lead, no members)', () => {
  it('starts with one project, Atlas; its chats, workflows and folders land in it', async () => {
    const e = await setup();
    const [atlas, ...rest] = e.projects.list();
    expect(rest).toEqual([]);
    expect(atlas).toMatchObject({ id: 'atlas', name: 'Atlas', repo: 'csoylu/atlas', status: 'active', isDefault: true, instructions: '', defaultModel: null });
    expect(atlas).not.toHaveProperty('lead');
    expect(atlas).not.toHaveProperty('members');
    expect(e.kanban.newChat('atlas').projectId).toBe('atlas');
    expect(e.workflows.createOneStep({ modelId: 'sonnet', prompt: 'p', kind: 'cron', cron: '0 9 * * *' }, 'user').projectId).toBe('atlas');
    expect(e.documents.createFolder('Feeds').projectId).toBe('atlas');
    expect(() => e.settings.update({ triageAgent: 'munih' } as never)).toThrow();
  });

  it('creates, edits and archives through the API; the repo is fixed once set', async () => {
    const e = await setup();
    const made = await api(e, 'POST', '/api/projects', { name: 'Datinel', repo: 'datinel/datinel' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ id: 'datinel', colour: 145, isDefault: false, filesDir: null });
    // A lead or members are not a project's any more (#562).
    expect((await api(e, 'POST', '/api/projects', { name: 'Leady', lead: 'atlas' })).status).toBe(201);
    expect((await api(e, 'GET', '/api/projects/leady')).body).not.toHaveProperty('lead');
    expect((await api(e, 'POST', '/api/projects', { name: 'datinel' })).status).toBe(409);
    expect((await api(e, 'POST', '/api/projects', { name: 'Other', repo: 'datinel/datinel' })).status).toBe(409);
    expect((await api(e, 'POST', '/api/projects', { name: 'Bad', repo: 'nope' })).status).toBe(400);
    const edited = await api(e, 'PATCH', '/api/projects/datinel', { name: 'Datinel v2', colour: 50, instructions: 'Be brief.', defaultModel: 'sonnet' });
    expect(edited.body).toMatchObject({ name: 'Datinel v2', colour: 50, instructions: 'Be brief.', defaultModel: 'sonnet' });
    expect((await api(e, 'GET', '/api/projects')).body).toHaveLength(3);
    // Archive keeps everything, hides it unless asked; the last active one can't go.
    expect((await api(e, 'POST', '/api/projects/datinel/archive')).body).toMatchObject({ status: 'archived' });
    await api(e, 'POST', '/api/projects/leady/archive');
    expect((await api(e, 'GET', '/api/projects')).body).toHaveLength(1);
    expect((await api(e, 'GET', '/api/projects?archived=1')).body).toHaveLength(3);
    expect(await api(e, 'POST', '/api/projects/atlas/archive')).toMatchObject({ status: 409, body: { error: expect.stringMatching(/last active project/) } });
    expect((await api(e, 'PATCH', '/api/projects/datinel', { name: 'x' })).status).toBe(409);
    expect((await api(e, 'POST', '/api/projects/datinel/restore')).body).toMatchObject({ status: 'active' });
  });

  it('checks a repo with gh: found, private, default branch, instructions', async () => {
    const calls: string[][] = [];
    const gh: GhRun = async (args) => {
      calls.push(args);
      if (args[1] === 'repos/datinel/datinel') return JSON.stringify({ private: true, default_branch: 'main' });
      if (args[1]!.startsWith('repos/datinel/datinel/contents/')) return JSON.stringify([{ name: 'CLAUDE.md', type: 'file' }, { name: 'src', type: 'dir' }]);
      throw new Error('gh: HTTP 404: Not Found');
    };
    const e = await setup(gh);
    expect((await api(e, 'GET', '/api/projects/repo-check?repo=datinel/datinel')).body).toEqual({
      repo: 'datinel/datinel',
      found: true,
      private: true,
      defaultBranch: 'main',
      instructions: ['CLAUDE.md'],
      error: null,
    });
    expect((await api(e, 'GET', '/api/projects/repo-check?repo=csoylu/nope')).body).toMatchObject({ found: false, error: 'gh: HTTP 404: Not Found' });
    expect((await api(e, 'GET', '/api/projects/repo-check?repo=bad')).status).toBe(400);
    expect(calls[1]).toEqual(['api', 'repos/datinel/datinel/contents/?ref=main']);
  });

  it('scopes every list route to a project, and hides archived projects unless asked', async () => {
    const { e, datinel } = await twoProjects();
    const chat = e.kanban.newChat(datinel.id);
    e.kanban.newChat('atlas');
    e.workflows.createOneStep({ modelId: 'sonnet', prompt: 'p', kind: 'cron', cron: '0 9 * * *', projectId: 'datinel' }, 'user');
    e.workflows.createOneStep({ modelId: 'sonnet', prompt: 'g', kind: 'cron', cron: '0 9 * * *', projectId: null }, 'user');
    e.documents.createFolder('Specs', 'datinel');
    e.documents.createFolder('Specs', 'atlas'); // names are unique per project only

    expect((await api(e, 'GET', '/api/chats?project=datinel')).body).toMatchObject([{ id: chat.id, projectId: 'datinel' }]);
    expect((await api(e, 'GET', '/api/chats')).body).toHaveLength(2);
    expect((await api(e, 'GET', '/api/workflows?project=datinel')).body).toHaveLength(2); // its own + the global one
    expect((await api(e, 'GET', '/api/folders?project=datinel')).body).toMatchObject([{ name: 'Specs', projectId: 'datinel' }]);
    expect((await api(e, 'GET', '/api/chats?project=nope')).status).toBe(404);

    await api(e, 'POST', '/api/projects/datinel/archive');
    expect((await api(e, 'GET', '/api/chats')).body).toHaveLength(1);
    expect(e.workflows.list().map((w) => w.projectId)).not.toContain('datinel');
    expect(e.workflows.list({ archived: true }).find((w) => w.projectId === 'datinel')?.enabled).toBe(false);
    // Read-only: nothing is deleted, every write is refused.
    expect(await api(e, 'POST', `/api/cards/${chat.id}/messages`, { text: 'hi' })).toMatchObject({ status: 409 });
    expect(() => e.kanban.newChat('datinel')).toThrow(/archived/);
    expect(() => e.documents.createFolder('More', 'datinel')).toThrow(/archived/);
    expect(() => e.workflows.update(e.workflows.list({ project: 'datinel', archived: true }).find((w) => w.projectId)!.id, { enabled: true })).toThrow(/archived/);
  });

  it("scopes a chat's tools to its project: memory and artifacts of another project are out of reach", async () => {
    const { e } = await twoProjects();
    e.projects.create({ name: 'Notes' });
    const d = await testChat(e, { project: 'datinel', title: 'in datinel' });
    const a = await testChat(e, { project: 'notes', title: 'in notes' });
    const team = (cardId: string) => ({ kanban: e.kanban, memories: e.memories, workflows: e.workflows, cardId, source: null });
    expect(runTeamTool('memory_add', { kind: 'fact', text: 'Datinel bills monthly' }, team(d.id)).isError).toBe(false);
    expect(e.memories.list({ project: 'datinel' }).map((m) => m.text)).toEqual(['Datinel bills monthly']);
    expect(runTeamTool('memory_search', { query: 'bills' }, team(a.id)).output).toBe('no memory matches "bills"');
    expect(runTeamTool('memory_search', { query: 'bills' }, team(d.id)).output).toMatch(/Datinel bills monthly/);

    const docs = (projectId: string) => ({ documents: e.documents, agentId: 'chat', chatId: null, projectId });
    expect(runDocTool('artifact_create', { kind: 'markdown', title: 'Datinel spec', content: '# Datinel spec' }, docs('datinel')).isError).toBe(false);
    const spec = e.documents.library({ project: 'datinel' })[0]!;
    expect(spec).toMatchObject({ title: 'Datinel spec', projectId: 'datinel' });
    expect(runDocTool('artifact_list', {}, docs('notes')).output).not.toMatch(/Datinel spec/);
    expect(runDocTool('artifact_list', {}, docs('datinel')).output).toMatch(/Datinel spec/);
    expect(runDocTool('artifact_read', { artifact: spec.id }, docs('notes')).isError).toBe(true);
  });

  it("puts the chat's project, its repo and its instructions in the system prompt; no lead, no team", async () => {
    const fake = new FakeProvider([[{ type: 'text', text: 'ok' }]]);
    const e = await setup(undefined, fake);
    e.projects.create({ name: 'Datinel' });
    e.projects.update('datinel', { instructions: 'Datinel rule: keep it short.' });
    const c = await testChat(e, { project: 'datinel', title: 'work' });
    e.kanban.appendMessage(c.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
    e.runner.wake(c.id);
    await e.runner.settled(c.id);
    const system = fake.calls[0]!.system;
    expect(system).toContain('in project Datinel.');
    expect(system).toContain('Datinel rule: keep it short.');
    expect(system).not.toContain('# Team');
    expect(system).not.toContain('led by');
  });
});

describe('branchOf (#217: the branch shown per member)', () => {
  it('reads the branch from .git/HEAD; null without a clone or on a detached head', async () => {
    const { branchOf } = await import('./projects.ts');
    const dir = mkdtempSync(join(tmpdir(), 'branch-'));
    expect(branchOf(null)).toBeNull();
    expect(branchOf(dir)).toBeNull();
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat/217-projects-ui\n');
    expect(branchOf(dir)).toBe('feat/217-projects-ui');
    writeFileSync(join(dir, '.git', 'HEAD'), '4b825dc642cb6eb9a060e54bf8d69288fbee4904\n');
    expect(branchOf(dir)).toBeNull();
  });
});
