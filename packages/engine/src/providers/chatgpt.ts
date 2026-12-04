import type { ContentBlock, ImageBlock } from '@atlas/shared';
import { imageLine } from '../images.ts';
import { CHATGPT_USAGE_URL } from '@atlas/shared';
import { ModelError, watchdog, OUTPUT_LIMIT, toolInput, type ModelRequest, type ModelResponse, type OnDelta, type Provider } from './types.ts';
import { PlanLimitError } from '../plan-accounts.ts';

/** Atlas's tools go to the model as one namespace (ChatGPT plan usage accepts function tools only inside one). */
export const NAMESPACE = 'atlas';

type InputPart = { type: 'input_text'; text: string } | { type: 'input_image'; image_url: string; detail: 'auto' };
type InputItem =
  | { role: 'user'; content: InputPart[] }
  | { role: 'assistant'; content: { type: 'output_text'; text: string }[] }
  | { type: 'function_call'; call_id: string; name: string; namespace: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string | InputPart[] };

/** A picture as a Responses input part (data URL); one without bytes goes as its text line. */
const imagePart = (b: ImageBlock): InputPart =>
  b.data ? { type: 'input_image', image_url: `data:${b.media_type};base64,${b.data}`, detail: 'auto' } : { type: 'input_text', text: imageLine(b) };

/**
 * Anthropic-shaped transcript → Responses API input items. The system prompt goes in `instructions` (system message
 * items are rejected on this route); thinking blocks are not sent (store: false keeps no reasoning server-side).
 */
export function toResponsesInput(req: ModelRequest): InputItem[] {
  const out: InputItem[] = [];
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const text = m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      if (text) out.push({ role: 'assistant', content: [{ type: 'output_text', text }] });
      for (const b of m.content)
        if (b.type === 'tool_use')
          out.push({ type: 'function_call', call_id: b.id, name: b.name, namespace: NAMESPACE, arguments: JSON.stringify(b.input ?? {}) });
    } else {
      // A tool's pictures ride in its output (the route takes an input_text/input_image array there, checked 18 Nov 2026).
      for (const b of m.content)
        if (b.type === 'tool_result')
          out.push({
            type: 'function_call_output',
            call_id: b.tool_use_id,
            output: b.images?.length ? [{ type: 'input_text', text: b.content }, ...b.images.map(imagePart)] : b.content,
          });
      // The user's text and pictures, in order; consecutive texts joined as before.
      const parts: InputPart[] = [];
      for (const b of m.content) {
        if (b.type === 'text') {
          const last = parts.at(-1);
          if (last?.type === 'input_text') last.text += '\n\n' + b.text;
          else parts.push({ type: 'input_text', text: b.text });
        } else if (b.type === 'image') parts.push(imagePart(b));
      }
      if (parts.length) out.push({ role: 'user', content: parts });
    }
  }
  return out;
}

/** The request body. Only fields this route accepts: store false, stream true, no max_output_tokens/temperature. */
export function responsesBody(req: ModelRequest): Record<string, unknown> {
  return {
    model: req.model,
    instructions: req.system,
    input: toResponsesInput(req),
    ...(req.tools.length
      ? {
          tools: [
            {
              type: 'namespace',
              name: NAMESPACE,
              description: 'Atlas tools: files and shell in the agent workspace, tasks, artifacts, team.',
              tools: req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema })),
            },
          ],
        }
      : {}),
    ...(req.effort ? { reasoning: { effort: req.effort } } : {}),
    store: false,
    stream: true,
  };
}

/** What a call needs from the signed-in account (chatgpt.ts): a fresh token, and hooks for errors OpenAI defines. */
export interface PlanAccess {
  /** A valid access token (refreshed when near expiry); throws a ModelError when signed out or not allowed. */
  token(): Promise<string>;
  /** The token was refused: the sign-in must be done again. */
  signedOut(reason: string): void;
  /** Sees every response's headers (plan usage windows, when OpenAI sends them). */
  onHeaders?(h: Headers): void;
  now?(): number;
}

const LIMIT = `ChatGPT plan usage limit reached (your plan's or Atlas's own app limit). Review it at ${CHATGPT_USAGE_URL}.`;

/** When a usage limit ends, if OpenAI says: resets_at / resets_in_seconds in the error, or a retry-after header. */
export function limitUntil(err: { resets_at?: unknown; resets_in_seconds?: unknown } | undefined, h: Headers | null, now: number): number | null {
  const at = Number(err?.resets_at);
  if (at > 0) return at < 1e12 ? at * 1000 : at;
  const inS = Number(err?.resets_in_seconds);
  if (inS > 0) return now + inS * 1000;
  const retry = Number(h?.get('retry-after'));
  if (retry > 0) return now + retry * 1000;
  return null;
}

/** One error code → what the user reads on the card, whether it may clear by itself, and its side effect. */
function planError(code: string | undefined, status: number, message: string, access: PlanAccess, until: number | null = null): ModelError {
  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
    case 'usage_limit_reached':
      return new PlanLimitError(LIMIT, until);
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return new ModelError(`ChatGPT plan: usage could not be checked right now (${code}); try again later`, true);
    case 'subscription_sharing_user_not_eligible':
      return new ModelError('ChatGPT plan usage is not available for this account or workspace (subscription_sharing_user_not_eligible)');
    case 'subscription_sharing_invalid_user':
      access.signedOut('ChatGPT refused the sign-in (subscription_sharing_invalid_user)');
      return new ModelError('ChatGPT refused the sign-in: sign in again in Settings → Subscriptions');
    case 'subscription_sharing_unsupported_capability':
      return new ModelError(`ChatGPT plan: unsupported request part (${message})`);
  }
  if (status === 401) {
    access.signedOut(`ChatGPT refused the access token (HTTP 401: ${message})`);
    return new ModelError(`ChatGPT refused the access token (HTTP 401: ${message}): sign in again in Settings → Subscriptions`);
  }
  return new ModelError(`ChatGPT plan: HTTP ${status}${code ? ` ${code}` : ''}: ${message}`, status === 429 || status >= 500);
}

