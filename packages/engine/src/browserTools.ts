import { realpathSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ImageBlock } from '@atlas/shared';
import type { ToolSpec } from './providers/types.ts';
import type { BrowserAction } from '@atlas/shared';
import type { Browser, BrowserDialog } from './browser.ts';
import { describeImage, imageLine } from './images.ts';
import { specsOf } from './toolSpec.ts';
import { headTail } from './web.ts';

/**
 * The agent's browser tools (#298 §3.3, S7): the chat's own tab in the shared browser (browser.ts), driven over CDP
 * through the same path as Master's input. Each call returns the page as a snapshot: the accessibility tree, one
 * `[ref=N]` per element (N = the element's backend DOM node id, stable while the page lives). Offered only where the
 * engine has a BrowserHost (the desktop app); elsewhere the tools are not in the list.
 *
 * Master's Stop (#525): Master's Stop button, or Master's own input in the tab while the run is live, cancels the call
 * in progress (it returns at once, saying so) and every later browser call of the same run is refused, nothing done.
 * The run goes on; only its next run (Master writes, or a result wakes the chat) can browse. There is no hand-over: an
 * agent that needs Master on a page (a sign-in, a captcha) asks with a normal question or ask_user.
 *
 * Dialogs (#520): a page's alert, confirm or prompt is never drawn on an agent's tab; it waits for the agent. A
 * snapshot shows it (« Dialog (confirm): … »), `browser_act dialog` answers it, and a call waiting on the page when one
 * opens stops at once and says so (a blocked page answers no CDP command). A page that asks to stay (beforeunload) is
 * left anyway when the agent navigates, and the result says so. A stuck page: `browser_act reload`, then the view is
 * made again.
 */

export interface BrowserToolContext {
  browser: Browser;
  /** The chat or task whose tab this is. */
  chatId: string;
  /** The run calling (#525: Master's Stop is per run). */
  runId: string;
  workdir: string;
  signal: AbortSignal;
  /** Hides secret values before the snapshot is cut (#227); the runner redacts the whole output again. */
  redact?: (text: string) => string;
}

/** « confirm: « Leave this page? » », a dialog as results name it. */
const dialogText = (d: BrowserDialog, hide: (t: string) => string = (t) => t) => {
  const m = hide(d.message.replace(/\s+/g, ' ').trim());
  return `${d.type}: « ${m.length > 300 ? m.slice(0, 299) + '…' : m} »`;
};
const ANSWER_IT = 'Answer it with browser_act dialog (answer: accept or dismiss; a prompt: text is the answer).';

/** What the agent reads when a call hit the bound: what it waited for, an open dialog, and how to recover itself. */
export const timedOut = (ms: number, waiting: string | null, dialog: BrowserDialog | null = null) =>
  `The browser did not answer within ${ms / 1000} s${waiting ? ` (waiting for ${waiting})` : ''}. ` +
  (dialog ? `A dialog is open on the page (${dialogText(dialog)}): the page takes nothing until it is answered. ${ANSWER_IT} ` : 'The page may be frozen or not drawing. ') +
  'The action may or may not have happened. Recover first: browser_snapshot (it shows an open dialog), browser_act press Escape (a popup of the page itself), browser_act reload (a stuck page; its view is made again if it still does not answer). Ask Master (a question, or ask_user in a sub-agent chat) only for what needs them: a sign-in, a captcha, a payment.';

/** A page call stopped because a dialog opened on the page (#520). */
class DialogOpened extends Error {
  constructor() {
    super('a dialog opened on the page');
  }
}

/** Master stopped the browser for this run (#525): the call in progress, or any later one. */
class BrowserStopped extends Error {
  constructor() {
    super('Master stopped the browser');
  }
}

