import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { actionCaption, type ContentBlock } from '@atlas/shared';
import { launch, until } from '../test/kit/index.ts';
import type { BrowserDialog, BrowserHost, HostEvent, HostTab } from './browser.ts';
import type { ModelRequest } from './providers/types.ts';
import type { SecretStore } from './secrets.ts';
import { keyEvents, STOPPED, STOPPED_NOW, renderAxTree, runBrowserTool, timedOut } from './browserTools.ts';

/** #298 S7: the agent's browser tools against a fake BrowserHost that answers CDP for a small page. */

const SECRET = 'tok-very-secret-123456';
/** A 1×1 png. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** One page: a button (ref 5), a text box (ref 7, its value), a select (ref 9). */
class FakeHost implements BrowserHost {
  cleared: string[] = [];
  async clearData(partition: string): Promise<void> {
    this.cleared.push(partition);
  }
  sent: { method: string; params?: Record<string, unknown> }[] = [];
  url = '';
  value = '';
  files: { files: string[]; objectId: string }[] = [];
  entries: { id: number; url: string; title: string }[] = [];
  private listeners = new Set<(e: HostEvent) => void>();
  /** Views made (a closed one is made again by the next open, and loads its page: #520's remake). */
  views = new Set<string>();
  open(t: HostTab) {
    const fresh = !this.views.has(t.id);
    this.views.add(t.id);
    if (!t.url || !(t.load || fresh)) return;
    this.go(t.id, t.url);
  }
  /** #520: the page asks to stay (beforeunload): an agent's navigation leaves it anyway, and the host says so. */
  guard = false;
  private go(id: string, url: string) {
    if (this.guard && this.url) {
      this.guard = false;
      setTimeout(() => this.emit({ type: 'left', id }), 1);
    }
    this.url = url;
    this.entries.push({ id: this.entries.length + 1, url, title: `Title of ${new URL(url).pathname}` });
    // The page loads a moment later, as a real view does.
    setTimeout(() => {
      this.emit({ type: 'loading', id, loading: true });
      this.emit({ type: 'navigated', id, url });
      this.emit({ type: 'loading', id, loading: false });
    }, 5);
  }
  reloads = 0;
  history(id: string, action: string) {
    if (action !== 'reload') return;
    this.reloads++;
    setTimeout(() => {
      this.emit({ type: 'loading', id, loading: true });
      this.emit({ type: 'loading', id, loading: false });
    }, 5);
  }
  closed = 0;
  close(id: string) {
    this.closed++;
    this.views.delete(id);
    this.silent.clear(); // a new view: a page that answers
  }
  /**
   * #520: a JavaScript dialog. While one is open the page answers no CDP command but the browser's own (the
   * navigation history), as a real renderer blocked in alert() does; answering it lets the waiting commands go on.
   */
  dialog: BrowserDialog | null = null;
  answers: { accept: boolean; text?: string }[] = [];
  private held: (() => void)[] = [];
  /** A click that leads the page to open this dialog (a « Delete » button with a confirm). */
  clickOpens: BrowserDialog | null = null;
  openDialog(id: string, d: BrowserDialog) {
    this.dialog = d;
    this.emit({ type: 'dialog', id, dialog: d });
  }
  answer(id: string, accept: boolean, text?: string) {
    if (!this.dialog) throw new Error('no dialog');
    this.answers.push({ accept, ...(text !== undefined ? { text } : {}) });
    this.dialog = null;
    this.emit({ type: 'dialog', id, dialog: null });
    for (const go of this.held.splice(0)) go();
  }

