import { afterEach, describe, expect, it } from 'vitest';
import { testChat } from '../test/kit/index.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedSections, findSection, parseDocRef, splitSections, type ArtifactTab, type PanelTab, type ServerEvent, tabKey } from '@atlas/shared';
import { startEngine, type Engine } from './index.ts';
import { FakeProvider } from './providers/fake.ts';
import { MAX_TABS } from './documents.ts';
import { docToolSpecs, runDocTool } from './docTools.ts';

/** Tabs that are all artifacts here. */
const arts = (ts: PanelTab[]) => ts as ArtifactTab[];

let engines: Engine[] = [];
afterEach(async () => {
  for (const e of engines) await e.stop().catch(() => {});
  engines = [];
});

async function setup(fake = new FakeProvider([])) {
  const dataDir = mkdtempSync(join(tmpdir(), 'atlas-docs-'));
  const engine = await startEngine({ dbFile: ':memory:', dataDir, port: 0, dispatch: false, providers: () => fake, env: {} });
  engines.push(engine);
  const events: ServerEvent[] = [];
  engine.bus.on((e) => events.push(e));
  const ws = join(dataDir, 'workspaces', 'atlas');
  const put = (rel: string, content: string) => {
    mkdirSync(join(ws, rel, '..'), { recursive: true });
    writeFileSync(join(ws, rel), content);
  };
  return { engine, events, ws, put, docs: engine.documents, fake };
}

const DESIGN = '# Permissions design\n\nIntro.\n\n## Overview\nProfiles per agent.\n\n## Flow\nTool call → policy.\n\n```\n# not a heading\n```\n';

describe('markdown sections and references (shared)', () => {
  it('splits at headings 1-3 outside code fences, with unique ids', () => {
    const s = splitSections(DESIGN + '\n## Flow\nagain\n### Détails été\nx\n#### deep\ny\n');
    expect(s.map((x) => x.id)).toEqual(['permissions-design', 'overview', 'flow', 'flow-2', 'détails-été']);
    expect(s[2]!.text).toContain('# not a heading');
    expect(s[4]!.text).toContain('#### deep');
    expect(splitSections('before\n# A\nb').map((x) => x.id)).toEqual(['', 'a']);
    expect(findSection(s, 'FLOW')!.id).toBe('flow');
    expect(findSection(s, '#overview')!.title).toBe('Overview');
  });

  it('marks the sections that changed between two versions', () => {
    const after = DESIGN.replace('Profiles per agent.', 'Profiles per agent, editable.') + '\n## Storage\nrows\n';
    expect([...changedSections(DESIGN, after)]).toEqual(['overview', 'storage']);
  });

  it('still reads the quote of an old « Ask about this » message (before #304)', () => {
    const old = '❝ Permissions design › Flow\n(the user is asking about docs/perm.md, doc_ab12cd34 v2, section #flow; quoted below)\n> ## Flow';
    expect(parseDocRef(old)).toEqual({ label: 'Permissions design › Flow', docId: 'doc_ab12cd34', version: 2, section: 'flow' });
    expect(parseDocRef('❝ Board\n(the user is asking about links/board.url, doc_x v4; quoted below)')).toEqual({ label: 'Board', docId: 'doc_x', version: 4, section: null });
    expect(parseDocRef('just text')).toBeNull();
  });

  it('knows the first line of each section', () => {
    expect(splitSections(DESIGN).map((x) => [x.id, x.line])).toEqual([['permissions-design', 1], ['overview', 5], ['flow', 8]]);
  });
});