/** A snapshot longer than this is cut in the middle. */
export const SNAPSHOT_CHARS = 20_000;
/** A click's navigation starts a moment after the click: the snapshot waits this long before reading the page. */
const ACT_GRACE_MS = 300;
/** Every browser call of a run Master stopped (#525): refused at once, nothing done. */
export const STOPPED = 'Master stopped your browser work: the browser is off for the rest of this run, nothing was done. Carry on without it, or ask Master.';
/** The call in progress when Master stopped it. */
export const STOPPED_NOW =
  'Master stopped your browser work: this call was cancelled (it may or may not have happened) and the browser is off for the rest of this run. Carry on without it, or ask Master.';

const SPECS = {
  browser_open: {
    description: "Open a URL in this chat's browser tab; returns the page snapshot.",
    input: z.object({ url: z.string().min(1).max(4000) }),
  },
  browser_snapshot: {
    description: "This chat's browser page: title, URL, accessibility tree with [ref=N].",
    input: z.object({ image: z.boolean().default(false).describe('add a screenshot') }),
  },
  browser_act: {
    description:
      'Act on the page like a user, then return the new snapshot. upload: puts a file of your workspace in a file input (ref: the input, its label, or the button next to it, e.g. « Add photos »), instead of the file dialog no agent can drive. dialog: answers the alert, confirm or prompt the snapshot shows. reload: a stuck page (made again if it still does not answer).',
    input: z.object({
      action: z.enum(['click', 'type', 'press', 'select', 'scroll', 'back', 'upload', 'dialog', 'reload']),
      ref: z.number().int().positive().optional().describe('element from the snapshot (click, select, upload; type: focus it first)'),
      text: z.string().max(10_000).optional().describe('type: the text; press: a key (Enter, Tab, Meta+a); select: option label or value; scroll: up or down; dialog: a prompt\'s answer'),
      answer: z.enum(['accept', 'dismiss']).optional().describe('dialog: accept (OK) or dismiss (Cancel)'),
      path: z.string().max(4000).optional().describe('upload: the file, in your workspace (no dotfiles; copy another agent\'s file into yours first)'),
    }),
  },
} as const;

export const isBrowserTool = (name: string): boolean => name in SPECS;
export const browserToolSpecs = (): ToolSpec[] => specsOf(SPECS);

type Input<N extends keyof typeof SPECS> = z.infer<(typeof SPECS)[N]['input']>;

/** One browser tool call. Errors come back as is_error results; a stopped browser too. */
export async function runBrowserTool(name: string, raw: unknown, ctx: BrowserToolContext): Promise<{ output: string; isError: boolean; images?: ImageBlock[] }> {
  const spec = (SPECS as Record<string, { input: z.ZodType }>)[name];
  if (!spec) return { output: `unknown tool ${name}`, isError: true };
  const parsed = spec.input.safeParse(raw);
  if (!parsed.success) return { output: `invalid input for ${name}: ${parsed.error.message}`, isError: true };
  // Master stopped this run's browser (#525): refused at once, nothing done.
  if (ctx.browser.stoppedFor(ctx.chatId, ctx.runId)) return { output: STOPPED, isError: true };
  // Every call is bounded (#452): the deadline aborts the call's own signal, which every wait below listens to.
  const ms = ctx.browser.callMs;
  const bound = new AbortController();
  const inner: BrowserToolContext & { waiting?: string | null } = { ...ctx, signal: bound.signal, waiting: null };
  const onStop = () => bound.abort(ctx.signal.reason);
  ctx.signal.addEventListener('abort', onStop, { once: true });
  if (ctx.signal.aborted) onStop();
  const timer = setTimeout(() => bound.abort(new Error(timedOut(ms, inner.waiting ?? null, ctx.browser.dialogOf(ctx.chatId)))), ms);
  // A dialog that opens while the call waits on the page (#520: a click that leads to a confirm): the page answers
  // nothing until it is answered, so the call stops at once and says so.
  const offDialog = ctx.browser.whenDialog(ctx.chatId, () => {
    if (inner.waiting && !bound.signal.aborted) bound.abort(new DialogOpened());
  });
  // Master's Stop while the call runs (#525): it returns at once.
  const offStop = ctx.browser.whenStopped(ctx.chatId, ctx.runId, () => {
    if (!bound.signal.aborted) bound.abort(new BrowserStopped());
  });
  try {
    return { ...(await call(name as keyof typeof SPECS, parsed.data, inner)), isError: false };
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    if (e instanceof BrowserStopped || ctx.browser.stoppedFor(ctx.chatId, ctx.runId)) return { output: STOPPED_NOW, isError: true };
    if (e instanceof DialogOpened) {
      const d = ctx.browser.dialogOf(ctx.chatId);
      if (d) return { output: dialogView(ctx, d, name === 'browser_act' ? 'Your action led the page to open a dialog; the action waits on it.\n' : 'The page opened a dialog.\n'), isError: false };
    }
    return { output: e instanceof Error ? e.message : String(e), isError: true };
  } finally {
    clearTimeout(timer);
    offDialog();
    offStop();
    ctx.signal.removeEventListener('abort', onStop);
  }
}

