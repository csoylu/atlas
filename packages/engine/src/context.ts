import { IMAGE_KEEP, type ContentBlock, type Message, type TodoItem } from '@atlas/shared';
import { IMAGE_TOKENS, imageLine } from './images.ts';
import type { ModelRequest } from './providers/types.ts';
import { buildMessages } from './history/view.ts';
import { resultText, searchedText, searchSummary, toWire } from './history/wire.ts';

// The view (history/view.ts), what makes it sendable (history/wire.ts) and where it may be cut (history/cuts.ts) live in
// history/ since #496; their names stay importable from here.
export { buildMessages, INTERRUPTED, needsTurn, otherLead, othersAsContext, owesTurn } from './history/view.ts';
export { checkWire, orphanResults, pairServerTools, resultText, searchedText, searchResultProblem, searchSummary, sendable, serverToolProblem, toolUseLast, toWire, wireShape } from './history/wire.ts';
export { danglingUses, degrade, pickCut, safeCut, safePoints } from './history/cuts.ts';
// ── Compaction (design §8) ────────────────────────────────────────────────────────────────────────────────────────
// The transcript is never changed. The view sent to the model is: a summary of the oldest part (stored on the
// conversation with the seq it covers) + the messages after it. Past COMPACT_AT of the context window the runner folds
// more of the oldest messages into the summary; if that fails it degrades the view (degrade()) and retries next turn.

type Turn = ModelRequest['messages'][number];
type Msg = Message & { contextUpto?: number | null };

/**
 * Fraction of the context window the view may use; the rest is left for the answer (#376: 0.8, was 0.7, now that the
 * summary call reads the view from the cache). compactBudget also keeps the answer's room.
 */
export const COMPACT_AT = 0.8;
/** After a compaction the view should be under this fraction (hysteresis: it doesn't happen again every turn). */
export const COMPACT_TO = 0.5;
/** Pruning keeps the newest messages worth this fraction of the window whole. */
export const PRUNE_TAIL = 0.25;
/** A prune breaks the prompt cache: it is done only if it reclaims at least this fraction of the window. */
export const PRUNE_MIN = 0.05;
/** The summary's answer limit, and the room a summary call needs on top of the view (the answer + its instruction). */
export const SUMMARY_MAX_TOKENS = 4000;
export const SUMMARY_ROOM = SUMMARY_MAX_TOKENS + 1000;

/**
 * The view's budget in tokens: COMPACT_AT of the window, but never so much that the answer (the model's maxTokens) or
 * a summary call (SUMMARY_ROOM) would not fit after it; at least COMPACT_TO of the window (a model whose maxTokens is
 * over half its window can't have both: its answers are cut by the server). 200k window, 16k answers: 160k.
 */
export function compactBudget(model: { contextWindow: number; maxTokens: number }): number {
  const w = model.contextWindow;
  return Math.max(Math.floor(w * COMPACT_TO), Math.min(Math.floor(w * COMPACT_AT), w - Math.max(model.maxTokens, SUMMARY_ROOM)));
}

/** What a summary keeps (both summary calls: the turn's prefix + an instruction, or the rendered text). */
export const SUMMARY_GUIDE = [
  'Write what the agent needs to carry on: the goal; what the user asked and decided (their exact words where they matter);',
  'what was done (files, commands, results, task and artifact ids); what was learned; errors and how they were fixed;',
  'what remains. Keep identifiers, paths, numbers and URLs exact. Plain text, no preamble.',
  'Several agents can write in one thread (a builder and its reviewer): say which agent did what.',
].join(' ');

/** The opening of the summary call's instruction (the request that shares the turn's prefix). */
export const SUMMARY_ASK = '[Atlas: context compaction]';

/**
 * The last message of a summary call that repeats the turn's request (#376): the same system, tools and view, so the
 * provider reads them from the cache, then this. `kept`: the view's last messages that stay as they are (0: the whole
 * conversation is folded), `first` the opening of the first of them.
 */