describe('documents: indexing and versions', () => {
  it('indexes a file, versions changes only, and keeps the title from the content', async () => {
    const { docs, put, events } = await setup();
    put('docs/perm.md', DESIGN);
    const d = docs.indexFile('atlas', 'docs/perm.md', 'atlas');
    expect(d).toMatchObject({ kind: 'markdown', title: 'Permissions design', path: 'docs/perm.md', version: 1, agentId: 'atlas' });
    expect(docs.indexFile('atlas', './docs/../docs/perm.md', 'atlas')).toMatchObject({ id: d.id, version: 1 }); // same content, same path
    put('docs/perm.md', DESIGN.replace('# Permissions design', '# Permissions v2'));
    const d2 = docs.indexFile('atlas', 'docs/perm.md', 'atlas');
    expect(d2).toMatchObject({ id: d.id, version: 2, title: 'Permissions v2' });
    expect(docs.versions(d.id).map((v) => v.version)).toEqual([2, 1]);
    expect(docs.content(d.id, 1).content).toBe(DESIGN);
    expect(events.filter((e) => e.type === 'document.updated')).toHaveLength(2);
  });

  it('refuses files the panel cannot show, missing ones and paths outside the workspace', async () => {
    const { docs, put } = await setup();
    put('notes.txt', 'x');
    expect(() => docs.indexFile('atlas', 'notes.txt', 'atlas')).toThrow(/\.md, \.html, \.svg and \.url/);
    expect(() => docs.indexFile('atlas', 'docs/none.md', 'atlas')).toThrow(/no file/);
    expect(() => docs.indexFile('atlas', '../../x.md', 'atlas')).toThrow(/outside/);
  });

  it('sync picks up new files in docs/, pages/, diagrams/ and changes to indexed ones (shell edits)', async () => {
    const { docs, put } = await setup();
    put('docs/a.md', '# A');
    put('pages/p.html', '<title>Mock</title><h1>x</h1>');
    put('diagrams/flow.svg', '<svg><title>Flow</title></svg>');
    put('src/ignored.md', '# not a doc folder');
    const first = docs.sync('atlas', 'atlas');
    expect(first.map((d) => [d.path, d.kind, d.title]).sort()).toEqual([
      ['diagrams/flow.svg', 'diagram', 'Flow'],
      ['docs/a.md', 'markdown', 'A'],
      ['pages/p.html', 'html', 'Mock'],
    ]);
    expect(docs.sync('atlas', 'atlas')).toEqual([]);
    put('docs/a.md', '# A\nmore');
    expect(docs.sync('atlas', 'atlas').map((d) => [d.path, d.version])).toEqual([['docs/a.md', 2]]);
  });

  it('reading the latest version re-syncs from the file', async () => {
    const { docs, put } = await setup();
    put('docs/a.md', '# A');
    const d = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    put('docs/a.md', '# A edited elsewhere');
    expect(docs.content(d.id)).toMatchObject({ version: 2, content: '# A edited elsewhere' });
  });

  it('restores an earlier version into the file, as a new version', async () => {
    const { docs, put, ws } = await setup();
    put('docs/a.md', 'one');
    const d = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    put('docs/a.md', 'two');
    docs.indexFile('atlas', 'docs/a.md', 'atlas');
    const r = docs.restore(d.id, 1, 'user');
    expect(r).toMatchObject({ version: 3, updatedBy: 'user' });
    expect(readFileSync(join(ws, 'docs/a.md'), 'utf8')).toBe('one');
    expect(() => docs.restore(d.id, 9, 'user')).toThrow(/no version 9/);
  });

  it('keeps the last 50 versions', async () => {
    const { docs, put } = await setup();
    put('docs/a.md', 'v0');
    const d = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    for (let i = 1; i <= 55; i++) {
      put('docs/a.md', 'v' + i);
      docs.indexFile('atlas', 'docs/a.md', 'atlas');
    }
    const vs = docs.versions(d.id);
    expect(vs).toHaveLength(50);
    expect(vs[0]!.version).toBe(56);
  });

});

describe('library', () => {
  it('lists every artifact fresh: unsynced files, links too', async () => {
    const { docs, put } = await setup();
    put('docs/a.md', '# A');
    expect(docs.library().map((d) => [d.kind, d.title])).toEqual([['markdown', 'A']]);
    put('diagrams/f.svg', '<svg><title>Flow</title></svg>');
    put('links/dev.url', 'http://localhost:5173\n');
    expect(docs.library().map((d) => [d.kind, d.title]).sort()).toEqual([['diagram', 'Flow'], ['markdown', 'A'], ['url', 'dev.url']]);
  });

  it('pins and unpins, and survives the event round trip', async () => {
    const { docs, put, events } = await setup();
    put('docs/a.md', '# A');
    const d = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    expect(d.pinned).toBe(false);
    expect(docs.pin(d.id, true).pinned).toBe(true);
    expect(docs.get(d.id).pinned).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'document.updated', doc: { id: d.id, pinned: true } });
    expect(docs.pin(d.id, false).pinned).toBe(false);
    expect(() => docs.pin('doc_none', true)).toThrow(/not found/);
  });

  it('belongs to the chat it was first opened in, else the chat its card came from', async () => {
    const { docs, put, engine } = await setup();
    const chat = engine.kanban.newChat('atlas');
    const other = engine.kanban.newChat('atlas');
    const card = engine.kanban.create({ title: 'From chat', body: '', status: 'todo', assignee: 'atlas', priority: 0, parents: [] }, 'atlas', chat.id);
    put('docs/a.md', '# A');
    put('docs/b.md', '# B');
    const a = docs.indexFile('atlas', 'docs/a.md', 'atlas', card.id);
    expect(a.chatId).toBe(chat.id);
    const b = docs.indexFile('atlas', 'docs/b.md', 'atlas');
    expect(b.chatId).toBeNull();
    docs.open(other.id, b.id, 'atlas');
    docs.open(chat.id, b.id, 'atlas');
    expect(docs.get(b.id).chatId).toBe(other.id); // first one wins
  });
});