async function call(name: keyof typeof SPECS, input: unknown, ctx: BrowserToolContext): Promise<{ output: string; images?: ImageBlock[] }> {
  const { browser, chatId } = ctx;
  const tab = browser.get(chatId);
  const open = tab ? browser.dialogOf(chatId) : null;
  if (name === 'browser_open') {
    const { url } = input as Input<'browser_open'>;
    let left = '';
    if (open) {
      browser.answer(chatId, false);
      left += `The page had a dialog open (${dialogText(open, ctx.redact)}): dismissed to leave it.\n`;
    }
    const opened = browser.open(chatId, url, 'agent');
    browser.acted(chatId, { verb: 'opened', target: shortUrl(opened.url ?? url), point: null });
    return snapshot(ctx, false, left);
  }
  if (!tab?.url) throw new Error("No page is open in this chat's browser: browser_open a URL first.");
  if (name === 'browser_snapshot') return snapshot(ctx, (input as Input<'browser_snapshot'>).image, '');
  const o = input as Input<'browser_act'>;
  if (o.action === 'dialog') {
    if (!open) throw new Error('No dialog is open on the page: nothing to answer. Take a browser_snapshot to see the page.');
    if (!o.answer) throw new Error(`dialog needs answer: accept or dismiss (the page shows ${dialogText(open, ctx.redact)})`);
    const accept = o.answer === 'accept';
    browser.answer(chatId, accept, accept && open.type === 'prompt' ? (o.text ?? open.defaultText) : undefined);
    browser.acted(chatId, { verb: accept ? 'accepted' : 'dismissed', target: hide(ctx)(open.message), point: null });
    return snapshot(ctx, false, `${accept ? 'Accepted' : 'Dismissed'} the ${open.type}.\n`, ACT_GRACE_MS);
  }
  if (o.action === 'reload') {
    const done = await reload(ctx, open);
    browser.acted(chatId, { verb: 'reloaded', target: '', point: null });
    return snapshot(ctx, false, done + '\n');
  }
  if (open) throw new Error(`A dialog is open on the page (${dialogText(open, ctx.redact)}): the page takes nothing else until it is answered. ${ANSWER_IT}`);
  // A file is checked before the page is touched: a refused path does nothing.
  const file = o.action === 'upload' ? uploadable(ctx.workdir, o.path) : null;
  // What the pane shows is read first: after a click the element may be gone (a new page).
  const seen = await shown(ctx, o);
  const done = await act(ctx, o, file);
  browser.acted(chatId, seen);
  return snapshot(ctx, false, done ? done + '\n' : '', ACT_GRACE_MS);
}

/** « localhost:5173/tenders », for the caption. */
const shortUrl = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

const VERB = { click: 'clicked', type: 'typed in', press: 'pressed', select: 'selected', scroll: 'scrolled', back: 'went back', upload: 'attached', dialog: 'accepted', reload: 'reloaded' } as const;

const hide = (ctx: BrowserToolContext) => ctx.redact ?? ((t: string) => t);