export function summaryAsk(o: { previous: boolean; kept: number; first: string | null; focus?: string }): string {
  const what = o.kept
    ? `every message before the last ${o.kept} of this conversation (they start with « ${o.first ?? ''} »; they stay in your context as they are: leave them out)`
    : 'the whole conversation';
  return [
    `${SUMMARY_ASK} This conversation is getting too long for your context. Do not call any tool and do not go on with the work now:`,
    `reply with only a summary of ${what}${o.previous ? ', folding the earlier summary at its start into it' : ''}.`,
    'It replaces those messages: you will continue from it.',
    SUMMARY_GUIDE,
    ...(o.focus ? [`The user asked for this summary (/compact) with this focus: ${o.focus}`] : []),
  ].join(' ');
}

/** How a view message opens, for summaryAsk: its first text, or its first tool call; at most 160 chars. */
export function opening(turn: Turn | undefined): string | null {
  if (!turn) return null;
  const line = turn.content.flatMap((b) => {
    if (b.type === 'text' && b.text.trim()) return [b.text.trim()];
    if (b.type === 'tool_use') return [`→ ${b.name} ${JSON.stringify(b.input)}`];
    if (b.type === 'tool_result') return [`← ${b.content}`];
    return [];
  })[0];
  if (!line) return null;
  const flat = line.replace(/\s+/g, ' ');
  return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat;
}

export const SUMMARY_LEAD = 'Summary of the earlier part of this conversation (written when it got too long for the context):';
export const TODO_LEAD = 'Your todo list (todo_write), as last written; the call itself was summarized:';
export const OMITTED_TOOL = (n: number, seq?: number) => `output omitted to fit the context (${n} chars); history_search can read it${seq ? ` (seq ${seq})` : ''}`;
export const OMITTED_INPUT = (n: number, seq?: number) => `input omitted to fit the context (${n} chars)${seq ? `; history_search can read it (seq ${seq})` : ''}`;
/** Tool outputs and inputs above these sizes are replaced by a stub when pruned or degraded. */
export const BIG_RESULT = 300;
export const BIG_INPUT = 600;
/** Identical tool outputs at least this long are deduplicated when pruned. */
const DEDUPE_MIN = 80;

/**
 * Rough token count (~4 characters per token), on the JSON the provider sends. Errs high for prose, fine here. A
 * picture is a short reference in the JSON but costs the model ~IMAGE_TOKENS: counted as such, at most IMAGE_KEEP per
 * call (older ones go as a text line, withPictures).
 */
export const estimateTokens = (x: unknown): number => {
  const json = typeof x === 'string' ? x : JSON.stringify(x);
  const pictures = typeof x === 'string' ? 0 : Math.min(IMAGE_KEEP, json.match(/"type":"image"/g)?.length ?? 0);
  return Math.ceil(json.length / 4) + pictures * IMAGE_TOKENS;
};

/** The last real prompt size the provider reported for the conversation, and the seq of the last message it included. */
export interface Reading {
  tokens: number;
  upto: number;
}

/**
 * The view's size for the compaction decision: the provider's real count of the last turn + an estimate of only the
 * messages added since. Null without a reading (new conversation, or the view changed since: summary, prune).
 */
export function measuredSize(reading: Reading | null, transcript: Msg[]): number | null {
  if (!reading) return null;
  const added = transcript.filter((m) => m.seq > reading.upto);
  return reading.tokens + (added.length ? estimateTokens(added.map((m) => m.content)) : 0);
}

/**
 * The view: summary (if any) + the messages after the seq it covers, those up to `pruneUpto` pruned (pruneMessages).
 * If the latest todo_write call was folded into the summary, the current list is re-injected after it.
 */
export function compactedView(
  transcript: Msg[],
  summary: string | null,
  uptoSeq: number | null,
  pruneUpto: number | null = null,
  todos: TodoItem[] | null = null,
  /** The running agent: other agents' messages are shown as theirs (othersAsContext). */
  self?: string,
): Turn[] {
  const rest = uptoSeq == null ? transcript : transcript.filter((m) => m.seq > uptoSeq);
  const view = buildMessages(pruneMessages(rest, pruneUpto), self);
  const lead: ContentBlock[] = [];
  if (summary) lead.push({ type: 'text', text: `${SUMMARY_LEAD}\n\n${summary}` });
  const todoVisible = rest.some((m) => m.content.some((b) => b.type === 'tool_use' && b.name === 'todo_write'));
  if (todos?.length && !todoVisible) lead.push({ type: 'text', text: `${TODO_LEAD}\n${renderTodos(todos)}` });
  // Made sendable once the lead is in place (rule H2): a view opening with an answer then opens with the summary.
  if (!lead.length) return toWire(view);
  if (view[0]?.role === 'user') return toWire([{ role: 'user', content: [...lead, ...view[0].content] }, ...view.slice(1)]);
  return toWire([{ role: 'user', content: lead }, ...view]);
}