describe('side panel tabs', () => {
  it('opens, focuses, scrolls, closes, and caps the tab count', async () => {
    const { docs, put, engine, events } = await setup();
    const chat = engine.kanban.newChat('atlas');
    put('docs/a.md', DESIGN);
    put('docs/b.md', '# B');
    const a = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    const b = docs.indexFile('atlas', 'docs/b.md', 'atlas');
    docs.open(chat.id, a.id, 'atlas');
    let tabs = arts(docs.open(chat.id, b.id, 'atlas'));
    expect(tabs.map((t) => [t.doc.id, t.active])).toEqual([[a.id, false], [b.id, true]]);
    tabs = arts(docs.open(chat.id, a.id, 'atlas', 'flow'));
    expect(tabs.find((t) => t.active)).toMatchObject({ doc: { id: a.id }, section: 'flow', openedBy: 'atlas' });
    expect(tabs.map((t) => t.doc.id)).toEqual([a.id, b.id]); // order kept
    tabs = arts(docs.focus(chat.id, b.id));
    expect(tabs.find((t) => t.active)!.doc.id).toBe(b.id);
    expect(arts(docs.close(chat.id, b.id)).map((t) => t.doc.id)).toEqual([a.id]);
    expect(docs.close(chat.id, null)).toEqual([]);
    expect(events.filter((e) => e.type === 'panel.updated').length).toBeGreaterThanOrEqual(6);
    for (let i = 0; i < MAX_TABS + 2; i++) {
      put(`docs/n${i}.md`, '# ' + i);
      docs.open(chat.id, docs.indexFile('atlas', `docs/n${i}.md`, 'atlas').id, 'atlas');
    }
    expect(docs.tabs(chat.id)).toHaveLength(MAX_TABS);
    expect(arts(docs.tabs(chat.id))[0]!.doc.title).toBe('2');
  });

  it('brings a chat\'s tabs and the active one back after a restart (#302)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-docs-'));
    const dbFile = join(dataDir, 'atlas.db');
    const start = async () => {
      const e = await startEngine({ dbFile, dataDir, port: 0, dispatch: false, providers: () => new FakeProvider([]), env: {}, memoryReview: false });
      engines.push(e);
      return e;
    };
    const first = await start();
    const chat = first.kanban.newChat('atlas');
    const ws = join(dataDir, 'workspaces', 'atlas');
    mkdirSync(join(ws, 'docs'), { recursive: true });
    for (const n of ['a', 'b', 'c']) writeFileSync(join(ws, `docs/${n}.md`), '# ' + n);
    const [a, b, c] = ['a', 'b', 'c'].map((n) => first.documents.indexFile('atlas', `docs/${n}.md`, 'atlas'));
    for (const d of [a!, b!, c!]) arts(first.documents.open(chat.id, d.id, 'atlas'));
    const before = arts(first.documents.focus(chat.id, a!.id));
    await first.stop();
    const second = await start();
    const after = arts(second.documents.tabs(chat.id));
    expect(after.map((t) => [t.kind, t.doc.id, t.active])).toEqual([['artifact', a!.id, true], ['artifact', b!.id, false], ['artifact', c!.id, false]]);
    expect(after.map((t) => t.focusedAt)).toEqual(before.map((t) => t.focusedAt));
  });

  it('remembers the version the user saw, for « changed » marks', async () => {
    const { docs, put, engine } = await setup();
    const chat = engine.kanban.newChat('atlas');
    put('docs/a.md', DESIGN);
    const a = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    docs.open(chat.id, a.id, 'atlas');
    put('docs/a.md', DESIGN + '\n## Storage\nrows\n');
    docs.indexFile('atlas', 'docs/a.md', 'atlas');
    expect(arts(docs.tabs(chat.id))[0]).toMatchObject({ seenVersion: 1, doc: { version: 2 } });
    expect(arts(docs.seen(chat.id, a.id))[0]!.seenVersion).toBe(2);
  });

  it('belongs to direct chats only', async () => {
    const { docs, put, engine } = await setup();
    const card = engine.kanban.create({ title: 'x' }, 'user');
    put('docs/a.md', '# A');
    const a = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    expect(() => docs.open(card.id, a.id, 'user')).toThrow(/not a direct chat/);
  });
});

