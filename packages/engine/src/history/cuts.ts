import type { ContentBlock, Message } from '@atlas/shared';
import type { ModelRequest } from '../providers/types.ts';
import { BIG_INPUT, BIG_RESULT, estimateTokens, OMITTED_INPUT, OMITTED_TOOL, renderForSummary } from '../context.ts';
import { resultText, searchedText, toWire } from './wire.ts';

type Turn = ModelRequest['messages'][number];
type Msg = Message & { contextUpto?: number | null };

/**
 * Where to fold: the summary will cover every message with seq ≤ the returned seq. Folds just enough that the rest
 * costs ≤ `keep` tokens, but at most `chunk` tokens of rendered text per summary call (bigger backlogs take several
 * calls). Cuts only right before an assistant message, at a safe point (safePoints, rule H3). Null if
 * nothing can be folded (e.g. the size is all in the newest message: degrade() handles that).
 */
export function pickCut(messages: Msg[], keep: number, chunk: number): number | null {
  const raw = messages.map((m) => estimateTokens(m.content));
  const folded = messages.map((m) => estimateTokens(renderForSummary([m])));
  let total = raw.reduce((a, b) => a + b, 0);
  let foldCost = 0;
  let best: number | null = null;
  const safe = safePoints(messages);
  for (let i = 1; i < messages.length; i++) {
    total -= raw[i - 1]!;
    foldCost += folded[i - 1]!;
    if (foldCost > chunk) break;
    if (messages[i]!.role !== 'assistant' || !safe.has(messages[i - 1]!.seq)) continue; // rule H3
    best = messages[i - 1]!.seq;
    if (total <= keep) break;
  }
  return best;
}

/**
 * Fallback when no summary can be made (design §8): shrink the oldest tool outputs and inputs first, then older
 * assistant text, until the view fits `budget`. User messages and the newest two turns are never touched.
 */
export function degrade(view: Turn[], budget: number, overhead: number): Turn[] {
  const out: Turn[] = view.map((t) => ({ role: t.role, content: t.content.map((b) => ({ ...b })) as ContentBlock[] }));
  const size = () => overhead + estimateTokens(out);
  const older = out.slice(0, Math.max(0, out.length - 2));
  const passes: ((b: ContentBlock, t: Turn) => ContentBlock | null)[] = [
    (b) => (b.type === 'tool_result' && b.content.length > BIG_RESULT ? { ...b, content: OMITTED_TOOL(b.content.length) } : null),
    // Provider web searches: the pair becomes plain text (their results can't be shortened, only dropped).
    // (pairServerTools below makes text of a half whose other half it reached first.)
    (b) => (b.type === 'server_tool_use' ? searchedText(b) : b.type === 'web_search_tool_result' ? resultText(b) : null),
    (b) => {
      if (b.type !== 'tool_use') return null;
      const n = JSON.stringify(b.input).length;
      return n > BIG_INPUT ? { ...b, input: { omitted: OMITTED_INPUT(n) } } : null;
    },
    (b, t) =>
      t.role === 'assistant' && b.type === 'text' && b.text.length > 400
        ? { type: 'text', text: `${b.text.slice(0, 200)}… (${b.text.length - 200} chars omitted to fit the context)` }
        : null,
  ];
  for (const pass of passes)
    for (const t of older)
      for (let i = 0; i < t.content.length; i++) {
        if (size() <= budget) return toWire(out);
        const r = pass(t.content[i]!, t);
        if (r) t.content[i] = r;
      }
  return toWire(out);
}


/**
 * The seqs after which the transcript may be cut (rule H3, #496): no tool_use at or before it is answered after it, and
 * none is left unanswered. A summary's pointer, /compact, /clear and pickCut cut only there; a cut anywhere else leaves
 * a tool_result without its call in the view (#451) or a call without its result.
 */
export function safePoints(messages: Msg[]): Set<number> {
  const open = new Set<string>();
  const safe = new Set<number>();
  for (const m of [...messages].sort((a, b) => a.seq - b.seq)) {
    for (const b of m.content) {
      if (b.type === 'tool_use') open.add(b.id);
      if (b.type === 'tool_result') open.delete(b.tool_use_id);
    }
    if (!open.size) safe.add(m.seq);
  }
  return safe;
}

/** The latest safe point at or before `seq` (safePoints), or null when there is none. */
export function safeCut(messages: Msg[], seq: number): number | null {
  let best: number | null = null;
  for (const s of safePoints(messages)) if (s <= seq && (best == null || s > best)) best = s;
  return best;
}

/** The tool calls of a transcript that have no result yet (a stop, a restart): the runner answers them before a cut. */
export function danglingUses(messages: Msg[]): string[] {
  const answered = new Set<string>();
  const uses: string[] = [];
  for (const m of messages)
    for (const b of m.content) {
      if (b.type === 'tool_use') uses.push(b.id);
      if (b.type === 'tool_result') answered.add(b.tool_use_id);
    }
  return uses.filter((id) => !answered.has(id));
}