/** The page while a dialog waits (#520): its address and the dialog, no tree (a blocked page cannot give one). */
function dialogView(ctx: BrowserToolContext, d: BrowserDialog, head: string): string {
  const tab = ctx.browser.get(ctx.chatId);
  return [
    head + `Page: ${tab?.title || '(no title)'}`,
    `URL: ${tab?.url ?? ''}`,
    '',
    `Dialog (${dialogText(d, ctx.redact)})`,
    ...(d.type === 'prompt' && d.defaultText ? [`Its default answer: ${JSON.stringify(hide(ctx)(d.defaultText))}`] : []),
    `The page is blocked until it is answered. ${ANSWER_IT}`,
  ].join('\n');
}

/** How long a page has to answer after a reload before its view is made again (#520): 5 s, less under a short bound. */
const probeMs = (callMs: number) => Math.min(5_000, callMs / 4);

/**
 * Reload a stuck page (#520): an open dialog dismissed, a reload, and if the page still does not answer a trivial
 * command, its view made again at the same address with the same profile. Returns what was done.
 */
async function reload(ctx: BrowserToolContext & { waiting?: string | null }, open: BrowserDialog | null): Promise<string> {
  const { browser, chatId } = ctx;
  const said: string[] = [];
  if (open) {
    browser.answer(chatId, false);
    said.push(`Dismissed the page's dialog (${dialogText(open, ctx.redact)}) to reload.`);
  }
  browser.nav(chatId, 'reload', 'agent');
  await browser.settle(chatId, { graceMs: ACT_GRACE_MS, timeoutMs: 10_000, signal: ctx.signal });
  const probe = new AbortController();
  const onStop = () => probe.abort(ctx.signal.reason);
  ctx.signal.addEventListener('abort', onStop, { once: true });
  const t = setTimeout(() => probe.abort(new Error('no answer')), probeMs(browser.callMs));
  try {
    await untilAborted(browser.cdp(chatId, 'Runtime.evaluate', { expression: '1', returnByValue: true }, 'agent'), probe.signal);
    said.push('Reloaded.');
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    browser.remake(chatId);
    said.push(`The page did not answer after the reload (${e instanceof Error ? e.message : String(e)}): its view was made again at the same address, with the same profile (cookies and sign-ins kept, unsaved input lost).`);
  } finally {
    clearTimeout(t);
    ctx.signal.removeEventListener('abort', onStop);
  }
  return said.join('\n');
}

/**
 * The file an upload may attach (#511): inside the agent's workspace, links resolved (a symlink out is refused), no
 * dotfile or dot folder on the way (.env, .git/…, as /api/files), a regular file. Returns its real absolute path.
 */
export function uploadable(workdir: string, p: string | undefined): string {
  if (!p) throw new Error('upload needs a path: a file in your workspace');
  const outside = (root: string, full: string) => {
    const rel = relative(root, full);
    return rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  };
  const hidden = (rel: string) => rel.split(/[\\/]/).some((s) => s.startsWith('.'));
  const full = resolve(workdir, p);
  if (outside(workdir, full)) throw new Error(`upload refused: ${p} is outside your workspace ${workdir}. Copy the file into your workspace first.`);
  if (hidden(relative(workdir, full))) throw new Error(`upload refused: ${p} is a hidden file (a dotfile or in a dot folder): never uploaded.`);
  let real: string;
  try {
    real = realpathSync(full);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`upload: no such file ${p} in your workspace`);
    throw e;
  }
  const root = realpathSync(workdir);
  if (outside(root, real)) throw new Error(`upload refused: ${p} links to ${real}, outside your workspace. Copy the file into your workspace first.`);
  if (hidden(relative(root, real))) throw new Error(`upload refused: ${p} links to a hidden file (a dotfile or in a dot folder): never uploaded.`);
  if (!statSync(real).isFile()) throw new Error(`upload: ${p} is not a file`);
  return real;
}