describe('the pane as a workbench (#505)', () => {
  const keys = (ts: PanelTab[]) => ts.map((t) => tabKey(t) + (t.active ? '*' : ''));

  it('opens a link clicked inside a tab right after it; an open one is only switched to (no duplicate)', async () => {
    const { docs, put, engine } = await setup();
    const chat = engine.kanban.newChat('atlas');
    const task = engine.kanban.create({ title: 'Build it' }, 'user');
    for (const n of ['a', 'b', 'c']) put(`docs/${n}.md`, '# ' + n);
    const [a, b, c] = ['a', 'b', 'c'].map((n) => docs.indexFile('atlas', `docs/${n}.md`, 'atlas'));
    docs.open(chat.id, a!.id, 'user');
    docs.open(chat.id, b!.id, 'user');
    docs.openTask(chat.id, task.id, 'user');
    docs.focusTask(chat.id, task.id);
    docs.focus(chat.id, a!.id);
    // From inside a (the active tab): the new tab goes right after it and becomes active.
    expect(keys(docs.open(chat.id, c!.id, 'user', null, true))).toEqual([`artifact:${a!.id}`, `artifact:${c!.id}*`, `artifact:${b!.id}`, `task:${task.id}`]);
    expect(keys(docs.openFile(chat.id, 'notes.txt', 'user', 3, true))).toEqual([`artifact:${a!.id}`, `artifact:${c!.id}`, 'file:notes.txt*', `artifact:${b!.id}`, `task:${task.id}`]);
    // Reopening an open tab switches to it, where it is.
    const again = docs.open(chat.id, b!.id, 'user', null, true);
    expect(keys(again)).toEqual([`artifact:${a!.id}`, `artifact:${c!.id}`, 'file:notes.txt', `artifact:${b!.id}*`, `task:${task.id}`]);
    expect(keys(docs.openTask(chat.id, task.id, 'user', true))).toHaveLength(5);
    // Without `after` (an agent, the launcher): the end of the strip.
    expect(keys(docs.openLibrary(chat.id, 'user')).at(-1)).toBe('library*');
    expect(keys(docs.openLibrary(chat.id, 'user'))).toHaveLength(6);
  });

  it('keeps task and Library tabs with the full task, closes them, and brings them back after a restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-docs-'));
    const dbFile = join(dataDir, 'atlas.db');
    const start = async () => {
      const e = await startEngine({ dbFile, dataDir, port: 0, dispatch: false, providers: () => new FakeProvider([]), env: {}, memoryReview: false });
      engines.push(e);
      return e;
    };
    const first = await start();
    const chat = first.kanban.newChat('atlas');
    const other = first.kanban.newChat('atlas');
    const task = first.kanban.create({ title: 'Build it' }, 'user');
    const t2 = first.kanban.create({ title: 'Test it' }, 'user');
    expect(() => first.documents.openTask(chat.id, other.id, 'user')).toThrow(/a chat, not a task/);
    first.documents.openTask(chat.id, task.id, 'user');
    first.documents.openLibrary(chat.id, 'user');
    first.documents.focusTask(chat.id, task.id);
    first.documents.openTask(chat.id, t2.id, 'user', true);
    const tab = first.documents.tabs(chat.id)[0]!;
    expect(tab).toMatchObject({ kind: 'task', card: { id: task.id, title: 'Build it' }, openedBy: 'user' });
    await first.stop();
    const second = await start();
    expect(keys(second.documents.tabs(chat.id))).toEqual([`task:${task.id}`, `task:${t2.id}*`, 'library']);
    expect(keys(second.documents.closeTask(chat.id, t2.id))).toEqual([`task:${task.id}*`, 'library']);
    expect(keys(second.documents.closeLibrary(chat.id))).toEqual([`task:${task.id}*`]);
    expect(() => second.documents.closeLibrary(chat.id)).toThrow(/not open/);
    // A deleted task leaves the pane with it.
    second.kanban.remove(task.id);
    expect(second.documents.tabs(chat.id)).toEqual([]);
    second.documents.openTask(chat.id, t2.id, 'user');
    second.documents.openLibrary(chat.id, 'user');
    expect(second.documents.close(chat.id, null)).toEqual([]);
  });
});

