import Anthropic from '@anthropic-ai/sdk';
import type { ContentBlock, ImageBlock } from '@atlas/shared';
import { hasImage, imageLine } from '../images.ts';
import { resultText, searchedText } from '../context.ts';
import { ModelError, watchdog, toolInput, type ModelRequest, type ModelResponse, type OnDelta, type Provider } from './types.ts';

/** An Anthropic HTTP error with what account failover needs (status, the response headers). */
export class AnthropicError extends ModelError {
  constructor(
    message: string,
    transient: boolean,
    readonly status: number | undefined,
    readonly headers: Headers | null,
  ) {
    super(message, transient);
  }
}

export interface AnthropicOptions {
  baseURL?: string;
  /** SDK retries (accounts set 0 so failover to the next account is immediate). */
  maxRetries?: number;
  /** Sees every response's headers (rate limits). */
  onHeaders?: (h: Headers) => void;
  /** OAuth access token (Claude plan, claude-plan.ts): sent as `Authorization: Bearer`, no API key. */
  authToken?: string;
  /** Extra headers on every request (only the ones Anthropic's approval names). */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  systemPrefix?: string;
  /** Offer Anthropic's web search when asked (req.webSearch). Default: only against api.anthropic.com, not a proxy or another server. */
  webSearch?: boolean;
  /**
   * The account this provider calls as (#173), stamped on the web search results it gets back. Anthropic encrypts a
   * result's pages for the account that ran the search: only results with this origin replay verbatim (searchesFor).
   */
  origin?: string;
}

export class AnthropicProvider implements Provider {
  private client: Anthropic;
  private systemPrefix: string | undefined;
  private webSearch: boolean;
  private origin: string | undefined;
  constructor(apiKey: string | null, opts: AnthropicOptions | string = {}) {
    const o = typeof opts === 'string' ? { baseURL: opts } : opts;
    this.systemPrefix = o.systemPrefix;
    this.webSearch = o.webSearch ?? isAnthropicApi(o.baseURL);
    this.origin = o.origin;
    const onHeaders = o.onHeaders;
    const f = o.fetch ?? fetch;
    this.client = new Anthropic({
      apiKey,
      authToken: o.authToken ?? null,
      baseURL: o.baseURL,
      maxRetries: o.maxRetries ?? 2,
      defaultHeaders: { ...(apiKey && !o.authToken ? { 'x-api-key': apiKey, authorization: null } : {}), ...o.headers },
      fetch:
        onHeaders || o.fetch
          ? async (url: RequestInfo | URL, init?: RequestInit) => {
              const res = await f(url, init);
              onHeaders?.(res.headers);
              return res;
            }
          : undefined,
    });
  }

  /** The history as this provider sends it: web searches for its account (searchesFor), pictures in Anthropic's shape. */
  private wire(messages: ModelRequest['messages']): ModelRequest['messages'] {
    return anthropicMessages(searchesFor(messages, this.origin));
  }

