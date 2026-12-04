import { describe, expect, it } from 'vitest';
import type { ContentBlock, Message } from '@atlas/shared';
import { compactedView, pruneMessages, summaryAsk } from '../context.ts';
import { buildMessages } from './view.ts';
import { checkWire, EARLIER_CUT, toWire, wireShape } from './wire.ts';
import { danglingUses, degrade, pickCut, safeCut, safePoints } from './cuts.ts';

type Msg = Message & { contextUpto: number | null };
type Turn = ReturnType<typeof buildMessages>[number];

/** A small seeded generator (mulberry32): the same seed gives the same transcripts, so a failure is replayable. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
}

const found = (id: string): ContentBlock => ({ type: 'web_search_tool_result', tool_use_id: id, content: [{ type: 'web_search_result', url: 'https://ex.com/' + id, title: 'Ex', encrypted_content: 'e' }] });
const search = (id: string): ContentBlock => ({ type: 'server_tool_use', id, name: 'web_search', input: { query: 'q ' + id } });

/**
 * A random transcript with every shape the bugs of step 1 came from (#496): tool calls answered late or never (a stop,
 * a kill: #451), several calls per answer, text after a call (#439), web searches paired, split over two answers (#144)
 * or left open (#395), another agent's turns (#221), task notes, a message sent during an answer (contextUpto), blank
 * text, an answer cut at the output limit (#274). It always ends with a user message (the agent owes a turn).
 */
function transcript(seed: number): Msg[] {
  const r = rng(seed);
  const out: Msg[] = [];
  let id = 0;
  const push = (role: 'user' | 'assistant', content: ContentBlock[], author?: string, contextUpto: number | null = null) =>
    out.push({ id: 'm' + (out.length + 1), conversationId: 'c', seq: out.length + 1, role, author: author ?? (role === 'user' ? 'user' : 'atlas'), content, at: '', contextUpto });
  const n = 3 + r.int(25);
  let open: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = r.int(10);
    if (open.length && r.chance(0.7)) {
      // Results of the open calls: all, some (a stop), in any order; sometimes with a note after them.
      const answered = open.filter(() => r.chance(0.85));
      const results: ContentBlock[] = answered.map((u) => ({ type: 'tool_result', tool_use_id: u, content: r.chance(0.5) ? 'ok' : 'x'.repeat(r.int(2000)), ...(r.chance(0.1) ? { is_error: true } : {}) }));
      if (r.chance(0.2)) results.reverse();
      if (results.length) push('user', results, 'tool');
      open = [];
      continue;
    }
    if (k <= 2) push('user', [{ type: 'text', text: r.chance(0.05) ? ' ' : 'question ' + i }], r.chance(0.2) ? 'system' : 'user');
    else if (k === 3) push('assistant', [{ type: 'text', text: 'reply from another agent ' + i }, ...(r.chance(0.5) ? [{ type: 'tool_use' as const, id: 'o' + ++id, name: 'shell', input: {} }] : [])], 'munih');
    else if (k === 4) {
      // Web searches: paired, open (#395), or their result at the start of the next answer (#144).
      const s = 's' + ++id;
      const shape = r.int(3);
      if (shape === 0) push('assistant', [search(s), found(s), { type: 'text', text: 'found it' }]);
      else if (shape === 1) push('assistant', [{ type: 'text', text: 'searching' }, search(s)]);
      else {
        const u = 'u' + ++id;
        push('assistant', [search(s), { type: 'tool_use', id: u, name: 'shell', input: {} }]);
        push('user', [{ type: 'tool_result', tool_use_id: u, content: 'ok' }], 'tool');
        push('assistant', [found(s), { type: 'text', text: 'and the search' }]);
      }
    } else if (k === 5 && out.length > 2) {
      // A user message sent while the answer was produced (placed after it by buildMessages).
      push('user', [{ type: 'text', text: 'meanwhile ' + i }]);
      push('assistant', [{ type: 'text', text: 'answer' }], undefined, out.length - 1);
    } else {
      const calls = 1 + r.int(3);
      const content: ContentBlock[] = [];
      if (r.chance(0.6)) content.push({ type: 'text', text: r.chance(0.1) ? '' : 'let me check' });
      if (r.chance(0.2)) content.push({ type: 'thinking', thinking: 'hmm', signature: 'sig' });
      for (let c = 0; c < calls; c++) {
        const u = 'u' + ++id;
        open.push(u);
        content.push({ type: 'tool_use', id: u, name: r.chance(0.2) ? 'todo_write' : 'shell', input: { command: 'y'.repeat(r.int(1000)) } });
        if (r.chance(0.2)) content.push({ type: 'text', text: 'between calls' }); // #439
      }
      push('assistant', content);
    }
  }
  push('user', [{ type: 'text', text: 'go on' }]);
  return out;
}

const SEEDS = Array.from({ length: 600 }, (_, i) => i + 1);