describe("Master's terminal tab (#506)", () => {
  const keys = (ts: PanelTab[]) => ts.map((t) => tabKey(t) + (t.active ? '*' : ''));

  it('one per chat, in the chat agent’s workspace; kept across a restart (only the tab: no output column exists)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-docs-'));
    const dbFile = join(dataDir, 'atlas.db');
    const start = async () => {
      const e = await startEngine({ dbFile, dataDir, port: 0, dispatch: false, providers: () => new FakeProvider([]), env: {}, memoryReview: false });
      engines.push(e);
      return e;
    };
    const first = await start();
    const chat = first.kanban.newChat('atlas');
    const opened = first.documents.openTerminal(chat.id, 'user');
    expect(keys(opened)).toEqual(['terminal*']);
    const tab = opened[0]!;
    expect(tab).toMatchObject({ kind: 'terminal', cwd: join(dataDir, 'workspaces', 'atlas'), openedBy: 'user' });
    first.documents.openLibrary(chat.id, 'user');
    // The icon again: switched to, never a second one.
    expect(keys(first.documents.openTerminal(chat.id, 'user'))).toEqual(['terminal*', 'library']);
    // The table keeps the tab's place and times only: nothing the shell shows or runs.
    const cols = (first.db.prepare("SELECT name FROM pragma_table_info('panel_terminal')").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(['chat_id', 'opened_by', 'opened_at', 'focused_at', 'pos']);
    await first.stop();
    // After a restart the tab is back with its first opening time: the desktop app sees it is older than its own start
    // and opens a new shell with the restart note (apps/desktop/src/terminal.test.ts).
    const second = await start();
    const back = second.documents.tabs(chat.id).find((t) => t.kind === 'terminal');
    expect(back).toMatchObject({ kind: 'terminal', openedAt: tab.openedAt });
    expect(keys(second.documents.closeTerminal(chat.id))).toEqual(['library*']);
    expect(() => second.documents.closeTerminal(chat.id)).toThrow(/not open/);
    second.documents.openTerminal(chat.id, 'user');
    expect(second.documents.close(chat.id, null)).toEqual([]);
  });

  it('no agent reaches it: panel_close leaves it and doesn’t count it, no tool names it', async () => {
    const { docs, put, engine } = await setup();
    const chat = engine.kanban.newChat('atlas');
    put('docs/a.md', '# A');
    const ctx = { documents: docs, agentId: 'atlas', chatId: chat.id, cardId: null };
    expect(runDocTool('panel_open', { path: 'docs/a.md' }, ctx).isError).toBe(false);
    docs.openTerminal(chat.id, 'user');
    expect(runDocTool('panel_close', { path: 'docs/a.md' }, ctx).output).toContain('0 tabs left');
    expect(keys(docs.tabs(chat.id))).toEqual(['terminal*']);
    expect(runDocTool('panel_close', {}, ctx).isError).toBe(false);
    expect(keys(docs.tabs(chat.id))).toEqual(['terminal*']);
    expect(JSON.stringify(docToolSpecs())).not.toMatch(/terminal/i);
  });
});