  async complete(req: ModelRequest, onText: OnDelta, outer: AbortSignal): Promise<ModelResponse> {
    const wd = watchdog(outer, req.idleMs, 'Anthropic');
    const signal = wd.signal;
    try {
      // The raw event stream, accumulated here (not the SDK's MessageStream): the SDK parses a tool call's arguments
      // itself and throws on invalid JSON, failing the whole turn; toolInput keeps them for the model to resend.
      const stream = await this.client.messages.create(
        {
          stream: true,
          model: req.model,
          max_tokens: req.maxTokens,
          // Stable prefix is cached (design §5).
          system: [...(this.systemPrefix ? [{ type: 'text' as const, text: this.systemPrefix }] : []), ...systemBlocks(req)],
          // The history too: breakpoints at its end (withCacheBreakpoints).
          messages: (req.cache ? withCacheBreakpoints(this.wire(req.messages), req.cache.tail) : this.wire(req.messages)) as Anthropic.MessageParam[],
          tools: [...(req.tools as Anthropic.ToolUnion[]), ...(req.webSearch && this.webSearch ? [WEB_SEARCH] : [])],
          ...(req.effort ? { output_config: { effort: req.effort } } : {}),
          // Newer models think adaptively but omit the thinking text by default: ask for the summary so the user sees it.
          ...(adaptiveThinking(req.model) ? { thinking: { type: 'adaptive' as const, display: 'summarized' as const } } : {}),
        },
        { signal },
      );
      // Blocks by index; tool calls carry their streamed arguments until the end.
      const blocks: (ContentBlock & { json?: string })[] = [];
      let usage: Anthropic.Usage | null = null;
      let stopReason: string | null = null;
      let stopped = false;
      for await (const ev of stream) {
        wd.kick();
        if (ev.type === 'message_start') usage = { ...ev.message.usage };
        else if (ev.type === 'content_block_start') {
          const b = ev.content_block;
          if (b.type === 'text') blocks[ev.index] = { type: 'text', text: b.text };
          else if (b.type === 'thinking') blocks[ev.index] = { type: 'thinking', thinking: b.thinking, signature: b.signature };
          else if (b.type === 'redacted_thinking') blocks[ev.index] = { type: 'redacted_thinking', data: b.data };
          else if (b.type === 'tool_use') blocks[ev.index] = { type: 'tool_use', id: b.id, name: b.name, input: {}, json: '' };
          // Web search runs at Anthropic: kept verbatim so it replays (encrypted_content included) and shows in the UI.
          else if (b.type === 'server_tool_use') blocks[ev.index] = { type: 'server_tool_use', id: b.id, name: b.name, input: {}, json: '' };
          else if (b.type === 'web_search_tool_result')
            blocks[ev.index] = { type: 'web_search_tool_result', tool_use_id: b.tool_use_id, content: b.content, ...(this.origin ? { origin: this.origin } : {}) };
          else throw new ModelError(`Anthropic returned an unsupported block type: ${b.type}`);
        } else if (ev.type === 'content_block_delta') {
          const b = blocks[ev.index];
          const d = ev.delta;
          if (!b) throw new ModelError(`Anthropic streamed a delta for an unknown block ${ev.index}`, true);
          if (d.type === 'text_delta' && b.type === 'text') {
            b.text += d.text;
            onText(d.text, 'text');
          } else if (d.type === 'thinking_delta' && b.type === 'thinking') {
            b.thinking += d.thinking;
            onText(d.thinking, 'thinking');
          }
          else if (d.type === 'signature_delta' && b.type === 'thinking') b.signature = d.signature;
          else if (d.type === 'input_json_delta' && b.json !== undefined) b.json += d.partial_json;
          // citations_delta: citations aren't kept (as before).
        } else if (ev.type === 'message_delta') {
          stopReason = ev.delta.stop_reason ?? stopReason;
          if (usage) {
            usage.output_tokens = ev.usage.output_tokens;
            if (ev.usage.input_tokens != null) usage.input_tokens = ev.usage.input_tokens;
            if (ev.usage.cache_read_input_tokens != null) usage.cache_read_input_tokens = ev.usage.cache_read_input_tokens;
            if (ev.usage.cache_creation_input_tokens != null) usage.cache_creation_input_tokens = ev.usage.cache_creation_input_tokens;
          }
        } else if (ev.type === 'message_stop') stopped = true;
      }
      if (!usage || !stopped) throw new ModelError('Anthropic: the response stream ended before it completed', true);
      const content: ContentBlock[] = blocks.filter(Boolean).map(({ json, ...b }) =>
        json !== undefined && (b.type === 'tool_use' || b.type === 'server_tool_use') ? { ...b, input: toolInput(json) } : b,
      );
      return {
        content,
        stopReason: stopReason ?? 'unknown',
        usage: {
          input: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
          output: usage.output_tokens,
          cached: usage.cache_read_input_tokens ?? 0,
          cacheWrite: usage.cache_creation_input_tokens ?? 0,
        },
      };
    } catch (e) {
      const idle = wd.idle();
      if (idle) throw idle;
      if (outer.aborted) throw e;
      if (e instanceof Anthropic.APIError) {
        const transient = e.status === undefined || e.status === 429 || e.status >= 500;
        const headers = e.headers instanceof Headers ? e.headers : e.headers ? new Headers(e.headers as Record<string, string>) : null;
        throw new AnthropicError(`Anthropic API error ${e.status ?? '(no response)'}: ${e.message}`, transient, e.status, headers);
      }
      throw e;
    } finally {
      wd.done();
    }
  }
}

/**
 * Web search results as one account may send them (#173). Anthropic encrypts a result's pages (encrypted_content) for
 * the account that ran the search and refuses them from another one: 400 « Invalid encrypted_content in search_result
 * block », on every retry (paris's main chat after the failover to a second Claude plan). A result from `origin` goes
 * exactly as stored, minus Atlas's origin field; one from another account, or stored before origins existed, becomes its
 * line of text together with its request (never cut, never re-typed). pairServerTools has already put each result in
 * its request's message. Returns the input itself when it holds no result.
 */
export function searchesFor(messages: ModelRequest['messages'], origin: string | undefined): ModelRequest['messages'] {
  const isResult = (b: ContentBlock) => b.type === 'web_search_tool_result';
  if (!messages.some((m) => m.content.some(isResult))) return messages;
  return messages.map((m) => {
    if (!m.content.some(isResult)) return m;
    const foreign = new Set(m.content.flatMap((b) => (b.type === 'web_search_tool_result' && (!origin || b.origin !== origin) ? [b.tool_use_id] : [])));
    const content = m.content.map((b): ContentBlock => {
      if (b.type === 'server_tool_use' && foreign.has(b.id)) return searchedText(b);
      if (b.type !== 'web_search_tool_result') return b;
      if (foreign.has(b.tool_use_id)) return resultText(b);
      const { origin: _, ...sent } = b;
      return sent;
    });
    return { role: m.role, content };
  });
}

