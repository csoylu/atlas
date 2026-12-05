import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@atlas/shared';
import { launch, until, type Launched } from '../test/kit/index.ts';
import type { CloneRun } from './projects.ts';
import type { ModelRequest } from './providers/types.ts';

/** #501: an artifact belongs to the project of the run that makes it, a direct chat's too. */

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const use = (id: string, name: string, input: unknown): ContentBlock[] => [{ type: 'tool_use', id, name, input }];
const results = (req: ModelRequest) => req.messages.at(-1)!.content.flatMap((b) => (b.type === 'tool_result' ? [String(b.content)] : []));
const mkdirClone: CloneRun = async (_r, dir) => void mkdirSync(dir, { recursive: true });

async function setup(o: { script?: NonNullable<Parameters<typeof launch>[0]>['script']; dbFile?: string; dataDir?: string } = {}) {
  const l = await launch({ script: o.script, dispatch: false, env: {}, ...(o.dbFile ? { dbFile: o.dbFile, dataDir: o.dataDir } : {}), projects: { clone: mkdirClone } });
  for (const id of ['zurich', 'dina']) if (!l.engine.agents.list().some((a) => a.id === id)) l.engine.agents.create({ id, rolePrompt: `${id} role`, modelId: 'sonnet' });
  return l;
}

async function datinelChat(l: Launched): Promise<string> {
  if (!l.engine.projects.list().some((p) => p.id === 'datinel')) l.engine.projects.create({ name: 'Datinel', lead: 'dina', members: ['zurich'] });
  await until(() => l.engine.projects.get('datinel').members.every((m) => m.cloneState === 'ready'), 'datinel ready', 10_000);
  return (await l.call<{ id: string }>('POST', '/agents/zurich/main-chat?project=datinel')).body.id;
}

describe('artifacts follow the project of their chat (#501)', () => {
  it("artifact_create in a direct chat of project B files it under B, in B's workspace, listed there", async () => {
    const l = await setup({
      script: [
        use('t1', 'artifact_create', { kind: 'markdown', title: 'Reel plan', content: '# Reel plan', folder: 'Reels' }),
        use('t2', 'artifact_list', {}),
        use('t3', 'panel_open', { path: 'docs/reel-plan.md' }),
        text('done'),
      ],
    });
    const chat = await datinelChat(l);
    l.engine.kanban.appendMessage(chat, 'user', 'user', text('make a plan'));
    l.engine.runner.wake(chat);
    await l.engine.runner.settled(chat);
    const calls = l.fake.calls;
    expect(results(calls[1]!)[0]).toMatch(/^created Reel plan/);
    expect(results(calls[2]!)[0]).toContain('Reel plan');
    expect(results(calls[3]!)[0]).toMatch(/^opened Reel plan/);

    const [doc] = l.engine.documents.library({ project: 'datinel' });
    expect(doc).toMatchObject({ title: 'Reel plan', projectId: 'datinel', filesRoot: 'zurich@datinel', path: 'docs/reel-plan.md' });
    expect(l.engine.documents.folder(doc!.folderId!).projectId).toBe('datinel');
    expect(l.engine.documents.library({ project: 'atlas' })).toEqual([]);
    expect(l.engine.documents.folders('atlas')).toEqual([]);
    expect(existsSync(join(l.dataDir, 'projects', 'datinel', 'zurich', 'docs', 'reel-plan.md'))).toBe(true);
    expect(existsSync(join(l.dataDir, 'workspaces', 'zurich', 'docs', 'reel-plan.md'))).toBe(false);
  });

  it('an artifact filed under the default project before the fix moves to its chat project at the next start', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-t-'));
    const dbFile = join(dataDir, 'atlas.db');
    const a = await setup({ dbFile, dataDir });
    const chat = await datinelChat(a);
    const atlasChat = (await a.call<{ id: string }>('POST', '/agents/zurich/main-chat')).body.id;
    // As before #501: made in the Datinel chat, but filed under Atlas (the default project), in the home workspace.
    const docs = a.engine.documents;
    const wrong = docs.create('zurich', { kind: 'markdown', title: 'Edit plan', content: '# Edit plan', folder: 'Reel' }, 'zurich');
    const link = docs.create('zurich', { kind: 'url', title: 'Reel', content: '/api/files/zurich@datinel/out.mp4' }, 'zurich');
    docs.open(chat, wrong.id, 'zurich');
    docs.open(chat, link.id, 'zurich');
    // Left alone: one made in an Atlas chat, and one of a task.
    const right = docs.create('zurich', { kind: 'markdown', title: 'Atlas note', content: '# Atlas', folder: 'Reel' }, 'zurich');
    docs.open(atlasChat, right.id, 'zurich');
    expect(wrong).toMatchObject({ projectId: 'atlas', filesRoot: 'zurich' });
    await a.engine.stop();

    const b = await setup({ dbFile, dataDir });
    const moved = b.engine.documents.get(wrong.id);
    expect(moved).toMatchObject({ projectId: 'datinel', filesRoot: 'zurich@datinel', version: 1, path: wrong.path });
    expect(b.engine.documents.get(link.id)).toMatchObject({ projectId: 'datinel' });
    expect(b.engine.documents.get(right.id)).toMatchObject({ projectId: 'atlas' });
    expect(readFileSync(join(dataDir, 'projects', 'datinel', 'zurich', wrong.path), 'utf8')).toBe('# Edit plan');
    expect(existsSync(join(dataDir, 'workspaces', 'zurich', wrong.path))).toBe(false);
    expect(b.engine.documents.content(wrong.id).content).toBe('# Edit plan');
    // Its folder: « Reel » in Datinel; Atlas's « Reel » stays, it still holds the Atlas note.
    expect(b.engine.documents.folder(moved.folderId!)).toMatchObject({ name: 'Reel', projectId: 'datinel' });
    expect(b.engine.documents.folders('atlas').map((f) => f.name)).toEqual(['Reel']);
    expect(b.engine.documents.library({ project: 'datinel' }).map((d) => d.id).sort()).toEqual([wrong.id, link.id].sort());
    // Still open in the chat's panel; a second start moves nothing.
    expect(b.engine.documents.tabs(chat).map((t) => (t.kind === 'artifact' ? t.doc.id : null))).toContain(wrong.id);
    expect(b.engine.documents.refileChatArtifacts()).toBe(0);
    await b.engine.stop();
  });

  it('a moved folder left empty is removed from the default project', async () => {
    const a = await setup();
    const chat = await datinelChat(a);
    const docs = a.engine.documents;
    const d = docs.create('zurich', { kind: 'markdown', title: 'Only', content: '# Only', folder: 'Solo' }, 'zurich');
    docs.open(chat, d.id, 'zurich');
    expect(docs.refileChatArtifacts()).toBe(1);
    expect(docs.folders('atlas')).toEqual([]);
    expect(docs.folders('datinel').map((f) => f.name)).toEqual(['Solo']);
  });
});
