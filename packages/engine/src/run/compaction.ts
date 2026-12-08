import type { Card, Model, TodoItem } from '@atlas/shared';
import { chatTitle, RENAME_AT } from '../kanban.ts';
import { ModelError, type ModelRequest, type Provider, type ToolSpec } from '../providers/types.ts';
import { compactBudget, COMPACT_TO, compactedView, degrade, estimateTokens, measuredSize, pickCut, pickPrune, PRUNE_MIN, PRUNE_TAIL, opening, renderForSummary, buildMessages, checkWire, pruneMessages, toWire, SUMMARY_GUIDE, SUMMARY_MAX_TOKENS, SUMMARY_ROOM, summaryAsk, type Reading } from '../context.ts';
import type { Message } from '@atlas/shared';
import type { Agents } from '../agents.ts';
import type { Db } from '../store/db.ts';
import type { Kanban } from '../kanban.ts';
import type { Models } from '../models.ts';
import type { RunnerOptions } from '../runner.ts';
import type { Prompts } from './prompt.ts';

type Msg = Message & { contextUpto?: number | null };
/** The seq of the last message of a transcript (0 if empty). */
export const upto = (transcript: { seq: number }[]) => transcript.at(-1)?.seq ?? 0;

/**
 * A turn's request without its messages, and how its view becomes the messages sent (pictures read from their files).
 * The summary call sends the same (#376), so the provider reads the turn's prefix from its cache.
 */
export interface TurnShape {
  system: { text: string; stable: number };
  tools: ToolSpec[];
  webSearch: boolean;
  effort?: ModelRequest['effort'];
  wire: (view: ModelRequest['messages']) => Promise<ModelRequest['messages']>;
  /** Tokens added to the view outside the transcript (the task's images). */
  extra: number;
}

const TITLE_SYSTEM = [
  'You name a chat between a person and an AI agent, for their chat history.',
  'Reply with only the title: 3 to 6 words, in the language of the conversation, saying what it is about.',
  'No quotes, no final period, no preamble.',
].join(' ');