/**
 * The pane shows the action (#306): a pulse on the element, a caption naming it (its accessible name; for a key, the
 * key). Never the typed text or the chosen value: « paris typed in « Password » ».
 */
async function shown(ctx: BrowserToolContext, o: Input<'browser_act'>): Promise<Omit<BrowserAction, 'at'>> {
  let target = o.action === 'press' ? (o.text ?? '') : '';
  let point: { x: number; y: number } | null = null;
  if (o.action === 'upload') {
    // The file's name, and the pulse on the element when it has a box (a file input is often hidden).
    if (o.ref !== undefined) point = await center(ctx, o.ref).catch((e: unknown) => {
      if (ctx.signal.aborted) throw e;
      return null;
    });
    return { verb: VERB.upload, target: basename(o.path ?? ''), point };
  }
  if (o.ref !== undefined && o.action !== 'back') {
    const ref = o.ref;
    await ctx.browser.settle(ctx.chatId, { signal: ctx.signal }); // the debugger attaches only after the first load
    const { nodes } = await onNode(ctx, ref, () => cdp<{ nodes: AxNode[] }>(ctx, 'Accessibility.getPartialAXTree', { backendNodeId: ref, fetchRelatives: false }));
    const n = nodes.find((x) => x.backendDOMNodeId === o.ref) ?? nodes[0];
    const name = String(n?.name?.value ?? '').trim();
    if (o.action !== 'press') target = name || String(n?.role?.value ?? '');
    if (o.action !== 'scroll') point = await center(ctx, ref);
  }
  return { verb: VERB[o.action], target: o.action === 'scroll' ? (o.text ?? 'down').trim() : target, point };
}

/**
 * CDP on the chat's tab, as the agent. A page that never answers (a dialog, a frozen
 * renderer) no longer holds the run: a stop or the engine's shutdown ends the wait (#375).
 */
async function cdp<T = Record<string, unknown>>(ctx: BrowserToolContext & { waiting?: string | null }, method: string, params?: Record<string, unknown>): Promise<T> {
  ctx.waiting = method; // named by the timeout's message (#452)
  const r = await untilAborted(ctx.browser.cdp(ctx.chatId, method, params, 'agent') as Promise<T>, ctx.signal);
  ctx.waiting = null;
  return r;
}

/** `p`, or the signal's reason as soon as it aborts (the CDP call itself has no signal). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
  return new Promise<T>((ok, fail) => {
    const onAbort = () => fail(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(ok, fail).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Does the action; returns a line to put above the snapshot, or ''. */