describe('panel tools', () => {
  it('panel_open from a card opens in its origin chat and attaches the document to the card', async () => {
    const { docs, put, engine } = await setup();
    const chat = engine.kanban.newChat('atlas');
    const card = engine.kanban.create({ title: 'Perm design', assignee: 'atlas' }, 'atlas', chat.id);
    put('docs/perm.md', DESIGN);
    const ctx = { documents: docs, agentId: 'atlas', chatId: chat.id, cardId: card.id };
    const r = runDocTool('panel_open', { path: 'docs/perm.md', section: 'Flow' }, ctx);
    expect(r).toMatchObject({ isError: false });
    expect(r.output).toContain('scrolled to #flow');
    expect(docs.tabs(chat.id)[0]).toMatchObject({ section: 'flow', cardTitle: 'Perm design', doc: { cardId: card.id } });
    expect(docs.list({ cardId: card.id })).toHaveLength(1);

    const bad = runDocTool('panel_open', { path: 'docs/perm.md', section: 'Nope' }, ctx);
    expect(bad.isError).toBe(true);
    expect(bad.output).toContain('#overview (Overview)');
    expect(runDocTool('panel_open', {}, ctx).output).toMatch(/give the artifact/);
    expect(runDocTool('panel_close', { path: 'docs/perm.md' }, ctx).output).toContain('0 tabs left');
    expect(runDocTool('panel_close', { path: 'docs/perm.md' }, ctx).isError).toBe(true);
  });

  it('panel_open on a card without a chat only indexes and attaches', async () => {
    const { docs, put, engine } = await setup();
    const card = await testChat(engine, { title: 'x' });
    put('pages/p.html', '<h1>P</h1>');
    const r = runDocTool('panel_open', { path: 'pages/p.html' }, { documents: docs, agentId: 'atlas', chatId: null, cardId: card.id });
    expect(r.output).toContain('opens it from the task');
    expect(docs.list({ cardId: card.id })[0]).toMatchObject({ kind: 'html' });
  });

  it('in a run: write_file indexes the doc, panel_open shows it, the prompt explains documents', async () => {
    const fake = new FakeProvider([
      [{ type: 'tool_use', id: 't1', name: 'write_file', input: { path: 'docs/plan.md', content: '# Plan\n## Steps\n1' } }],
      [{ type: 'tool_use', id: 't2', name: 'panel_open', input: { path: 'docs/plan.md', section: 'steps' } }],
      [{ type: 'text', text: 'Open on your right.' }],
    ]);
    const { engine, docs } = await setup(fake);
    const chat = engine.kanban.newChat('atlas');
    engine.kanban.appendMessage(chat.id, 'user', 'user', [{ type: 'text', text: 'plan it' }]);
    engine.runner.wake(chat.id, { kind: 'chat' });
    await engine.runner.settled(chat.id);
    expect(fake.calls[0]!.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['artifact_create', 'artifact_update', 'artifact_list', 'artifact_read', 'panel_open', 'panel_close']));
    expect(fake.calls[0]!.tools.map((t) => t.name).some((n) => n.startsWith('canvas'))).toBe(false);
    expect(fake.calls[0]!.system).toContain('artifact_create saves one');
    expect(fake.calls[0]!.system).not.toMatch(/canvas/i);
    const tab = docs.tabs(chat.id)[0]!;
    expect(tab).toMatchObject({ section: 'steps', openedBy: 'atlas', doc: { title: 'Plan', version: 1, cardId: null } });
  });
});

