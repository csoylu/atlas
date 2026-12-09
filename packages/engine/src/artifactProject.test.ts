import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentBlock } from '@atlas/shared';
import { launch, testChat } from '../test/kit/index.ts';
import type { ModelRequest } from './providers/types.ts';

/** #501, #562: an artifact belongs to the project of the chat that makes it, in that project's chats' folder. */

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const use = (id: string, name: string, input: unknown): ContentBlock[] => [{ type: 'tool_use', id, name, input }];
const results = (req: ModelRequest) => req.messages.at(-1)!.content.flatMap((b) => (b.type === 'tool_result' ? [String(b.content)] : []));

describe('artifacts follow the project of their chat (#501)', () => {
  it("artifact_create in a chat of project B files it under B, in B's files, listed there", async () => {
    const l = await launch({
      dispatch: false,
      env: {},
      script: [
        use('t1', 'artifact_create', { kind: 'markdown', title: 'Reel plan', content: '# Reel plan', folder: 'Reels' }),
        use('t2', 'artifact_list', {}),
        use('t3', 'panel_open', { path: 'docs/reel-plan.md' }),
        text('done'),
      ],
    });
    l.engine.projects.create({ name: 'Datinel' });
    const chat = await testChat(l.engine, { project: 'datinel' });
    l.engine.kanban.appendMessage(chat.id, 'user', 'user', text('make a plan'));
    l.engine.runner.wake(chat.id);
    await l.engine.runner.settled(chat.id);
    const calls = l.fake.calls;
    expect(results(calls[1]!)[0]).toMatch(/^created Reel plan/);
    expect(results(calls[2]!)[0]).toContain('Reel plan');
    expect(results(calls[3]!)[0]).toMatch(/^opened Reel plan/);

    const [doc] = l.engine.documents.library({ project: 'datinel' });
    expect(doc).toMatchObject({ title: 'Reel plan', projectId: 'datinel', filesRoot: 'chat@datinel', path: 'docs/reel-plan.md' });
    expect(l.engine.documents.folder(doc!.folderId!).projectId).toBe('datinel');
    expect(l.engine.documents.library({ project: 'atlas' })).toEqual([]);
    expect(existsSync(join(l.dataDir, 'project-files', 'datinel', 'docs', 'reel-plan.md'))).toBe(true);
    // Served under the project's chats' root.
    const served = await fetch(`${l.engine.url}/api/files/chat@datinel/docs/reel-plan.md`);
    expect(await served.text()).toBe('# Reel plan');
  });
});