/** OpenAI models on the user's ChatGPT plan: POST /v1/responses with the OAuth access token (design §5). */
export class ChatGptProvider implements Provider {
  constructor(
    private access: PlanAccess,
    private apiBase = 'https://api.openai.com/v1',
    private fetchFn: typeof fetch = fetch,
  ) {}

  async complete(req: ModelRequest, onText: OnDelta, outer: AbortSignal): Promise<ModelResponse> {
    // Rule W1 (#496): a response silent for STREAM_IDLE_MS fails as transient (it is retried), never waits for ever.
    const wd = watchdog(outer, req.idleMs, 'ChatGPT');
    try {
      return await this.send(req, onText, wd.signal, wd.kick);
    } catch (e) {
      throw wd.idle() ?? e;
    } finally {
      wd.done();
    }
  }

  private async send(req: ModelRequest, onText: OnDelta, signal: AbortSignal, kick: () => void): Promise<ModelResponse> {
    const token = await this.access.token();
    let res: Response;
    try {
      res = await this.fetchFn(this.apiBase + '/responses', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${token}` },
        body: JSON.stringify(responsesBody(req)),
      });
    } catch (e) {
      if (signal.aborted) throw e;
      const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : String(e);
      throw new ModelError(`ChatGPT is not reachable: ${cause}`, true);
    }
    this.access.onHeaders?.(res.headers);
    const now = this.access.now?.() ?? Date.now();
    if (!res.ok || !res.body) {
      // Admission errors may be {detail} instead of the API's {error: {code, message}}.
      const raw = await res.text();
      let code: string | undefined;
      let message = raw.slice(0, 400);
      let until: number | null = limitUntil(undefined, res.headers, now);
      try {
        const j = JSON.parse(raw) as { error?: { code?: string; type?: string; message?: string; param?: string; resets_at?: unknown; resets_in_seconds?: unknown }; detail?: unknown };
        if (j.error) {
          code = j.error.code ?? j.error.type ?? undefined;
          until = limitUntil(j.error, res.headers, now);
          message = [j.error.message, j.error.param && `param ${j.error.param}`].filter(Boolean).join(', ') || message;
        } else if (j.detail) message = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail);
      } catch {
        // not JSON: keep the raw text
      }
      const rid = res.headers.get('x-request-id');
      throw planError(code, res.status, message + (rid ? ` (request ${rid})` : ''), this.access, until);
    }

    let text = '';
    const calls: { id: string; name: string; args: string }[] = [];
    const usage = { input: 0, output: 0, cached: 0 };
    let done: 'completed' | 'incomplete' | null = null;
    let incomplete = '';
    const decoder = new TextDecoder();
    let buf = '';
    const handle = (ev: {
      type?: string;
      delta?: string;
      item?: { type?: string; call_id?: string; name?: string; arguments?: string };
      response?: { usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } }; error?: { code?: string; message?: string; resets_at?: unknown; resets_in_seconds?: unknown }; incomplete_details?: { reason?: string } };
      code?: string;
      message?: string;
    }) => {
      switch (ev.type) {
        case 'response.output_text.delta':
          if (ev.delta) {
            text += ev.delta;
            onText(ev.delta, 'text');
          }
          break;
        case 'response.output_item.done':
          if (ev.item?.type === 'function_call') calls.push({ id: ev.item.call_id ?? '', name: ev.item.name ?? '', args: ev.item.arguments ?? '' });
          break;
        case 'response.completed':
        case 'response.incomplete':
          usage.input = ev.response?.usage?.input_tokens ?? 0;
          usage.output = ev.response?.usage?.output_tokens ?? 0;
          usage.cached = ev.response?.usage?.input_tokens_details?.cached_tokens ?? 0;
          done = ev.type === 'response.completed' ? 'completed' : 'incomplete';
          incomplete = ev.response?.incomplete_details?.reason ?? '';
          break;
        case 'response.failed': {
          const err = ev.response?.error;
          throw planError(err?.code, 200, err?.message ?? 'response failed', this.access, limitUntil(err, null, now));
        }
        case 'error':
          throw planError(ev.code, 200, ev.message ?? 'stream error', this.access);
      }
    };
    for await (const chunk of res.body) {
      kick();
      buf += decoder.decode(chunk as Uint8Array, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        handle(JSON.parse(data));
      }
    }
    // Success is only a completed response; a stream that just stops is an error, not an answer.
    if (!done) throw new ModelError('ChatGPT: the response stream ended before it completed', true);

    const content: ContentBlock[] = [];
    if (text) content.push({ type: 'text', text });
    for (const c of calls) {
      content.push({ type: 'tool_use', id: c.id, name: c.name, input: toolInput(c.args) });
    }
    // Cut at the output limit: say so even with tool calls, the last one's arguments are cut short (#274).
    const stopReason =
      done === 'incomplete' && incomplete === 'max_output_tokens' ? OUTPUT_LIMIT : calls.length ? 'tool_use' : done === 'incomplete' ? `incomplete: ${incomplete || 'unknown'}` : 'end_turn';
    return { content, stopReason, usage };
  }
}