  show() {}
  driver: 'agent' | 'master' = 'master';
  setDriver(_id: string, d: 'agent' | 'master') {
    this.driver = d;
  }
  /** Master's own click or key in the page (#525). */
  input(id: string) {
    this.emit({ type: 'input', id });
  }
  /** Pictures taken by the host (#519: the agent's screenshot, drawn even for a tab not on screen). */
  captured = 0;
  /** #539: what an Electron view that draws nothing gave (an empty image). */
  emptyPicture = false;
  async capture() {
    this.captured++;
    return { image: 'data:image/png;base64,' + (this.emptyPicture ? '' : PNG), width: 800, height: 600, scroll: { x: 0, y: 0 } };
  }
  /** What the pane showed over the page (#306): the caption and the pulse's spot. */
  signals: { caption: string; point: { x: number; y: number } | null }[] = [];
  signal(_id: string, s: { caption: string; point: { x: number; y: number } | null }) {
    this.signals.push(s);
  }
  /** CDP methods the page never answers (#452: a dialog open, a page that does not draw). */
  silent = new Set<string>();
  async send(id: string, method: string, params?: Record<string, unknown>) {
    this.sent.push({ method, ...(params ? { params } : {}) });
    if (this.silent.has(method)) return new Promise(() => {});
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased' && this.clickOpens) {
      const d = this.clickOpens;
      this.clickOpens = null;
      setTimeout(() => this.openDialog(id, d), 1);
      return new Promise((ok) => this.held.push(() => ok({})));
    }
    if (this.dialog && method !== 'Page.getNavigationHistory') return new Promise((ok) => this.held.push(() => ok(this.send(id, method, params))));
    const cur = this.entries.length - 1;
    switch (method) {
      case 'Page.getNavigationHistory':
        return { currentIndex: cur, entries: this.entries };
      case 'Accessibility.getFullAXTree':
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'page' }, childIds: ['2', '3', '4', '6'], backendDOMNodeId: 1 },
            { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Click me' }, childIds: ['21'], backendDOMNodeId: 5 },
            { nodeId: '21', parentId: '2', role: { value: 'StaticText' }, name: { value: 'Click me' } },
            { nodeId: '3', parentId: '1', role: { value: 'textbox' }, name: { value: 'Name' }, value: { value: this.value }, backendDOMNodeId: 7, properties: [{ name: 'focused', value: { value: true } }] },
            { nodeId: '4', parentId: '1', role: { value: 'generic' }, childIds: ['41'], ignored: false },
            { nodeId: '41', parentId: '4', role: { value: 'StaticText' }, name: { value: `token ${SECRET}` } },
            { nodeId: '6', parentId: '1', role: { value: 'combobox' }, name: { value: 'Size' }, backendDOMNodeId: 9 },
          ],
        };
      case 'Accessibility.getPartialAXTree': {
        const names: Record<number, [string, string]> = { 5: ['button', 'Click me'], 7: ['textbox', 'Name'], 9: ['combobox', 'Size'] };
        const n = names[params?.backendNodeId as number];
        if (!n) throw new Error('No node with given id found');
        return { nodes: [{ nodeId: 'x', role: { value: n[0] }, name: { value: n[1] }, backendDOMNodeId: params!.backendNodeId }] };
      }
      case 'DOM.getContentQuads':
        if (params?.backendNodeId === 404) throw new Error('No node with given id found');
        return { quads: [[10, 20, 110, 20, 110, 60, 10, 60]] };
      case 'DOM.resolveNode':
        return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      case 'Runtime.callFunctionOn':
        // The upload's search for its file input (#511): ref 11 is the « Add photos » button next to a hidden input.
        if (String(params?.functionDeclaration).includes('input[type=file]')) {
          return params?.objectId === 'obj-11'
            ? { result: { type: 'object', subtype: 'node', objectId: 'file-input' } }
            : { result: { type: 'string', value: 'this element is not a file input, and no file input is near it' } };
        }
        return { result: { value: null } };
      case 'DOM.setFileInputFiles':
        this.files.push(params as { files: string[]; objectId: string });
        return {};
      case 'Input.insertText':
        this.value += String(params!.text);
        return {};
      case 'Page.getLayoutMetrics':
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      case 'Page.navigateToHistoryEntry': {
        const i = this.entries.findIndex((h) => h.id === params!.entryId);
        this.entries = this.entries.slice(0, i + 1);
        this.url = this.entries[i]!.url;
        this.emit({ type: 'navigated', id, url: this.url });
        return {};
      }
      case 'Page.captureScreenshot':
        // Never answers for a view that is not on screen (#514): the agent's picture must not come from here.
        return new Promise(() => {});
      default:
        return {};
    }
  }
  pills: [string, unknown][] = [];
  pill(id: string, p: unknown) {
    this.pills.push([id, p]);
  }
  flashes: [string, string, string | null][] = [];
  async flash(id: string, passage: string, selector: string | null) {
    this.flashes.push([id, passage, selector]);
    return passage !== 'gone';
  }
  on(l: (e: HostEvent) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(e: HostEvent) {
    for (const l of this.listeners) l(e);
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

const use = (id: string, name: string, input: Record<string, unknown>): ContentBlock[] => [{ type: 'tool_use', id, name, input }];
const lastResult = (req: ModelRequest) => req.messages.at(-1)!.content.flatMap((b) => (b.type === 'tool_result' ? [b] : []))[0]!;

async function setup(withHost = true) {
  const host = new FakeHost();
  const l = await launch({ dispatch: false, env: {}, ...(withHost ? { browser: host } : {}) });
  const chat = await l.chat();
  const ctx = (runId = 'r_test') => ({ browser: l.engine.browser, chatId: chat.id, runId, workdir: l.workdir, signal: new AbortController().signal });
  const tool = (name: string, input: Record<string, unknown>, runId?: string) => runBrowserTool(name, input, ctx(runId));
  /** A run of the chat's agent going now (#525: what Master's Stop stops). */
  const live = (id: string) =>
    l.engine.db.prepare("INSERT INTO runs (id, card_id, agent_id, status, started_at) VALUES (?, ?, 'atlas', 'running', ?)").run(id, chat.id, new Date().toISOString());
  const end = (id: string) => l.engine.db.prepare("UPDATE runs SET status = 'done', ended_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  return { ...l, host, chat, tool, live, end };
}

describe('browser tools (#298 S7)', () => {
  it('offered only where the engine has a browser host; elsewhere not in the list (and refused by name)', async () => {
    for (const withHost of [true, false]) {
      const store = new MemoryStore();
      const l = await launch({ dispatch: false, env: {}, secrets: store, script: [use('t1', 'browser_snapshot', {}), [{ type: 'text', text: 'ok' }]], ...(withHost ? { browser: new FakeHost() } : {}) });
      const card = l.engine.kanban.create({ title: 'b', assignee: 'atlas' }, 'user');
      l.engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
      l.engine.runner.wake(card.id);
      await l.engine.runner.settled(card.id);
      const names = l.fake.calls[0]!.tools.map((t) => t.name);
      const browserNames = names.filter((n) => n.startsWith('browser_'));
      expect(browserNames).toEqual(withHost ? ['browser_open', 'browser_snapshot', 'browser_act'] : []);
      expect(names).not.toContain('browser_ask'); // #525: no hand-over; an agent asks Master with a normal question
      expect(names).toContain('screenshot'); // unchanged
      const r = lastResult(l.fake.calls[1]!);
      expect(r.content).toBe(withHost ? "No page is open in this chat's browser: browser_open a URL first." : 'unknown tool browser_snapshot');
      expect(r.is_error).toBe(true);
    }
  });

  it('a run: browser_open returns the snapshot with refs; secret values on the page are hidden (rule 5)', async () => {
    const store = new MemoryStore();
    const host = new FakeHost();
    const l = await launch({ dispatch: false, env: {}, secrets: store, browser: host, script: [use('t1', 'browser_open', { url: 'http://127.0.0.1:5173/login' }), [{ type: 'text', text: 'ok' }]] });
    expect((await l.call('POST', '/secrets', { name: 'TOK', value: SECRET, grant: 'none' })).status).toBe(201);
    const card = l.engine.kanban.create({ title: 'b', assignee: 'atlas' }, 'user');
    l.engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
    l.engine.runner.wake(card.id);
    await l.engine.runner.settled(card.id);
    const r = lastResult(l.fake.calls[1]!);
    expect(r.is_error).toBeUndefined();
    expect(r.content).toContain('Page: Title of /login\nURL: http://127.0.0.1:5173/login');
    expect(r.content).toContain('- button "Click me" [ref=5]');
    expect(r.content).toContain('- textbox "Name" [ref=7] focused');
    expect(r.content).toContain('[secret TOK]');
    expect(r.content).not.toContain(SECRET);
    // The agent opened it: the agent drives (the host lets a dialog wait for it).
    expect(l.engine.browser.get(card.id)).toMatchObject({ agentUsed: true, url: 'http://127.0.0.1:5173/login' });
    expect(host.driver).toBe('agent');
  });

  it('act: click at the middle of the ref’s box, type, press, select, scroll, back; each returns the new snapshot', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:3000/a' });
    await l.tool('browser_open', { url: 'http://localhost:3000/b' });
    l.host.sent = [];
    const click = await l.tool('browser_act', { action: 'click', ref: 5 });
    expect(click.isError).toBe(false);
    expect(click.output).toContain('URL: http://localhost:3000/b');
    expect(l.host.sent.filter((s) => s.method === 'Input.dispatchMouseEvent').map((s) => s.params)).toEqual([
      { type: 'mouseMoved', x: 60, y: 40 },
      { type: 'mousePressed', x: 60, y: 40, button: 'left', clickCount: 1 },
      { type: 'mouseReleased', x: 60, y: 40, button: 'left', clickCount: 1 },
    ]);
    const typed = await l.tool('browser_act', { action: 'type', ref: 7, text: 'munih' });
    expect(typed.output).toContain('- textbox "Name" [ref=7] value="munih" focused');
    expect(l.host.sent).toContainEqual({ method: 'DOM.focus', params: { backendNodeId: 7 } });

    l.host.sent = [];
    await l.tool('browser_act', { action: 'press', text: 'Enter' });
    expect(l.host.sent.filter((s) => s.method === 'Input.dispatchKeyEvent').map((s) => s.params)).toEqual([
      { type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r' },
      { type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 },
    ]);
    await l.tool('browser_act', { action: 'select', ref: 9, text: 'Large' });
    expect(l.host.sent).toContainEqual(expect.objectContaining({ method: 'Runtime.callFunctionOn', params: expect.objectContaining({ objectId: 'obj-9', arguments: [{ value: 'Large' }] }) }));
    await l.tool('browser_act', { action: 'scroll', text: 'down' });
    expect(l.host.sent).toContainEqual({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 400, y: 300, deltaX: 0, deltaY: 480 } });
    const back = await l.tool('browser_act', { action: 'back' });
    expect(back.output).toContain('URL: http://localhost:3000/a');
    expect((await l.tool('browser_act', { action: 'back' })).output).toBe('No earlier page to go back to.');

    // Mistakes say what to do.
    expect((await l.tool('browser_act', { action: 'click', ref: 404 })).output).toMatch(/^ref 404 is not on the page \(any more\): take a new browser_snapshot/);
    expect((await l.tool('browser_act', { action: 'click' })).output).toBe('click needs a ref from the snapshot');
    expect((await l.tool('browser_act', { action: 'type', text: '' })).output).toBe('type needs text');
    expect((await l.tool('browser_act', { action: 'press', text: 'Hyper+x' })).output).toContain('unknown modifier Hyper');
    expect((await l.tool('browser_open', { url: 'file:///etc/passwd' })).output).toContain('file: addresses never open');
  });

  it('the pane shows each action (#306): a caption naming the element, the pulse at its middle; never the typed text', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:5173/tenders' });
    await l.tool('browser_act', { action: 'click', ref: 5 });
    await l.tool('browser_act', { action: 'type', ref: 7, text: 'hunter2' });
    await l.tool('browser_act', { action: 'press', text: 'Enter' });
    await l.tool('browser_act', { action: 'select', ref: 9, text: 'Large' });
    await l.tool('browser_act', { action: 'scroll', text: 'down' });
    expect(l.host.signals).toEqual([
      { caption: 'atlas opened localhost:5173/tenders', point: null },
      { caption: 'atlas clicked « Click me »', point: { x: 60, y: 40 } },
      { caption: 'atlas typed in « Name »', point: { x: 60, y: 40 } },
      { caption: 'atlas pressed « Enter »', point: null },
      { caption: 'atlas selected « Size »', point: { x: 60, y: 40 } },
      { caption: 'atlas scrolled « down »', point: null },
    ]);
    expect(JSON.stringify(l.host.signals)).not.toContain('hunter2');
    expect(JSON.stringify(l.engine.browser.get(l.chat.id))).not.toContain('hunter2');
    expect(l.engine.browser.get(l.chat.id)!.action).toMatchObject({ verb: 'scrolled' });
  });

  it('#525 Stop mid-action: the call returns at once, the browser is off for the rest of the run; a new run browses again', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:3000/a' }, 'r_1');
    l.live('r_1');
    expect(l.engine.browser.get(l.chat.id)).toMatchObject({ running: true, stopped: false });
    // A call that hangs (the page never answers): Master's Stop ends it at once, with the reason.
    l.host.silent.add('Accessibility.getFullAXTree');
    const p = l.tool('browser_snapshot', {}, 'r_1');
    await until(() => l.host.sent.some((s) => s.method === 'Accessibility.getFullAXTree'), 'the snapshot to be sent');
    expect((await l.call('POST', `/browser/tabs/${l.chat.id}/stop`)).status).toBe(200);
    expect(await p).toEqual({ output: STOPPED_NOW, isError: true });
    expect(STOPPED_NOW).toMatch(/^Master stopped your browser work: .*the browser is off for the rest of this run\. Carry on without it, or ask Master\.$/);
    l.host.silent.clear();
    // Every later call of the run: refused at once, nothing sent to the page.
    l.host.sent = [];
    for (const [name, input] of [
      ['browser_snapshot', {}],
      ['browser_act', { action: 'click', ref: 5 }],
      ['browser_open', { url: 'http://localhost:3000/z' }],
    ] as const)
      expect(await l.tool(name, input, 'r_1')).toEqual({ output: STOPPED, isError: true });
    expect(l.host.sent).toEqual([]);
    expect(l.engine.browser.get(l.chat.id)).toMatchObject({ url: 'http://localhost:3000/a', stopped: true });
    // Nothing else unlocks it while the run lasts: no hand back, no timer.
    expect((await fetch(`${l.api}/browser/tabs/${l.chat.id}/owner`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"owner":"agent"}' })).status).toBe(404);
    expect(await l.tool('browser_snapshot', {}, 'r_1')).toEqual({ output: STOPPED, isError: true });
    // A new run (Master wrote, the task resumed): it browses again.
    l.end('r_1');
    l.live('r_2');
    expect(l.engine.browser.get(l.chat.id)).toMatchObject({ running: true, stopped: false });
    const r = await l.tool('browser_act', { action: 'click', ref: 5 }, 'r_2');
    expect(r.isError).toBe(false);
    expect(l.host.sent.some((s) => s.method === 'Input.dispatchMouseEvent')).toBe(true);
  });

  it('#525 Master’s click or key in the page during a live run counts as Stop; with no live run it just works', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:3000/a' }, 'r_1');
    // No live run: Master's input reaches the page, nothing is stopped, the agent's next run browses.
    l.host.input(l.chat.id);
    expect(l.host.driver).toBe('master');
    expect(l.engine.browser.get(l.chat.id)).toMatchObject({ running: false, stopped: false });
    l.live('r_2');
    expect((await l.tool('browser_snapshot', {}, 'r_2')).isError).toBe(false);
    expect(l.host.driver).toBe('agent');
    // During the run, mid-action: Master's click cancels the call and stops the run's browser.
    l.host.silent.add('Input.dispatchMouseEvent');
    const p = l.tool('browser_act', { action: 'click', ref: 5 }, 'r_2');
    await until(() => l.host.sent.some((s) => s.method === 'Input.dispatchMouseEvent'), 'the click to be sent');
    l.host.input(l.chat.id);
    expect(await p).toEqual({ output: STOPPED_NOW, isError: true });
    expect(l.engine.browser.get(l.chat.id)).toMatchObject({ running: true, stopped: true, action: null });
    expect(await l.tool('browser_snapshot', {}, 'r_2')).toEqual({ output: STOPPED, isError: true });
  });

  it('#525 in a run: Stop during a call (a hung scroll), the run goes on to its next turn, every later browser call refused', async () => {
    const host = new FakeHost();
    const l = await launch({
      dispatch: false,
      env: {},
      browser: host,
      script: [
        use('t1', 'browser_open', { url: 'http://localhost:5173/' }),
        use('t2', 'browser_act', { action: 'scroll', text: 'down' }),
        use('t3', 'browser_open', { url: 'http://localhost:5173/other' }),
        [{ type: 'text', text: 'carried on without it' }],
      ],
    });
    const card = l.engine.kanban.create({ title: 'b', assignee: 'atlas' }, 'user');
    l.engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
    // browser_open's page answers; the scroll hangs (the page never answers) until Master stops it.
    host.silent.add('Input.dispatchMouseEvent');
    l.engine.runner.wake(card.id);
    await until(() => host.sent.some((x) => x.method === 'Input.dispatchMouseEvent'), 'the scroll to hang');
    expect((await l.call<{ running: boolean }>('POST', `/browser/tabs/${card.id}/stop`)).body).toMatchObject({ running: true, stopped: true });
    await l.engine.runner.settled(card.id);
    expect(l.fake.calls).toHaveLength(4);
    expect(lastResult(l.fake.calls[2]!)).toMatchObject({ content: STOPPED_NOW, is_error: true });
    expect(lastResult(l.fake.calls[3]!)).toMatchObject({ content: STOPPED, is_error: true });
    expect(host.url).toBe('http://localhost:5173/'); // the refused open did nothing
    expect(l.engine.browser.get(card.id)).toMatchObject({ running: false, stopped: false });
  });

  it('snapshot with image: a screenshot saved in the workspace and returned as a picture', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:3000/' });
    const r = await l.tool('browser_snapshot', { image: true });
    expect(r.isError).toBe(false);
    expect(r.output).toMatch(/Screenshot saved: screenshots\/browser-.*\.png/);
    expect(r.images).toHaveLength(1);
    // Taken by the host (capturePage draws a hidden view), never CDP's Page.captureScreenshot (#519).
    expect(l.host.captured).toBe(1);
    expect(l.host.sent.map((s) => s.method)).not.toContain('Page.captureScreenshot');
  });

  it('#539: an empty picture fails loudly, and no 0-byte file is saved', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:3000/' });
    l.host.emptyPicture = true;
    const r = await l.tool('browser_snapshot', { image: true });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/^The browser gave an empty picture of the page/);
    expect(existsSync(join(l.workdir, 'screenshots')) ? readdirSync(join(l.workdir, 'screenshots')) : []).toEqual([]);
  });
});