async function act(ctx: BrowserToolContext, o: Input<'browser_act'>, file: string | null): Promise<string> {
  await ctx.browser.settle(ctx.chatId, { signal: ctx.signal }); // the debugger attaches only after the first load
  const needRef = () => {
    if (o.ref === undefined) throw new Error(`${o.action} needs a ref from the snapshot`);
    return o.ref;
  };
  const needText = () => {
    if (!o.text) throw new Error(`${o.action} needs text`);
    return o.text;
  };
  switch (o.action) {
    case 'click': {
      const { x, y } = await center(ctx, needRef());
      await cdp(ctx, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      for (const type of ['mousePressed', 'mouseReleased']) await cdp(ctx, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      return '';
    }
    case 'type': {
      const text = needText();
      if (o.ref !== undefined) await onNode(ctx, o.ref, () => cdp(ctx, 'DOM.focus', { backendNodeId: o.ref }));
      await cdp(ctx, 'Input.insertText', { text });
      return '';
    }
    case 'press': {
      if (o.ref !== undefined) await onNode(ctx, o.ref, () => cdp(ctx, 'DOM.focus', { backendNodeId: o.ref }));
      for (const e of keyEvents(needText())) await cdp(ctx, 'Input.dispatchKeyEvent', e);
      return '';
    }
    case 'select': {
      const ref = needRef();
      const want = needText();
      const { object } = await onNode(ctx, ref, () => cdp<{ object: { objectId: string } }>(ctx, 'DOM.resolveNode', { backendNodeId: ref }));
      const r = await cdp<{ result: { value?: string | null } }>(ctx, 'Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: SELECT,
        arguments: [{ value: want }],
        returnByValue: true,
      });
      if (r.result.value) throw new Error(r.result.value);
      return '';
    }
    case 'scroll': {
      const dir = (o.text ?? 'down').trim().toLowerCase();
      if (dir !== 'down' && dir !== 'up') throw new Error('scroll text is up or down');
      const m = await cdp<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(ctx, 'Page.getLayoutMetrics');
      const vp = m.cssLayoutViewport;
      const at = o.ref !== undefined ? await center(ctx, o.ref) : { x: vp.clientWidth / 2, y: vp.clientHeight / 2 };
      const dy = Math.round(vp.clientHeight * 0.8) * (dir === 'down' ? 1 : -1);
      await cdp(ctx, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: dy });
      return '';
    }
    case 'back': {
      const h = await cdp<{ currentIndex: number; entries: { id: number }[] }>(ctx, 'Page.getNavigationHistory');
      const prev = h.entries[h.currentIndex - 1];
      if (!prev) throw new Error('No earlier page to go back to.');
      await cdp(ctx, 'Page.navigateToHistoryEntry', { entryId: prev.id });
      return '';
    }
    case 'upload': {
      const ref = needRef();
      const { object } = await onNode(ctx, ref, () => cdp<{ object: { objectId: string } }>(ctx, 'DOM.resolveNode', { backendNodeId: ref }));
      const r = await cdp<{ result: { type: string; subtype?: string; value?: unknown; objectId?: string } }>(ctx, 'Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: FILE_INPUT,
        returnByValue: false,
      });
      if (r.result.type === 'string') throw new Error(String(r.result.value));
      if (r.result.subtype !== 'node' || !r.result.objectId) throw new Error('upload: the page did not give back its file input');
      await cdp(ctx, 'DOM.setFileInputFiles', { files: [file!], objectId: r.result.objectId });
      const rel = relative(realpathSync(ctx.workdir), file!);
      return `Attached ${rel} (${statSync(file!).size} bytes) to the file input. The page may take a moment to show it.`;
    }
    case 'dialog':
    case 'reload':
      throw new Error(`${o.action} is done before act`); // call() answers both
  }
}

/**
 * The file input an upload fills (#511): the element itself, the input its label controls, or else the only file input
 * near it (in it or in one of its 5 nearest ancestors), as sites put a hidden input next to their « Add photos » button.
 * A string is the error.
 */
const FILE_INPUT = `function () {
  const isFile = (e) => e instanceof HTMLInputElement && e.type === 'file';
  if (isFile(this)) return this.disabled ? 'this file input is disabled' : this;
  if (this instanceof HTMLLabelElement && isFile(this.control)) return this.control;
  let el = this.nodeType === 1 ? this : this.parentElement;
  for (let i = 0; el && i <= 5; i++, el = el.parentElement) {
    const found = [...el.querySelectorAll('input[type=file]')].filter((x) => !x.disabled);
    if (found.length === 1) return found[0];
    if (found.length > 1) return 'several file inputs are near this element: give the ref of the input itself, or of its label';
  }
  return 'this element is not a file input, and no file input is near it: give the ref of the input, its label, or the button next to it';
}`;

const SELECT = `function (want) {
  if (!(this instanceof HTMLSelectElement)) return 'this element is not a select (a list box): click it instead';
  const opt = [...this.options].find((o) => o.label.trim() === want.trim() || o.value === want);
  if (!opt) return 'no option ' + JSON.stringify(want) + '; options: ' + [...this.options].map((o) => JSON.stringify(o.label.trim())).join(', ');
  this.value = opt.value;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return null;
}`;