/**
 * Pictures in Anthropic's shape (#103): an image block becomes a base64 source; a tool result with pictures gets a
 * content array (its text, then the images). A picture without bytes (not prepared by withPictures) goes as its text line.
 */
export function anthropicMessages(messages: ModelRequest['messages']): ModelRequest['messages'] {
  const image = (b: ImageBlock) =>
    b.data ? { type: 'image', source: { type: 'base64', media_type: b.media_type, data: b.data } } : { type: 'text', text: imageLine(b) };
  return messages.map((m) => {
    if (!m.content.some(hasImage)) return m;
    const content = m.content.map((b) => {
      if (b.type === 'image') return image(b);
      if (b.type === 'tool_result' && b.images?.length) {
        const { images, ...rest } = b;
        return { ...rest, content: [{ type: 'text', text: b.content }, ...images.map(image)] };
      }
      return b;
    });
    return { role: m.role, content: content as ContentBlock[] };
  });
}

function isAnthropicApi(baseURL: string | undefined): boolean {
  if (!baseURL) return true;
  try {
    return new URL(baseURL).hostname === 'api.anthropic.com';
  } catch {
    return false;
  }
}

/**
 * Every breakpoint lives an hour (#376): an agent often waits more than 5 minutes between turns (the user answers
 * later, a task waits), and with the default 5-minute life the next turn paid the whole history again. A 1-hour write
 * costs 2x the input price (5 minutes: 1.25x), a read 0.1x either way.
 */
export const CACHE_CONTROL = { type: 'ephemeral', ttl: '1h' } as const;

/** Anthropic's server-side web search (API key and Claude plan): runs at Anthropic, results come back in the answer. */
export const WEB_SEARCH = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 } as const;

/**
 * The system prompt as blocks. Cached turns: the stable prefix carries a breakpoint, the volatile tail (memory, card,
 * date) follows it unmarked, so a memory edit or a card change re-reads the prefix from the cache. One-shot calls: one
 * plain block.
 */
export function systemBlocks(req: Pick<ModelRequest, 'system' | 'cache'>): Anthropic.TextBlockParam[] {
  const stable = req.system.slice(0, req.cache?.systemStable ?? 0);
  const tail = req.system.slice(stable.length);
  if (!req.cache || !stable.trim()) return [{ type: 'text', text: req.system }];
  return [
    { type: 'text', text: stable, cache_control: CACHE_CONTROL },
    ...(tail.trim() ? [{ type: 'text' as const, text: tail }] : []),
  ];
}

/**
 * Prompt caching for the history (design §5): the view is append-only between calls, so marking its end lets the next
 * call read everything up to here from the cache (~10% of the input price, and much less of a plan's limits) instead of
 * paying the whole transcript again on every tool round. Two breakpoints: the last user message (written now, hit next
 * call) and the user message before it (where the previous call wrote, so this call hits it exactly even when the
 * new turn has more blocks than the API's 20-block lookback). With the system one, 3 of the 4 allowed. Returns copies:
 * the caller's messages are never touched. Only user messages are marked: their blocks are text or tool_result, never
 * thinking (which can't carry cache_control). The last `tail` messages get none (the summary call's instruction: the
 * marks stay on the view's own messages, where the turns wrote and read).
 */
export function withCacheBreakpoints(messages: ModelRequest['messages'], tail = 0): unknown[] {
  const out: unknown[] = messages.map((m) => m);
  let marked = 0;
  for (let i = messages.length - 1 - tail; i >= 0 && marked < 2; i--) {
    const m = messages[i]!;
    if (m.role !== 'user' || m.content.length === 0) continue;
    const last = m.content.at(-1)!;
    if (last.type === 'text' && !last.text) continue; // empty text blocks can't be cached
    out[i] = { role: m.role, content: [...m.content.slice(0, -1), { ...last, cache_control: CACHE_CONTROL }] };
    marked++;
  }
  return out;
}

/**
 * Models that take `thinking: { type: 'adaptive' }`: Claude 4.6 and later, any family (claude-<family>-<major>[-<minor>]).
 * Older or unrecognised names get no thinking parameter, as before (sending it to them is a 400).
 */
export function adaptiveThinking(model: string): boolean {
  const m = /claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model);
  if (!m) return false;
  const major = Number(m[1]), minor = Number(m[2] ?? 0);
  return major > 4 || (major === 4 && minor >= 6);
}