describe('upload a workspace file to a file input (#511)', () => {
  it('sets the file over CDP on the input the button sits next to; the pane names the file', async () => {
    const l = await setup();
    mkdirSync(join(l.workdir, 'media'), { recursive: true });
    writeFileSync(join(l.workdir, 'media', 'clip.mp4'), 'fake video bytes');
    await l.tool('browser_open', { url: 'http://localhost:3000/compose' });
    l.host.signals = [];
    const r = await l.tool('browser_act', { action: 'upload', ref: 11, path: 'media/clip.mp4' });
    expect(r.isError).toBe(false);
    expect(r.output.startsWith('Attached media/clip.mp4 (16 bytes) to the file input.')).toBe(true);
    expect(r.output).toContain('URL: http://localhost:3000/compose');
    expect(l.host.files).toEqual([{ files: [realpathSync(join(l.workdir, 'media', 'clip.mp4'))], objectId: 'file-input' }]);
    expect(l.host.signals).toEqual([{ caption: 'atlas attached « clip.mp4 »', point: { x: 60, y: 40 } }]);
    // An absolute path inside the workspace is fine too.
    expect((await l.tool('browser_act', { action: 'upload', ref: 11, path: join(l.workdir, 'media', 'clip.mp4') })).isError).toBe(false);
  });

  it('refuses a path outside the workspace, a symlink out, a dotfile, a folder, no file; nothing reaches the page', async () => {
    const l = await setup();
    const out = join(tmpdir(), `atlas-511-${Date.now()}.png`);
    writeFileSync(out, 'outside');
    symlinkSync(out, join(l.workdir, 'link.png'));
    writeFileSync(join(l.workdir, '.env'), 'X=1');
    mkdirSync(join(l.workdir, '.git'), { recursive: true });
    writeFileSync(join(l.workdir, '.git', 'a.png'), 'x');
    symlinkSync(join(l.workdir, '.env'), join(l.workdir, 'env.png'));
    mkdirSync(join(l.workdir, 'dir'), { recursive: true });
    await l.tool('browser_open', { url: 'http://localhost:3000/compose' });
    l.host.sent = [];
    const up = (path?: string) => l.tool('browser_act', { action: 'upload', ref: 11, ...(path === undefined ? {} : { path }) });
    expect((await up(out)).output).toMatch(/^upload refused: .* is outside your workspace .*Copy the file into your workspace first\.$/);
    expect((await up('../other/x.png')).output).toMatch(/^upload refused: \.\.\/other\/x\.png is outside your workspace/);
    expect((await up('link.png')).output).toMatch(/^upload refused: link\.png links to .*, outside your workspace/);
    expect((await up('.env')).output).toBe('upload refused: .env is a hidden file (a dotfile or in a dot folder): never uploaded.');
    expect((await up('.git/a.png')).output).toContain('is a hidden file');
    expect((await up('env.png')).output).toBe('upload refused: env.png links to a hidden file (a dotfile or in a dot folder): never uploaded.');
    expect((await up('dir')).output).toBe('upload: dir is not a file');
    expect((await up('nope.png')).output).toBe('upload: no such file nope.png in your workspace');
    expect((await up()).output).toBe('upload needs a path: a file in your workspace');
    expect(l.host.sent).toEqual([]);
    expect(l.host.files).toEqual([]);
    rmSync(out);
  });

  it('an element that is not a file input, or no ref: a clear error, no file set', async () => {
    const l = await setup();
    writeFileSync(join(l.workdir, 'a.png'), 'png');
    await l.tool('browser_open', { url: 'http://localhost:3000/compose' });
    const r = await l.tool('browser_act', { action: 'upload', ref: 5, path: 'a.png' });
    expect(r).toEqual({ output: 'this element is not a file input, and no file input is near it', isError: true });
    expect((await l.tool('browser_act', { action: 'upload', path: 'a.png' })).output).toBe('upload needs a ref from the snapshot');
    expect(l.host.files).toEqual([]);
  });
});

