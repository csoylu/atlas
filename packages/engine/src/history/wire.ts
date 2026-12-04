import type { ContentBlock } from '@atlas/shared';
import { imageLine } from '../images.ts';
import type { ModelRequest } from '../providers/types.ts';

type Turn = ModelRequest['messages'][number];

/** A web search request as text (pruned, folded, or not sendable as is). */
export const searchedText = (b: { input: unknown }): ContentBlock => ({ type: 'text', text: `(searched the web: ${JSON.stringify(b.input)})` });
/** A web search result as its one line of text. */
export const resultText = (b: { content: unknown }): ContentBlock => ({ type: 'text', text: `(${searchSummary(b.content)}; results omitted to fit the context)` });

/** One line for a web search result: the pages found, or its error. */
export function searchSummary(content: unknown): string {
  if (!Array.isArray(content)) return `web search failed: ${(content as { error_code?: string } | null)?.error_code ?? 'unknown error'}`;
  const pages = content.flatMap((r: { title?: string; url?: string }) => (r?.url ? [`${r.title ?? ''} <${r.url}>`] : []));
  return `web search: ${pages.length} results${pages.length ? ': ' + pages.slice(0, 8).join('; ') : ''}`;
}


/**
 * Provider web searches as the API accepts them (#144): every web_search_tool_result right after its server_tool_use,
 * in the same assistant message. Anthropic can answer a client tool + a web search in one turn with the search's result
 * only at the start of the next answer (after the tool_result); pruning, folding or degrading can then turn one half
 * into text and keep the other. Here, on the view (the transcript is never changed):
 * - a result whose request is elsewhere (an earlier message, or after it) gets its request moved right before it,
 * - a result whose request is gone (folded, pruned) becomes its one line of text,
 * - a request with no result becomes text, except when its message is the view's last message (a paused turn the
 *   provider continues, pause_turn). Followed by anything, even tool results, the API refuses it (#395: 400
 *   « server_tool_use … without a corresponding web_search_tool_result », on every retry).
 * Emptied messages are dropped and neighbours of one role merged (tool results first). Returns copies (the input itself when it has no web search).
 */
export function pairServerTools(view: Turn[]): Turn[] {
  const has = (t: Turn) => t.role === 'assistant' && t.content.some((b) => b.type === 'server_tool_use' || b.type === 'web_search_tool_result');
  if (!view.some(has)) return view;
  const out: Turn[] = view.map((t) => ({ role: t.role, content: [...t.content] }));
  const assistants = out.filter((t) => t.role === 'assistant');
  const final = out.at(-1);
  const findUse = (id: string) => {
    for (const t of assistants) {
      const i = t.content.findIndex((b) => b.type === 'server_tool_use' && b.id === id);
      if (i >= 0) return { t, i };
    }
    return null;
  };
  const answered = new Set<string>();
  for (const t of assistants)
    for (let i = 0; i < t.content.length; i++) {
      const b = t.content[i]!;
      if (b.type !== 'web_search_tool_result') continue;
      const use = answered.has(b.tool_use_id) ? null : findUse(b.tool_use_id);
      if (!use) {
        t.content[i] = resultText(b); // its request is gone (or it is a second result for one request)
        continue;
      }
      answered.add(b.tool_use_id);
      if (use.t === t && use.i < i) continue;
      const [moved] = use.t.content.splice(use.i, 1); // (after the result in this message: i is unchanged)
      t.content.splice(i, 0, moved!);
      i++;
    }
  for (const t of assistants)
    t.content = t.content.map((b) => (b.type === 'server_tool_use' && !answered.has(b.id) && t !== final ? searchedText(b) : b));

  const merged: Turn[] = [];
  for (const t of out) {
    if (!t.content.length) continue;
    const last = merged.at(-1);
    if (last && last.role === t.role) last.content.push(...t.content);
    else merged.push(t);
  }
  const rank = (b: ContentBlock) => (b.type === 'tool_result' ? 0 : 1);
  for (const t of merged) if (t.role === 'user') t.content.sort((a, b) => rank(a) - rank(b));
  return merged;
}

/**
 * An assistant answer with tool calls ends with its calls (#439). Claude 4.6+ reads an answer that has text after its
 * first tool_use, followed only by tool results, as the assistant continuing its own answer (prefill) and refuses it
 * (400 « does not support assistant message prefill », on every retry). Here, on the view: text blocks after the first
 * tool_use (a search pairServerTools made text, text the model wrote between calls) move to just before it, in order.
 * Thinking blocks (signed) and answered web search pairs stay where they are. Returns copies of the changed messages only.
 */
export function toolUseLast(view: Turn[]): Turn[] {
  return view.map((t) => {
    if (t.role !== 'assistant') return t;
    const first = t.content.findIndex((b) => b.type === 'tool_use');
    if (first < 0) return t;
    const after = t.content.slice(first);
    const moved = after.filter((b) => b.type === 'text');
    if (!moved.length) return t;
    return { role: t.role, content: [...t.content.slice(0, first), ...moved, ...after.filter((b) => b.type !== 'text')] };
  });
}