/** A todo list as text: one line per item, [x] done, [>] in progress, [ ] pending. */
export function renderTodos(todos: TodoItem[]): string {
  const mark = { completed: '[x]', in_progress: '[>]', pending: '[ ]' } as const;
  return todos.map((t) => `- ${mark[t.status]} ${t.content}`).join('\n');
}

/**
 * Prune (Hermes "proactive prune"): in the messages up to `upto`, deterministically (the same transcript gives the same
 * view, so the prompt cache holds between prunes):
 * - a tool output identical to a later one in the region becomes a pointer to it,
 * - big tool outputs and big tool inputs become « omitted … history_search can read it » stubs (todo_write inputs stay:
 *   the list is small and the agent needs it),
 * - provider web searches become one line of text.
 * The messages after `upto` (the protected recent tail) and user / assistant text stay whole. Returns copies.
 */
export function pruneMessages(messages: Msg[], upto: number | null): Msg[] {
  if (upto == null) return messages;
  const latest = new Map<string, string>(); // output → where its latest copy in the region is ("seq:index")
  for (const m of messages)
    if (m.seq <= upto) m.content.forEach((b, i) => b.type === 'tool_result' && b.content.length >= DEDUPE_MIN && latest.set(b.content, `${m.seq}:${i}`));
  return messages.map((m) => {
    if (m.seq > upto) return m;
    const content = m.content.map((b, i): ContentBlock => {
      if (b.type === 'tool_result') {
        const at = latest.get(b.content);
        if (b.content.length > BIG_RESULT) return { ...b, content: OMITTED_TOOL(b.content.length, m.seq) };
        if (at && at !== `${m.seq}:${i}`) return { ...b, content: `same output as the later call in #${at.split(':')[0]}` };
        return b;
      }
      if (b.type === 'tool_use' && b.name !== 'todo_write') {
        const n = JSON.stringify(b.input).length;
        return n > BIG_INPUT ? { ...b, input: { omitted: OMITTED_INPUT(n, m.seq) } } : b;
      }
      if (b.type === 'server_tool_use') return searchedText(b);
      if (b.type === 'web_search_tool_result') return resultText(b);
      return b;
    });
    return content.every((b, i) => b === m.content[i]) ? m : { ...m, content };
  });
}

/**
 * Where to prune: every message up to the returned seq, keeping whole the newest messages worth `tail` tokens (and
 * always the newest two). Null if the whole conversation fits in the tail.
 */
export function pickPrune(messages: Msg[], tail: number): number | null {
  let acc = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    acc += estimateTokens(messages[i]!.content);
    if (acc > tail && i < messages.length - 2) return messages[i]!.seq;
  }
  return null;
}

/** One message as plain text for the summarizer: tool inputs and outputs shortened. */
export function renderForSummary(messages: Msg[]): string {
  const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s);
  return messages
    .map((m) => {
      const parts = m.content.flatMap((b) => {
        if (b.type === 'text') return [b.text];
        if (b.type === 'tool_use') return [`→ ${b.name} ${cap(JSON.stringify(b.input), 400)}`];
        if (b.type === 'tool_result') return [`← ${b.is_error ? 'error: ' : ''}${cap(b.content, 1200)}`, ...(b.images ?? []).map(imageLine)];
        if (b.type === 'image') return [imageLine(b)];
        if (b.type === 'server_tool_use') return [`→ ${b.name} (run by the provider) ${cap(JSON.stringify(b.input), 400)}`];
        if (b.type === 'web_search_tool_result') return [`← ${searchSummary(b.content)}`];
        return []; // thinking: the model's private notes, not part of the record
      });
      return `#${m.seq} ${m.author}:\n${parts.join('\n')}`;
    })
    .join('\n\n');
}