describe('a page that never answers (#452)', () => {
  it('the call fails within the bound, naming what it waited for; the next call works once the page answers', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:5173/settings' });
    l.engine.browser.callMs = 1_000;
    l.host.silent.add('Input.dispatchMouseEvent');
    const t0 = Date.now();
    const r = await l.tool('browser_act', { action: 'scroll', text: 'down' });
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(r.isError).toBe(true);
    expect(r.output).toBe(timedOut(1_000, 'Input.dispatchMouseEvent'));
    expect(r.output).toContain('within 1 s');
    l.host.silent.clear();
    expect((await l.tool('browser_act', { action: 'scroll', text: 'down' })).isError).toBe(false);
    // A snapshot that hangs too: the same bound.
    l.host.silent.add('Accessibility.getFullAXTree');
    expect((await l.tool('browser_snapshot', {})).output).toContain('waiting for Accessibility.getFullAXTree');
  });

  it('a run: the hung browser_act comes back as an error result and the run goes on to the next turn', async () => {
    const host = new FakeHost();
    const l = await launch({
      dispatch: false,
      env: {},
      browser: host,
      script: [use('t1', 'browser_open', { url: 'http://localhost:5173/' }), use('t2', 'browser_act', { action: 'scroll', text: 'down' }), [{ type: 'text', text: 'carried on' }]],
    });
    l.engine.browser.callMs = 1_000;
    host.silent.add('Input.dispatchMouseEvent');
    const card = l.engine.kanban.create({ title: 'b', assignee: 'atlas' }, 'user');
    l.engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
    l.engine.runner.wake(card.id);
    await l.engine.runner.settled(card.id);
    expect(l.fake.calls).toHaveLength(3);
    const r = lastResult(l.fake.calls[2]!);
    expect(r.is_error).toBe(true);
    expect(r.content).toContain('The browser did not answer within');
    expect(r.content).toContain('waiting for Input.dispatchMouseEvent');
  });

  it('a stop still ends the wait at once, as a stop (not a tool error)', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:5173/' });
    l.host.silent.add('Input.dispatchMouseEvent');
    const stop = new AbortController();
    const p = runBrowserTool('browser_act', { action: 'scroll', text: 'down' }, { browser: l.engine.browser, chatId: l.chat.id, runId: 'r_test', workdir: l.workdir, signal: stop.signal });
    setTimeout(() => stop.abort(new Error('stopped')), 20);
    await expect(p).rejects.toThrow('stopped');
  });
});