describe('rule H5 (#496): every generated history goes out valid', () => {
  it('toWire(view) passes checkWire for every seed, with any summary pointer, prune point and agent', () => {
    for (const seed of SEEDS) {
      const msgs = transcript(seed);
      const r = rng(seed * 7);
      // A summary pointer anywhere (even an unsafe one: the view must still be valid), a prune point anywhere.
      const upto = r.chance(0.5) ? r.int(msgs.length) : null;
      const prune = r.chance(0.5) ? r.int(msgs.length) : null;
      const self = r.chance(0.3) ? 'munih' : 'atlas';
      const view = compactedView(msgs, upto != null ? 'summary' : null, upto, prune, r.chance(0.3) ? [{ content: 'a', status: 'pending' }] : null, self);
      const problem = checkWire(view);
      expect(problem, `seed ${seed}: ${problem}\n${wireShape(view)}`).toBeNull();
    }
  });

  it('the generator makes the shapes that broke before: without toWire, many views would be refused, for each reason', () => {
    const reasons = new Map<string, number>();
    for (const seed of SEEDS) {
      const msgs = transcript(seed);
      const upto = rng(seed * 7).int(msgs.length);
      const raw = buildMessages(pruneMessages(msgs.filter((m) => m.seq > upto), null), 'atlas');
      const p = checkWire(raw)?.replace(/^messages\.\d+(\.content\.\d+)?: /, '').replace(/ [uos]\d+.*$/, '');
      if (p) reasons.set(p, (reasons.get(p) ?? 0) + 1);
    }
    const kinds = [...reasons.keys()].join(' | ');
    for (const k of ['first message', 'text after a tool_use', 'without visible text', 'server_tool_use', 'tool_result']) expect(kinds, kinds).toContain(k);
  });

  it('the degraded view and the summary call (the turn + the instruction) pass checkWire too', () => {
    for (const seed of SEEDS) {
      const msgs = transcript(seed);
      const view = compactedView(msgs, null, null, null, null, 'atlas');
      const degraded = degrade(view, 1000, 0);
      expect(checkWire(degraded), `seed ${seed} degraded`).toBeNull();
      const ask = toWire([...view, { role: 'user', content: [{ type: 'text', text: summaryAsk({ previous: false, kept: 0, first: null }) }] }]);
      expect(checkWire(ask), `seed ${seed} summary`).toBeNull();
    }
  });

  it('pickCut and safeCut only cut at safe points (rule H3): the messages after the cut never answer a call before it', () => {
    for (const seed of SEEDS) {
      const msgs = transcript(seed);
      const safe = safePoints(msgs);
      const cut = pickCut(msgs, 0, 1_000_000);
      if (cut != null) expect(safe.has(cut), `seed ${seed} pickCut ${cut}`).toBe(true);
      const at = safeCut(msgs, rng(seed).int(msgs.length + 1));
      if (at == null) continue;
      expect(safe.has(at)).toBe(true);
      const before = new Set(msgs.filter((m) => m.seq <= at).flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []))));
      const lateResults = msgs.filter((m) => m.seq > at).flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : [])));
      expect(lateResults.filter((id) => before.has(id)), `seed ${seed}`).toEqual([]);
      // Folded at a safe point, the view of the rest needs no repair of its tool results.
      const rest = buildMessages(pruneMessages(msgs.filter((m) => m.seq > at), null));
      expect(rest.flatMap((t) => t.content).filter((b) => b.type === 'text' && b.text.startsWith('(result of an earlier tool call'))).toEqual([]);
    }
  });
});

describe('checkWire names what the API would refuse (rule H2)', () => {
  const u = (content: ContentBlock[]): Turn => ({ role: 'user', content });
  const a = (content: ContentBlock[]): Turn => ({ role: 'assistant', content });
  const text = (s: string): ContentBlock => ({ type: 'text', text: s });
  const use = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'shell', input: {} });
  const res = (id: string): ContentBlock => ({ type: 'tool_result', tool_use_id: id, content: 'ok' });

  it('accepts a plain exchange, consecutive user messages (one turn) and a paused answer', () => {
    expect(checkWire([u([text('hi')]), a([use('x')]), u([res('x')]), u([text('more')])])).toBeNull();
    expect(checkWire([u([text('hi')]), a([search('s')])], { paused: true })).toBeNull();
  });

  it.each([
    ['an empty request', [], 'no messages'],
    ['an answer first', [a([text('hi')]), u([text('q')])], 'first message'],
    ['an answer last (prefill)', [u([text('hi')]), a([text('so')])], 'last message is an answer'],
    ['a blank text block', [u([text('  ')])], 'without visible text'],
    ['a call without its result (#451 shape)', [u([text('hi')]), a([use('x')]), u([text('next')])], 'no tool_result for tool_use x'],
    ['a result without its call (#451)', [u([text('hi')]), a([text('ok')]), u([res('x')])], 'without its tool_use'],
    ['a result after text', [u([text('hi')]), a([use('x')]), u([text('t'), res('x')])], 'after other content'],
    ['text after a call (#439)', [u([text('hi')]), a([use('x'), text('t')]), u([res('x')])], 'text after a tool_use'],
    ['an open search not last (#395)', [u([text('hi')]), a([search('s'), use('x')]), u([res('x')])], 'without its web_search_tool_result'],
    ['a search result alone (#144)', [u([text('hi')]), a([found('s')]), u([text('q')])], 'without its server_tool_use'],
    ['a call id twice', [u([text('hi')]), a([use('x')]), u([res('x')]), a([use('x')]), u([res('x')])], 'twice'],
  ] as [string, Turn[], string][])('refuses %s', (_, msgs, why) => {
    expect(checkWire(msgs)).toContain(why);
  });

  it('wireShape keeps block types only, never content', () => {
    const shape = wireShape([u([text('secret words')]), a([text('x'), use('a'), use('b')]), u([res('a'), res('b')])]);
    expect(shape).toBe('0 user[text] 1 assistant[text,tool_use×2] 2 user[tool_result×2]');
    expect(shape).not.toContain('secret');
  });

  it('a view that would open with an answer opens with a user line (a cut, a clear, a rewind)', () => {
    const out = toWire([a([text('earlier')]), u([text('q')])]);
    expect(out[0]).toEqual(u([text(EARLIER_CUT)]));
    expect(checkWire(out)).toBeNull();
  });

  it('danglingUses lists the calls with no result yet', () => {
    const msgs = transcript(3);
    const open = danglingUses(msgs);
    const answered = new Set(msgs.flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : []))));
    expect(open.every((id) => !answered.has(id))).toBe(true);
  });
});