/** A CDP call about one element: a ref the page no longer has says so. */
async function onNode<T>(ctx: BrowserToolContext, ref: number, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    throw new Error(`ref ${ref} is not on the page (any more): take a new browser_snapshot. (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** The middle of an element on screen, scrolled into view first. */
async function center(ctx: BrowserToolContext, ref: number): Promise<{ x: number; y: number }> {
  return onNode(ctx, ref, async () => {
    await cdp(ctx, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: ref });
    const { quads } = await cdp<{ quads: number[][] }>(ctx, 'DOM.getContentQuads', { backendNodeId: ref });
    const q = quads[0];
    if (!q) throw new Error('it has no box on screen');
    return { x: (q[0]! + q[2]! + q[4]! + q[6]!) / 4, y: (q[1]! + q[3]! + q[5]! + q[7]!) / 4 };
  });
}

const KEYS: Record<string, { code: number; text?: string }> = {
  Enter: { code: 13, text: '\r' },
  Tab: { code: 9 },
  Escape: { code: 27 },
  Backspace: { code: 8 },
  Delete: { code: 46 },
  Space: { code: 32, text: ' ' },
  ArrowUp: { code: 38 },
  ArrowDown: { code: 40 },
  ArrowLeft: { code: 37 },
  ArrowRight: { code: 39 },
  Home: { code: 36 },
  End: { code: 35 },
  PageUp: { code: 33 },
  PageDown: { code: 34 },
};
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 };

/** « Enter », « a », « Meta+a »: the keyDown and keyUp events of CDP Input.dispatchKeyEvent. */
export function keyEvents(spec: string): Record<string, unknown>[] {
  const parts = spec.split('+');
  const key = parts.length > 1 && parts.at(-1) === '' ? '+' : parts.pop()!;
  let modifiers = 0;
  for (const m of parts.filter(Boolean)) {
    const bit = MODIFIERS[m];
    if (bit === undefined) throw new Error(`unknown modifier ${m} (Alt, Control, Meta, Shift)`);
    modifiers |= bit;
  }
  const named = KEYS[key];
  if (!named && [...key].length !== 1) throw new Error(`unknown key ${key}: a single character or one of ${Object.keys(KEYS).join(', ')}`);
  const code = named ? named.code : key.toUpperCase().charCodeAt(0);
  const name = key === 'Space' ? ' ' : key;
  // A character typed with Control/Meta/Alt is a shortcut, not text.
  const text = (named ? named.text : key) ?? undefined;
  const printable = text !== undefined && !(modifiers & (1 | 2 | 4));
  const base = { key: name, windowsVirtualKeyCode: code, modifiers };
  return [
    { type: printable ? 'keyDown' : 'rawKeyDown', ...base, ...(printable ? { text } : {}) },
    { type: 'keyUp', ...base },
  ];
}

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** Roles that say nothing by themselves: their children are shown in their place. */
const PLAIN = new Set(['generic', 'none', 'presentation', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'WebArea', 'GenericContainer', 'Section']);
const STATES = ['checked', 'selected', 'expanded', 'pressed', 'disabled', 'focused', 'required', 'invalid', 'level'];

/** The accessibility tree as indented lines: `- role "name" [ref=N] value=… states`. */
export function renderAxTree(nodes: AxNode[]): string {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId));
  if (!root) return '(empty page)';
  const lines: string[] = [];
  const walk = (n: AxNode, depth: number, parentName: string) => {
    const role = n.role?.value ?? '';
    const name = String(n.name?.value ?? '').replace(/\s+/g, ' ').trim();
    let shown = false;
    if (!n.ignored) {
      if (role === 'StaticText') {
        if (name && !parentName.split('\n').some((said) => said.includes(name))) lines.push(`${'  '.repeat(depth)}- text ${JSON.stringify(name)}`);
        return; // its InlineTextBox children repeat it
      }
      if (role !== 'RootWebArea' && role !== 'WebArea' && (!PLAIN.has(role) || name)) {
        const value = n.value?.value;
        const states = (n.properties ?? [])
          .filter((p) => STATES.includes(p.name) && p.value.value !== false && p.value.value !== undefined && p.value.value !== 'false')
          .map((p) => (p.value.value === true || p.value.value === 'true' ? p.name : `${p.name}=${String(p.value.value)}`));
        const bits = [
          `- ${PLAIN.has(role) ? 'group' : role}`,
          name ? JSON.stringify(name) : '',
          n.backendDOMNodeId ? `[ref=${n.backendDOMNodeId}]` : '',
          value !== undefined && value !== '' && String(value) !== name ? `value=${JSON.stringify(String(value))}` : '',
          ...states,
        ].filter(Boolean);
        lines.push('  '.repeat(depth) + bits.join(' '));
        shown = true;
      }
    }
    for (const id of n.childIds ?? []) {
      const c = byId.get(id);
      // A child's text already said by its parent (a button's label, a text box's value) is not repeated.
      if (c) walk(c, shown ? depth + 1 : depth, shown ? `${name}\n${String(n.value?.value ?? '')}` : parentName);
    }
  };
  walk(root, 0, '');
  return lines.length ? lines.join('\n') : '(no readable content)';
}

/** The page as the agent reads it: title, URL, the tab's error if any, the tree (cut if long), a screenshot on demand. */
async function snapshot(ctx: BrowserToolContext & { waiting?: string | null }, image: boolean, head: string, graceMs = 0): Promise<{ output: string; images?: ImageBlock[] }> {
  const settled = await ctx.browser.settle(ctx.chatId, { graceMs, signal: ctx.signal });
  // The agent left a page that asked to stay (#520): said once.
  if (ctx.browser.takeLeft(ctx.chatId)) head += 'The page asked to stay (beforeunload): left anyway, its unsaved input discarded.\n';
  const open = ctx.browser.dialogOf(ctx.chatId);
  if (open) return { output: dialogView(ctx, open, head) };
  const tab = ctx.browser.get(ctx.chatId)!;
  const hist = await cdp<{ currentIndex: number; entries: { url: string; title: string }[] }>(ctx, 'Page.getNavigationHistory');
  const cur = hist.entries[hist.currentIndex];
  const { nodes } = await cdp<{ nodes: AxNode[] }>(ctx, 'Accessibility.getFullAXTree');
  const hide = ctx.redact ?? ((t: string) => t);
  const tree = hide(renderAxTree(nodes)); // before the cut (#227)
  const lines = [
    head + `Page: ${cur?.title || tab.title || '(no title)'}`,
    `URL: ${cur?.url ?? tab.url}`,
    ...(tab.error ? [`Error: ${tab.error}`] : []),
    ...(settled ? [] : ['(still loading: the page may change)']),
    '',
    tree.length > SNAPSHOT_CHARS ? headTail(tree, SNAPSHOT_CHARS, `snapshot cut (${tree.length} chars)`) : tree,
  ];
  if (!image) return { output: lines.join('\n') };
  // The host's picture, not CDP's Page.captureScreenshot: that one waits for a frame, which a tab not on screen never
  // draws (#519).
  ctx.waiting = 'a picture of the page';
  const shot = await untilAborted(ctx.browser.picture(ctx.chatId), ctx.signal);
  ctx.waiting = null;
  const m = /^data:image\/png;base64,(.*)$/.exec(shot.image);
  if (!m) throw new Error('the picture of the page is not a png data: URL');
  const bytes = Buffer.from(m[1]!, 'base64');
  // #539: an empty picture fails here, never a 0-byte file.
  if (!bytes.length) throw new Error('The browser gave an empty picture of the page (the page is not drawing): nothing saved. Try browser_act reload, or show the tab in the pane.');
  await mkdir(join(ctx.workdir, 'screenshots'), { recursive: true });
  const file = join('screenshots', `browser-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
  await writeFile(join(ctx.workdir, file), bytes);
  const img = await describeImage(join(ctx.workdir, file), bytes);
  return { output: `${lines.join('\n')}\n\nScreenshot saved: ${file}\n${imageLine(img)}`, images: [img] };
}