describe('dialogs, beforeunload and stuck pages (#520)', () => {
  const ALERT: BrowserDialog = { type: 'alert', message: 'Saved!', defaultText: '' };
  const CONFIRM: BrowserDialog = { type: 'confirm', message: 'Delete this post?', defaultText: '' };
  const PROMPT: BrowserDialog = { type: 'prompt', message: 'Your name?', defaultText: 'anon' };

  it('alert, confirm, prompt: the snapshot shows it at once (no hang), browser_act dialog answers it, the page answers again', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:5173/d' });
    l.engine.browser.callMs = 2_000;
    for (const [d, answer, text, want] of [
      [ALERT, 'accept', undefined, { accept: true }],
      [CONFIRM, 'dismiss', undefined, { accept: false }],
      [PROMPT, 'accept', 'munih', { accept: true, text: 'munih' }],
    ] as const) {
      l.host.openDialog(l.chat.id, d);
      const t0 = Date.now();
      const snap = await l.tool('browser_snapshot', {});
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(snap.isError).toBe(false);
      expect(snap.output).toContain(`Dialog (${d.type}: « ${d.message} »)`);
      expect(snap.output).toContain('browser_act dialog');
      if (d.type === 'prompt') expect(snap.output).toContain('Its default answer: "anon"');
      // Anything else waits for the answer: refused at once, naming the dialog.
      const click = await l.tool('browser_act', { action: 'click', ref: 5 });
      expect(click).toEqual({ output: expect.stringContaining(`A dialog is open on the page (${d.type}: « ${d.message} »)`), isError: true });
      expect((await l.tool('browser_act', { action: 'dialog' })).output).toContain('dialog needs answer: accept or dismiss');
      const r = await l.tool('browser_act', { action: 'dialog', answer, ...(text ? { text } : {}) });
      expect(r.isError).toBe(false);
      expect(r.output).toMatch(new RegExp(`^${answer === 'accept' ? 'Accepted' : 'Dismissed'} the ${d.type}\\.\nPage: `));
      expect(r.output).toContain('- button "Click me" [ref=5]');
      expect(l.host.answers.at(-1)).toEqual(want);
      expect(actionCaption('atlas', l.engine.browser.get(l.chat.id)!.action!)).toBe(`atlas ${answer === 'accept' ? 'accepted' : 'dismissed'} « ${d.message} »`);
    }
    // A prompt accepted with no text: its default answer.
    l.host.openDialog(l.chat.id, PROMPT);
    await l.tool('browser_act', { action: 'dialog', answer: 'accept' });
    expect(l.host.answers.at(-1)).toEqual({ accept: true, text: 'anon' });
    expect((await l.tool('browser_act', { action: 'dialog', answer: 'accept' })).output).toMatch(/^No dialog is open on the page/);
  });

  it('a click that opens a confirm comes back at once with the dialog, not after the timeout; the answer lets the page go on', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:5173/posts' });
    l.engine.browser.callMs = 5_000;
    l.host.clickOpens = CONFIRM;
    const t0 = Date.now();
    const r = await l.tool('browser_act', { action: 'click', ref: 5 });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.isError).toBe(false);
    expect(r.output).toMatch(/^Your action led the page to open a dialog; the action waits on it\.\nPage: .*\nURL: http:\/\/localhost:5173\/posts\n/);
    expect(r.output).toContain('Dialog (confirm: « Delete this post? »)');
    // A dialog left open does not freeze the next call.
    const t1 = Date.now();
    expect((await l.tool('browser_snapshot', {})).output).toContain('Dialog (confirm');
    expect(Date.now() - t1).toBeLessThan(1_000);
    const ok = await l.tool('browser_act', { action: 'dialog', answer: 'accept' });
    expect(ok.output).toMatch(/^Accepted the confirm\./);
    expect(ok.output).toContain('- button "Click me" [ref=5]');
  });

  it('browser_open leaves a page with a dialog open (dismissed) and a page that asks to stay (left, said once)', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:5173/compose' });
    l.host.openDialog(l.chat.id, ALERT);
    const r = await l.tool('browser_open', { url: 'http://localhost:5173/home' });
    expect(r.output).toMatch(/^The page had a dialog open \(alert: « Saved! »\): dismissed to leave it\.\nPage: Title of \/home/);
    expect(l.host.answers).toEqual([{ accept: false }]);
    // beforeunload: X's composer with a draft.
    l.host.guard = true;
    const left = await l.tool('browser_open', { url: 'http://localhost:5173/next' });
    expect(left.isError).toBe(false);
    expect(left.output).toMatch(/^The page asked to stay \(beforeunload\): left anyway, its unsaved input discarded\.\nPage: Title of \/next/);
    expect((await l.tool('browser_snapshot', {})).output.startsWith('Page: ')).toBe(true);
  });

  it('the timeout path names an open dialog and tells the agent to recover before asking Master', async () => {
    const msg = timedOut(60_000, 'Page.captureScreenshot', CONFIRM);
    expect(msg).toContain('within 60 s (waiting for Page.captureScreenshot)');
    expect(msg).toContain('A dialog is open on the page (confirm: « Delete this post? »)');
    expect(msg).toContain('browser_act dialog');
    expect(timedOut(1_000, null)).toMatch(/browser_act press Escape .*browser_act reload .*Ask Master \(a question, or task_block in a task\) only for what needs them: a sign-in, a captcha, a payment/);
    expect(timedOut(1_000, null)).not.toContain('browser_ask');
    // In a call: a dialog the host reported while no page call was waiting (the race the abort cannot see).
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:5173/x' });
    l.engine.browser.callMs = 1_000;
    l.host.silent.add('Input.dispatchMouseEvent');
    const p = l.tool('browser_act', { action: 'scroll', text: 'down' });
    await new Promise((ok) => setTimeout(ok, 50));
    // The host reports the dialog with the page call already waiting: the call stops at once and shows it.
    l.host.openDialog(l.chat.id, CONFIRM);
    const r = await p;
    expect(r.output).toContain('Dialog (confirm: « Delete this post? »)');
  });

  it('reload: a page that answers is reloaded; one that does not is made again at the same address and profile', async () => {
    const l = await setup();
    await l.tool('browser_open', { url: 'http://localhost:5173/app' });
    l.engine.browser.callMs = 8_000; // the probe after a reload: 2 s
    const r = await l.tool('browser_act', { action: 'reload' });
    expect(r.output).toMatch(/^Reloaded\.\nPage: Title of \/app/);
    expect(l.host.reloads).toBe(1);
    expect(l.host.closed).toBe(0);
    // A frozen renderer: the reload does not help, the view is made again (the fake's new view answers).
    l.host.silent.add('Runtime.evaluate');
    const t0 = Date.now();
    const again = await l.tool('browser_act', { action: 'reload' });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(again.isError).toBe(false);
    expect(again.output).toContain('its view was made again at the same address, with the same profile');
    expect(again.output).toContain('URL: http://localhost:5173/app');
    expect(l.host.closed).toBe(1);
    expect(l.engine.browser.get(l.chat.id)).toMatchObject({ url: 'http://localhost:5173/app' });
    // With a dialog open: dismissed first.
    l.host.openDialog(l.chat.id, ALERT);
    expect((await l.tool('browser_act', { action: 'reload' })).output).toMatch(/^Dismissed the page's dialog \(alert: « Saved! »\) to reload\.\nReloaded\./);
  });
});