describe('artifacts (#120)', () => {
  it('artifact_create writes the file from the title, files it in a folder (created if new) and shows it', async () => {
    const { docs, ws, engine } = await setup();
    const chat = engine.kanban.newChat('atlas');
    const ctx = { documents: docs, agentId: 'atlas', chatId: chat.id, cardId: null };
    const r = runDocTool('artifact_create', { kind: 'markdown', title: 'Viewer spec', content: '# Viewer spec\nbody', folder: 'Artifacts redesign' }, ctx);
    expect(r.isError).toBe(false);
    expect(r.output).toMatch(/^created Viewer spec \(doc_[\w-]+, docs\/viewer-spec\.md, v1\) in Artifacts redesign; shown in the side panel/);
    expect(readFileSync(join(ws, 'docs/viewer-spec.md'), 'utf8')).toBe('# Viewer spec\nbody');
    const d = docs.byPath('atlas', 'docs/viewer-spec.md')!;
    expect(docs.folder(d.folderId!).name).toBe('Artifacts redesign');
    expect(arts(docs.tabs(chat.id))[0]!.doc.id).toBe(d.id);
    // Same title again: a new file, same folder (found case-insensitively).
    const again = runDocTool('artifact_create', { kind: 'markdown', title: 'Viewer spec', content: 'x', folder: 'artifacts REDESIGN' }, ctx);
    expect(again.output).toContain('docs/viewer-spec-2.md');
    expect(docs.folders()).toHaveLength(1);
  });

  it('links: a .url file holding the address, titled by its name; svg goes to diagrams/', async () => {
    const { docs } = await setup();
    const ctx = { documents: docs, agentId: 'atlas', chatId: null, cardId: null };
    const r = runDocTool('artifact_create', { kind: 'url', title: 'Composer dev server', content: 'http://localhost:5173' }, ctx);
    expect(r.output).toContain('links/composer-dev-server.url, v1');
    expect(docs.byPath('atlas', 'links/composer-dev-server.url')).toMatchObject({ kind: 'url', title: 'Composer dev server', folderId: null });
    expect(runDocTool('artifact_create', { kind: 'url', title: 'bad', content: 'javascript:alert(1)' }, ctx).isError).toBe(true);
    expect(runDocTool('artifact_create', { kind: 'svg', title: 'Flow', content: '<svg/>' }, ctx).output).toContain('diagrams/flow.svg');
  });

  it('artifact_update: whole content or one replacement, a new version each; title renames', async () => {
    const { docs, engine } = await setup();
    const chat = engine.kanban.newChat('atlas');
    const ctx = { documents: docs, agentId: 'atlas', chatId: chat.id, cardId: null };
    runDocTool('artifact_create', { kind: 'html', title: 'Feed', content: '<p>one</p>' }, ctx);
    const d = docs.byPath('atlas', 'pages/feed.html')!;
    expect(runDocTool('artifact_update', { artifact: d.id, old_text: 'one', new_text: 'two' }, ctx).output).toMatch(/^updated Feed \(doc_[\w-]+, pages\/feed\.html, v2\)/);
    expect(runDocTool('artifact_update', { path: 'pages/feed.html', content: '<p>three</p>' }, ctx).output).toContain(', v3)');
    expect(runDocTool('artifact_update', { artifact: d.id, old_text: 'nope', new_text: 'x' }, ctx).isError).toBe(true);
    expect(runDocTool('artifact_update', { artifact: d.id, title: 'Price feed health' }, ctx).output).toContain('unchanged Price feed health');
    expect(docs.get(d.id)).toMatchObject({ title: 'Price feed health', version: 3 });
    expect(docs.content(d.id, 2).content).toBe('<p>two</p>');
    const read = runDocTool('artifact_read', { artifact: d.id, version: 1 }, ctx);
    expect(read.output).toContain('v1 of 3');
    expect(read.output).toContain('<p>one</p>');
    expect(runDocTool('artifact_list', {}, ctx).output).toContain('Price feed health · v3 · Unfiled');
  });

  it('folders: rename, delete moves artifacts to Unfiled; pinned and moved', async () => {
    const { docs, put, events } = await setup();
    put('docs/a.md', '# A');
    const a = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    const f = docs.createFolder('  Data   feeds ');
    expect(f.name).toBe('Data feeds');
    expect(() => docs.createFolder('data FEEDS')).toThrow(/exists/);
    expect(docs.move(a.id, f.id).folderId).toBe(f.id);
    expect(docs.renameFolder(f.id, 'Feeds').name).toBe('Feeds');
    docs.deleteFolder(f.id);
    expect(docs.get(a.id).folderId).toBeNull();
    expect(docs.folders()).toEqual([]);
    expect(events.some((e) => e.type === 'folders.updated')).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'document.updated', doc: { id: a.id, folderId: null } });
    expect(() => docs.move(a.id, 'fld_none')).toThrow(/not found/);
  });

  it('search: titles and content (html without tags), title hits first, content hits with a snippet', async () => {
    const { docs, put } = await setup();
    put('docs/spec.md', '# Viewer spec\n\nThe version picker lists every version.');
    put('pages/feed.html', '<html><head><style>.picker{}</style></head><body><h1>Feed</h1><p>No picker here, just prices.</p></body></html>');
    put('docs/picker.md', '# Picker notes');
    docs.library();
    const hits = docs.search('PICKER');
    expect(hits.map((h) => h.doc.title)).toEqual(['Picker notes', expect.any(String), expect.any(String)]);
    expect(hits[0]!.snippet).toContain('Picker');
    const feed = hits.find((h) => h.doc.title === 'Feed')!;
    expect(feed.snippet).toBe('Feed No picker here, just prices.');
    expect(docs.search('zzz')).toEqual([]);
    expect(docs.search('  ')).toEqual([]);
  });
});