/**
 * A tool result whose call is not in the message just before it, as text (#451). It happens when /compact folds a call
 * whose result is written later (a run stopped mid-call: closeDanglingToolUses answers it after the summary's cut);
 * sent as is, the API refuses it (400 « unexpected `tool_use_id` found in `tool_result` blocks ») on every retry.
 * Returns copies of the changed messages only.
 */
export function orphanResults(view: Turn[]): Turn[] {
  return view.map((t, i) => {
    if (t.role !== 'user' || !t.content.some((b) => b.type === 'tool_result')) return t;
    const prev = view[i - 1];
    const calls = new Set(prev?.role === 'assistant' ? prev.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])) : []);
    if (t.content.every((b) => b.type !== 'tool_result' || calls.has(b.tool_use_id))) return t;
    const content = t.content.map((b): ContentBlock => {
      if (b.type !== 'tool_result' || calls.has(b.tool_use_id)) return b;
      const pics = (b.images ?? []).map(imageLine);
      return { type: 'text', text: [`(result of an earlier tool call${b.is_error ? ', error' : ''}: ${b.content})`, ...pics].join('\n') };
    });
    const rank = (b: ContentBlock) => (b.type === 'tool_result' ? 0 : 1);
    return { role: t.role, content: content.sort((a, b) => rank(a) - rank(b)) };
  });
}

/**
 * Rule H2 (#496): the one function that makes a view sendable. Every request path goes through it (the turn, the
 * degraded view, both summary calls), then through checkWire right before the provider call. Repairs, in this order:
 * - web searches paired (pairServerTools, #144, #395),
 * - tool calls last in their answer (toolUseLast, #439),
 * - results without their call as text (orphanResults, #451),
 * - text blocks with no visible text dropped (the API refuses them), a message they empty keeps a placeholder,
 * - a view that opens with an answer gets a user message before it (the API wants the user first).
 * Returns copies of the changed messages only; the transcript is never touched (rule H1).
 */
export function toWire(view: Turn[]): Turn[] {
  const out = orphanResults(toolUseLast(pairServerTools(view))).map((t) => {
    if (!t.content.some(blankText)) return t;
    const content = t.content.filter((b) => !blankText(b));
    return { role: t.role, content: content.length ? content : [{ type: 'text' as const, text: EMPTY_MESSAGE }] };
  });
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: [{ type: 'text', text: EARLIER_CUT }] });
  return out;
}
/** The former name of toWire. */
export const sendable = toWire;

const blankText = (b: ContentBlock) => b.type === 'text' && !b.text.trim();
/** What an emptied message says (a message is never sent without content). */
export const EMPTY_MESSAGE = '(empty message)';
/** The user message before a view that would open with an answer (its question was cut by a summary, a /clear or a rewind). */
export const EARLIER_CUT = '(the earlier part of this conversation is not shown)';

/**
 * Rule H2 (#496): why the API would refuse these messages, or null. Checked right before every provider call (after
 * pictures are attached), so a history it would refuse stops the run with the message and block named (rule 3), never
 * a 400 on every retry. Every rule the API applies to a history, in one place:
 * - at least one message, the first one the user's, no message without content (consecutive messages of one role are
 *   one turn, as the API reads them: positions are turns),
 * - no text block without visible text,
 * - in a user message, tool results first, each answering a tool_use of the answer just before it, once,
 * - in an answer, every tool_use answered in the next message, its id unique, no text after the first tool_use (#439),
 * - web search pairs (serverToolProblem, #144, #173, #395),
 * - the last message the user's, except a paused answer (pause_turn) the provider continues (`paused`), which has no
 *   tool_use.
 */