/** The model's title, tidied: first line, no quotes / "Title:" / final period, at most 60 characters. */
export function cleanTitle(raw: string): string {
  const line = raw.trim().split('\n')[0]!.replace(/^(title|titre)\s*:\s*/i, '').replace(/^["'“«*`]+|["'”»*`.]+$/g, '').trim();
  return line ? chatTitle(line) : '';
}

const SUMMARY_SYSTEM = [
  "You compress an agent's working conversation so the agent can continue it with less context.",
  SUMMARY_GUIDE,
  'The name before each message is who wrote it.',
].join(' ');

/**
 * What the model sees of a long conversation (design §8; #496: moved as is from runner.ts, its cuts at safe points,
 * rule H3): pruning, the summary, the degraded view, the chat's title.
 */
export class Compaction {
  constructor(
    private db: Db,
    private kanban: Kanban,
    private agents: Agents,
    private models: Models,
    private opts: RunnerOptions,
    private prompts: Prompts,
    private contextStart: (cardId: string) => number,
  ) {}

  /**
   * The view sent to the model (design §8): summary + recent messages, the older ones pruned. Its size is the provider's
   * real count of the last turn plus an estimate of the messages since (chars/4 without a reading). Past its budget
   * (compactBudget: COMPACT_AT of the window, room kept for the answer): first old tool outputs are pruned (no model call), and only if that doesn't bring the view
   * under COMPACT_TO are the oldest messages folded into the conversation's summary with a call to the same model (a
   * few rounds at most, each leaving about half the budget free so it doesn't happen every turn). If that fails, the
   * view is degraded (old tool outputs first) and the summary is retried at the next turn. The stored transcript never
   * changes. `exact`: false for a degraded view (its real size must not count as the conversation's).
   */
  async contextFor(
    card: Card,
    /** The running agent: other agents' messages are labelled as theirs (#221). */
    self: string,
    transcript: Msg[],
    model: Model,
    provider: Provider,
    shape: TurnShape,
    signal: AbortSignal,
  ): Promise<{ view: ModelRequest['messages']; exact: boolean }> {
    const window = model.contextWindow;
    const overhead = estimateTokens(shape.system.text) + estimateTokens(shape.tools) + shape.extra;
    const budget = compactBudget(model);
    let conv = this.conversation(card);
    // Another agent's turns in this thread are shown as theirs, not as the running agent's own (#221); the thread's todo
    // list is its assignee's.
    const todos = !card.assignee || card.assignee === self ? conv.todos : null;
    const viewOf = (pruneUpto = conv.pruneUpto) => compactedView(transcript, conv.summary, conv.uptoSeq, pruneUpto, todos, self);
    let view = viewOf();
    // The provider's count of the last turn + the messages since; chars/4 only without a reading.
    let size = measuredSize(conv.reading, transcript) ?? overhead + estimateTokens(view);
    if (size <= budget) return { view, exact: true };

    // 1. Prune old tool outputs (no model call). It breaks the prompt cache, so only in a big step: if it reclaims
    // PRUNE_MIN of the window; the protected tail is PRUNE_TAIL, so it lands well under the threshold.
    const rest = conv.uptoSeq == null ? transcript : transcript.filter((m) => m.seq > conv.uptoSeq!);
    const pruneUpto = pickPrune(rest, Math.floor(window * PRUNE_TAIL));
    if (pruneUpto != null && pruneUpto > (conv.pruneUpto ?? 0)) {
      const pruned = viewOf(pruneUpto);
      const saved = estimateTokens(view) - estimateTokens(pruned);
      if (saved >= window * PRUNE_MIN) {
        this.db
          .prepare('UPDATE conversations SET prune_upto_seq = ?, last_input_tokens = NULL, last_input_upto = NULL, memory_snapshot = NULL WHERE id = ?')
          .run(pruneUpto, card.conversationId);
        this.kanban.event(card.id, 'pruned', { upto: pruneUpto, savedTokens: saved });
        conv = this.conversation(card);
        view = pruned;
        size -= saved;
        if (size <= window * COMPACT_TO) return { view, exact: true };
      }
    }

    // 2. Not enough: fold the oldest messages into the summary with a model call (at least once, more rounds while over).
    for (let round = 0; (round === 0 || size > budget) && round < 4; round++) {
      const rest = conv.uptoSeq == null ? transcript : transcript.filter((m) => m.seq > conv.uptoSeq!);
      const room = Math.floor(model.contextWindow * 0.5) - estimateTokens(conv.summary ?? '') - 1000;
      const cut = pickCut(rest, Math.floor((budget - overhead) / 2), room);
      if (cut == null) break;
      try {
        // The turn's own request + the instruction when it fits (read from the cache, #376), else the rendered text.
        const inView = size + SUMMARY_ROOM <= window ? { shape, view, kept: buildMessages(pruneMessages(rest.filter((m) => m.seq > cut), conv.pruneUpto), self) } : undefined;
        const summary = await this.summarize(model, provider, conv.summary, rest.filter((m) => m.seq <= cut), signal, card, { inView });
        this.db
          .prepare('UPDATE conversations SET summary = ?, summary_upto_seq = ?, last_input_tokens = NULL, last_input_upto = NULL, memory_snapshot = NULL WHERE id = ?')
          .run(summary, cut, card.conversationId);
        this.kanban.event(card.id, 'compacted', { upto: cut, summaryChars: summary.length });
      } catch (e) {
        signal.throwIfAborted();
        const error = e instanceof Error ? e.message : String(e);
        console.warn(`summary of ${card.id} failed; old tool outputs are left out of the view instead`, error);
        this.kanban.event(card.id, 'compaction_failed', { error });
        break;
      }
      conv = this.conversation(card);
      view = viewOf();
      size = overhead + estimateTokens(view);
    }
    return size > budget ? { view: degrade(view, budget, overhead), exact: false } : { view, exact: true };
  }

  /**
   * The conversation's compaction state. A summary or prune point from before the /clear point is ignored (a rewind
   * undone can bring back a clear that is later than the summary).
   */
  conversation(card: Card): { summary: string | null; uptoSeq: number | null; pruneUpto: number | null; reading: Reading | null; todos: TodoItem[] | null } {
    const id = card.conversationId;
    const start = this.contextStart(card.id);
    const r = this.db
      .prepare('SELECT summary, summary_upto_seq, prune_upto_seq, last_input_tokens, last_input_upto, todos FROM conversations WHERE id = ?')
      .get(id) as
      | { summary: string | null; summary_upto_seq: number | null; prune_upto_seq: number | null; last_input_tokens: number | null; last_input_upto: number | null; todos: string | null }
      | undefined;
    return {
      summary: r?.summary_upto_seq != null && r.summary_upto_seq > start ? (r.summary ?? null) : null,
      uptoSeq: r?.summary_upto_seq != null && r.summary_upto_seq > start ? r.summary_upto_seq : null,
      pruneUpto: r?.prune_upto_seq != null && r.prune_upto_seq > start ? r.prune_upto_seq : null,
      reading: r?.last_input_tokens != null && r.last_input_upto != null ? { tokens: r.last_input_tokens, upto: r.last_input_upto } : null,
      todos: r?.todos ? (JSON.parse(r.todos) as TodoItem[]) : null,
    };
  }

  /**
   * The user's RENAME_AT-th message in a direct chat: the chat's model writes a short title from the conversation so far,
   * in the background (the UI shows "naming" meanwhile). Once per chat; a failure keeps the first-message title.
   */
  nameChat(cardId: string): void {
    const card = this.kanban.get(cardId);
    if (card.board !== 'direct' || card.naming || this.kanban.lastEventAt(cardId, 'renamed')) return;
    const messages = this.kanban.messages(cardId);
    if (messages.filter((m) => m.author === 'user').length !== RENAME_AT) return;
    const text = messages
      .map((m) => ({ who: m.author === 'user' ? this.prompts.user().name : m.author, text: m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim() }))
      .filter((m) => m.text && m.who !== 'system')
      .map((m) => `${m.who}: ${m.text.length > 1500 ? m.text.slice(0, 1500) + '…' : m.text}`)
      .join('\n\n');
    this.kanban.setNaming(cardId, true);
    void (async () => {
      const { model, provider } = this.models.provider(this.kanban.modelOf(card) ?? this.agents.get(card.assignee ?? '').modelId);
      const res = await provider.complete(
        {
          model: model.name,
          maxTokens: Math.min(model.maxTokens, 1000),
          system: TITLE_SYSTEM,
          messages: [{ role: 'user', content: [{ type: 'text', text: `Conversation:\n\n${text}\n\nWrite the title.` }] }],
          tools: [],
        },
        () => {},
        AbortSignal.timeout(60_000),
      );
      this.opts.usage?.record({ model, agentId: card.assignee, cardId, conversationId: card.conversationId, kind: 'title', usage: res.usage, accountId: res.account });
      const title = cleanTitle(res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' '));
      if (title) this.kanban.renameChat(cardId, title);
    })()
      .catch((e: unknown) => console.error(`naming chat ${cardId} failed:`, e instanceof Error ? e.message : e))
      .finally(() => {
        try {
          this.kanban.setNaming(cardId, false);
        } catch {
          // deleted meanwhile
        }
      });
  }

  /**
   * Fold `messages` into the previous summary, with the agent's own model, in at most SUMMARY_MAX_TOKENS.
   * `inView` (#376): the call repeats the turn's request (same system, tools, view, web search and effort: the provider
   * reads it all from its cache) with one more user message, summaryAsk; `kept` = the view of the messages after the cut
   * (they stay). No tool_choice (a change of it voids the cached messages): a tool call in the answer is not run, only
   * its text is kept (no text: the one-shot call below instead). Without `inView`: a one-shot call on the rendered text of `messages` (a view too big to repeat).
   */
  async summarize(
    model: Model,
    provider: Provider,
    previous: string | null,
    messages: Msg[],
    signal: AbortSignal,
    card: Card,
    opts: { focus?: string; inView?: { shape: TurnShape; view: ModelRequest['messages']; kept: ModelRequest['messages'] } } = {},
  ): Promise<string> {
    const { focus, inView } = opts;
    const maxTokens = Math.min(model.maxTokens, SUMMARY_MAX_TOKENS);
    let req: ModelRequest;
    if (inView) {
      const { shape, view, kept } = inView;
      const ask = summaryAsk({ previous: !!previous, kept: kept.length, first: opening(kept[0]), ...(focus ? { focus } : {}) });
      req = {
        model: model.name,
        maxTokens,
        system: shape.system.text,
        // The ask after the view: a search still open in its last answer (pause_turn) goes as text (#395).
        messages: toWire([...(await shape.wire(view)), { role: 'user', content: [{ type: 'text', text: ask }] }]),
        tools: shape.tools,
        webSearch: shape.webSearch,
        cache: { systemStable: shape.system.stable, tail: 1 },
        ...(shape.effort ? { effort: shape.effort } : {}),
      };
    } else {
      const body =
        (previous ? `Summary so far:\n${previous}\n\nNext part of the conversation, to fold into it:\n\n` : 'Conversation:\n\n') +
        renderForSummary(messages) +
        (focus ? `\n\nThe user asked for this summary (/compact) with this focus: ${focus}` : '') +
        '\n\nWrite the updated summary.';
      req = { model: model.name, maxTokens, system: SUMMARY_SYSTEM, messages: [{ role: 'user', content: [{ type: 'text', text: body }] }], tools: [] };
    }
    // Rule H2: the summary call is checked like a turn.
    const unsendable = checkWire(req.messages);
    if (unsendable) throw new ModelError(`the summary request can't be sent: ${unsendable}`);
    const res = await provider.complete(req, () => {}, signal);
    this.opts.usage?.record({ model, agentId: card.assignee, cardId: card.id, conversationId: card.conversationId, kind: 'summary', usage: res.usage, accountId: res.account });
    const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
    // A model that called a tool instead of writing: once more as the one-shot call, which offers none.
    if (!text && inView && res.content.some((b) => b.type === 'tool_use')) return this.summarize(model, provider, previous, messages, signal, card, focus ? { focus } : {});
    if (!text) throw new ModelError(`model ${model.id} returned no summary text (stop: ${res.stopReason})`);
    return text;
  }

}