describe('deleting an artifact (#242)', () => {
  it('removes the file, every version and its panel tabs, for good; sync does not bring it back', async () => {
    const { docs, put, engine, events, ws } = await setup();
    const chat = engine.kanban.newChat('atlas');
    put('docs/gone.md', '# Gone\nv1');
    const d = docs.indexFile('atlas', 'docs/gone.md', 'atlas');
    put('docs/gone.md', '# Gone\nv2');
    docs.indexFile('atlas', 'docs/gone.md', 'atlas');
    docs.open(chat.id, d.id, 'user');
    put('docs/kept.md', '# Kept');
    const kept = docs.indexFile('atlas', 'docs/kept.md', 'atlas');

    const res = await fetch(`${engine.url}/api/documents/${d.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: d.id, versions: 2, file: true });
    expect(existsSync(join(ws, 'docs/gone.md'))).toBe(false);
    expect(() => docs.get(d.id)).toThrow(/not found/);
    expect(engine.db.prepare('SELECT COUNT(*) AS n FROM document_versions WHERE doc_id = ?').get(d.id)).toEqual({ n: 0 });
    expect(docs.tabs(chat.id)).toEqual([]);
    expect(events).toContainEqual({ type: 'document.deleted', id: d.id });
    expect(events).toContainEqual(expect.objectContaining({ type: 'panel.updated', chatId: chat.id, tabs: [] }));
    expect(docs.library().map((x) => x.id)).toEqual([kept.id]);
    expect((await fetch(`${engine.url}/api/documents/${d.id}`)).status).toBe(404);
    expect((await fetch(`${engine.url}/api/documents/${d.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('deletes an artifact whose file is already gone', async () => {
    const { docs, put, ws } = await setup();
    put('docs/a.md', '# A');
    const a = docs.indexFile('atlas', 'docs/a.md', 'atlas');
    rmSync(join(ws, 'docs/a.md'));
    expect(docs.remove(a.id)).toMatchObject({ versions: 1, file: false });
    expect(docs.library()).toEqual([]);
  });

  it('a file that cannot be deleted stops it: nothing changes', async () => {
    const { docs, put, ws } = await setup();
    put('docs/dir.md/x', 'not a file'); // docs/dir.md is a folder: unlink fails with EISDIR/EPERM
    put('docs/b.md', '# B');
    const b = docs.indexFile('atlas', 'docs/b.md', 'atlas');
    engines[0]!.db.prepare("UPDATE documents SET path = 'docs/dir.md' WHERE id = ?").run(b.id);
    expect(() => docs.remove(b.id)).toThrow(/could not delete the file docs\/dir\.md.*the artifact is kept/);
    expect(docs.get(b.id).version).toBe(1);
    expect(existsSync(join(ws, 'docs/dir.md/x'))).toBe(true);
  });

  it('artifact_delete: own artifacts only, by id or path', async () => {
    const { docs, put, engine } = await setup();
    engine.agents.create({ id: 'paris', rolePrompt: 'designer', modelId: 'sonnet' });
    const chat = engine.kanban.newChat('atlas');
    put('pages/mock.html', '<h1>Mock</h1>');
    const mine = docs.indexFile('atlas', 'pages/mock.html', 'atlas');
    const ctx = (agentId: string) => ({ documents: docs, agentId, chatId: chat.id, cardId: null });

    const refused = runDocTool('artifact_delete', { artifact: mine.id }, ctx('paris'));
    expect(refused).toMatchObject({ isError: true });
    expect(refused.output).toMatch(/@atlas's artifact: you can delete only your own/);
    expect(docs.get(mine.id).id).toBe(mine.id);

    expect(runDocTool('artifact_delete', { path: 'pages/mock.html' }, ctx('atlas')).output).toBe(`deleted Mock (${mine.id}, pages/mock.html): 1 version and the file removed`);
    expect(() => docs.get(mine.id)).toThrow(/not found/);
    expect(runDocTool('artifact_delete', { path: 'pages/mock.html' }, ctx('atlas')).output).toMatch(/no artifact pages\/mock\.html/);
    expect(runDocTool('artifact_delete', {}, ctx('atlas')).output).toMatch(/give the artifact/);
  });
});