describe('snapshot text and keys', () => {
  it('renders roles, names, refs, values and states; plain containers flattened, repeated text dropped', () => {
    const tree = renderAxTree([
      { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '5'] },
      { nodeId: '2', parentId: '1', role: { value: 'generic' }, childIds: ['3'] },
      { nodeId: '3', parentId: '2', role: { value: 'link' }, name: { value: 'Docs' }, backendDOMNodeId: 12, childIds: ['4'] },
      { nodeId: '4', parentId: '3', role: { value: 'StaticText' }, name: { value: 'Docs' } },
      { nodeId: '5', parentId: '1', role: { value: 'checkbox' }, name: { value: 'Remember' }, backendDOMNodeId: 13, properties: [{ name: 'checked', value: { value: 'true' } }, { name: 'disabled', value: { value: false } }] },
    ]);
    expect(tree).toBe('- link "Docs" [ref=12]\n- checkbox "Remember" [ref=13] checked');
  });

  it('keys: named, single characters, shortcuts', () => {
    expect(keyEvents('a')[0]).toEqual({ type: 'keyDown', key: 'a', windowsVirtualKeyCode: 65, modifiers: 0, text: 'a' });
    expect(keyEvents('Meta+a')[0]).toEqual({ type: 'rawKeyDown', key: 'a', windowsVirtualKeyCode: 65, modifiers: 4 });
    expect(keyEvents('Tab')[0]).toEqual({ type: 'rawKeyDown', key: 'Tab', windowsVirtualKeyCode: 9, modifiers: 0 });
    expect(() => keyEvents('Banana')).toThrow('unknown key Banana');
  });
});