export function checkWire(sent: Turn[], o: { paused?: boolean } = {}): string | null {
  // The API reads consecutive messages of one role as one turn: so does the check (positions are turns).
  const messages: Turn[] = [];
  for (const t of sent) {
    const last = messages.at(-1);
    if (last && last.role === t.role) messages[messages.length - 1] = { role: t.role, content: [...last.content, ...t.content] };
    else messages.push(t);
  }
  if (!messages.length) return 'no messages';
  if (messages[0]!.role !== 'user') return 'messages.0: the first message is not the user\'s';
  const ids = new Set<string>();
  for (let m = 0; m < messages.length; m++) {
    const t = messages[m]!;
    const at = (i: number) => `messages.${m}.content.${i}`;
    if (!t.content.length) return `messages.${m}: no content`;
    for (let i = 0; i < t.content.length; i++) {
      const b = t.content[i]!;
      if (blankText(b)) return `${at(i)}: text block without visible text`;
      if (b.type === 'tool_use') {
        if (t.role !== 'assistant') return `${at(i)}: tool_use ${b.id} in a user message`;
        if (ids.has(b.id)) return `${at(i)}: tool_use ${b.id} twice`;
        ids.add(b.id);
      }
      if (b.type === 'tool_result' && t.role !== 'user') return `${at(i)}: tool_result ${b.tool_use_id} in an answer`;
    }
    if (t.role === 'user') {
      const prev = messages[m - 1];
      const calls = new Set(prev?.role === 'assistant' ? prev.content.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])) : []);
      const seen = new Set<string>();
      let other = false;
      for (let i = 0; i < t.content.length; i++) {
        const b = t.content[i]!;
        if (b.type !== 'tool_result') {
          other = true;
          continue;
        }
        if (other) return `${at(i)}: tool_result ${b.tool_use_id} after other content (results come first)`;
        if (!calls.has(b.tool_use_id)) return `${at(i)}: tool_result ${b.tool_use_id} without its tool_use in the message before`;
        if (seen.has(b.tool_use_id)) return `${at(i)}: tool_result ${b.tool_use_id} twice`;
        seen.add(b.tool_use_id);
      }
      for (const id of calls) if (!seen.has(id)) return `messages.${m}: no tool_result for tool_use ${id} of the message before`;
    } else {
      const first = t.content.findIndex((b) => b.type === 'tool_use');
      if (first >= 0) {
        const text = t.content.findIndex((b, i) => i > first && b.type === 'text');
        if (text >= 0) return `${at(text)}: text after a tool_use (read as prefill, #439)`;
      }
    }
  }
  const last = messages.at(-1)!;
  if (last.role === 'assistant') {
    if (!o.paused) return `messages.${messages.length - 1}: the last message is an answer (prefill)`;
    if (last.content.some((b) => b.type === 'tool_use')) return `messages.${messages.length - 1}: a paused answer with a tool_use`;
  }
  return serverToolProblem(messages);
}

/**
 * The shape of a request (rule H4): the block types of each message, no content, for the error of a 400 the check
 * missed. « 0 user[text] 1 assistant[text,tool_use×2] 2 user[tool_result×2] »; long histories keep their first 4 and last 16.
 */
export function wireShape(messages: Turn[]): string {
  const one = (t: Turn, m: number) => {
    const runs: [string, number][] = [];
    for (const b of t.content) {
      const last = runs.at(-1);
      if (last && last[0] === b.type) last[1]++;
      else runs.push([b.type, 1]);
    }
    return `${m} ${t.role}[${runs.map(([k, n]) => (n > 1 ? `${k}×${n}` : k)).join(',')}]`;
  };
  const all = messages.map(one);
  return (all.length > 20 ? [...all.slice(0, 4), `… ${all.length - 20} more …`, ...all.slice(-16)] : all).join(' ');
}

/**
 * Why the API would refuse this view's web search blocks (#144), or null: names the message and block, so a run that
 * still can't be sent stops with a precise error (rule 3) instead of a 400 on every retry.
 */
export function serverToolProblem(view: Turn[]): string | null {
  const answered = new Set<string>();
  for (let m = 0; m < view.length; m++) {
    const t = view[m]!;
    const uses = new Set<string>();
    for (let i = 0; i < t.content.length; i++) {
      const b = t.content[i]!;
      if (b.type === 'server_tool_use') uses.add(b.id);
      if (b.type === 'web_search_tool_result') {
        if (!uses.has(b.tool_use_id)) return `messages.${m}.content.${i}: web_search_tool_result ${b.tool_use_id} without its server_tool_use before it in the same message`;
        const bad = searchResultProblem(b.content);
        if (bad) return `messages.${m}.content.${i}: web_search_tool_result ${b.tool_use_id}: ${bad}`;
        answered.add(b.tool_use_id);
      }
    }
    if (m !== view.length - 1) // only a paused turn, the view's last message, may hold a search still running
      for (let i = 0; i < t.content.length; i++) {
        const b = t.content[i]!;
        if (b.type === 'server_tool_use' && !answered.has(b.id)) return `messages.${m}.content.${i}: server_tool_use ${b.id} without its web_search_tool_result`;
      }
  }
  return null;
}

/**
 * Why Anthropic would refuse a stored web search result's content, or null (#173): a list of web_search_result items,
 * each with its url and a non-empty encrypted_content string, or one web_search_tool_result_error. A result cut,
 * re-serialised or re-typed somewhere fails here. (A result from another account looks valid: searchesFor turns it into
 * text at send time, where the account is known.)
 */
export function searchResultProblem(content: unknown): string | null {
  if (!Array.isArray(content)) {
    const e = content as { type?: unknown; error_code?: unknown } | null;
    return e?.type === 'web_search_tool_result_error' && typeof e.error_code === 'string' ? null : 'its content is neither a list of results nor an error';
  }
  for (let j = 0; j < content.length; j++) {
    const r = content[j] as { type?: unknown; url?: unknown; encrypted_content?: unknown } | null;
    if (r?.type !== 'web_search_result') return `result ${j} is of type ${String(r?.type)}, not web_search_result`;
    if (typeof r.url !== 'string' || !r.url) return `result ${j} has no url`;
    if (typeof r.encrypted_content !== 'string' || !r.encrypted_content) return `result ${j} has no encrypted_content`;
  }
  return null;
}

