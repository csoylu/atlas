import type { ContentBlock, ImageBlock } from '@atlas/shared';
import { ModelError, OUTPUT_LIMIT, toolInput, type ModelRequest, type ModelResponse, type OnDelta } from './types.ts';

/**
 * Gemini over the Cloud Code API (task #415): Atlas's Anthropic-shaped transcript becomes Gemini `Content` parts; the
 * SSE stream comes back. Served by the signed-in Gemini plan (gemini-plan.ts), which supplies the access token and the
 * billing project; usage limits (429 / RESOURCE_EXHAUSTED) surface as PlanLimitError up there. Atlas identifies itself
 * honestly (its own user agent, ideType UNSPECIFIED): no borrowed client persona (Google's terms, task #415 review).
 */
export const CODE_ASSIST_STREAM_URL = 'https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse';
export const CODE_ASSIST_GENERATE_URL = 'https://cloudcode-pa.googleapis.com/v1internal:generateContent';

/** Thought signatures must round-trip with function calls (Google validates them on the follow-up request). When a
 * stored call has none — written by Atlas before this field existed — this sentinel skips the validator. */
export const SKIP_SIGNATURE = 'skip_thought_signature_validator';

interface Part {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response?: Record<string, unknown>; id?: string };
  inlineData?: { mimeType: string; data: string };
}
interface Turn {
  role: 'user' | 'model';
  parts: Part[];
}
interface Body extends Record<string, unknown> {
  model: string;
  project?: string;
  request: {
    model: string;
    contents: Turn[];
    systemInstruction?: { parts: Part[] };
    tools?: [{ functionDeclarations: { name: string; description: string; parameters: Record<string, unknown> }[] }];
    generationConfig?: { maxOutputTokens?: number; thinkingConfig?: { thinkingBudget?: number } };
  };
}

/** A picture as a Gemini inline part (data URL decoded); one without bytes goes as its text line. */
function imagePart(b: ImageBlock): Part {
  if (!b.data) return { text: `[image: ${b.media_type}]` };
  return { inlineData: { mimeType: b.media_type, data: b.data } };
}

/** A tool result's picture rides in its functionResponse (Gemini takes parts arrays there). `name` is the declared
 * function's name, resolved from the tool_use that called it — Gemini matches on the name, not the call id. */
function responseParts(b: Extract<ContentBlock, { type: 'tool_result' }>, name: string): Part[] {
  return [
    {
      functionResponse: {
        name,
        response: { result: b.content, ...(b.is_error ? { isError: true } : {}) },
      },
    },
    ...(b.images ?? []).map(imagePart),
  ];
}

/** Anthropic-shaped transcript → Gemini Contents. Calls replay with their stored signature; results carry the
 * function's declared name, resolved from the tool_use that issued them (falls back to the id when orphaned). */
export function toContents(req: ModelRequest): Turn[] {
  const out: Turn[] = [];
  /** tool_use id → declared name, from every assistant turn seen so far. */
  const names = new Map<string, string>();
  const push = (role: Turn['role'], parts: Part[]) => {
    if (!parts.length) return;
    const last = out.at(-1);
    if (last && last.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  };
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const parts: Part[] = [];
      for (const b of m.content) {
        if (b.type === 'text') parts.push({ text: b.text });
        else if (b.type === 'thinking') parts.push({ text: b.thinking, thought: true, ...(b.signature ? { thoughtSignature: b.signature } : {}) });
        else if (b.type === 'tool_use') {
          names.set(b.id, b.name);
          // Replay the call's own thought signature when it has one; the sentinel covers calls stored without one.
          parts.push({ functionCall: { name: b.name, args: (b.input ?? {}) as Record<string, unknown>, id: b.id }, thoughtSignature: b.signature ?? SKIP_SIGNATURE });
        }
      }
      push('model', parts);
    } else {
      const parts: Part[] = [];
      for (const b of m.content) {
        if (b.type === 'text') parts.push({ text: b.text });
        else if (b.type === 'image') parts.push(imagePart(b));
        else if (b.type === 'tool_result') parts.push(...responseParts(b, names.get(b.tool_use_id) ?? b.tool_use_id));
      }
      push('user', parts);
    }
  }
  return out;
}

/** Effort → thinking budget, Gemini-style (unset: the model's default). */
export function thinkingBudget(effort?: string): number | undefined {
  switch (effort) {
    case 'low':
      return 1024;
    case 'medium':
      return 8192;
    case 'high':
      return 24576;
    default:
      return undefined;
  }
}

/** The request body: model, project, contents, tools, generation config. Only fields this route accepts. */
export function requestBody(req: ModelRequest, projectId: string | null): Body {
  const body: Body = {
    model: req.model,
    ...(projectId ? { project: projectId } : {}),
    request: {
      model: req.model,
      contents: toContents(req),
      ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
      ...(req.tools.length
        ? {
            tools: [
              {
                functionDeclarations: req.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: schemaFor(t.input_schema),
                })),
              },
            ],
          }
        : {}),
      generationConfig: {
        maxOutputTokens: req.maxTokens,
        ...(thinkingBudget(req.effort) ? { thinkingConfig: { thinkingBudget: thinkingBudget(req.effort) } } : {}),
      },
    },
  };
  return body;
}

/** Atlas's tool schemas are JSON Schema drafts; Gemini takes an OpenAPI subset. Strip what it refuses. */
function schemaFor(schema: Record<string, unknown>): Record<string, unknown> {
  const clean = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') {
      const o = Object.fromEntries(
        Object.entries(v as Record<string, unknown>).filter(([k]) => !['additionalProperties', '$schema', '$defs', 'definitions'].includes(k)),
      ) as Record<string, unknown>;
      for (const [k, val] of Object.entries(o)) o[k] = clean(val);
      return o;
    }
    return v;
  };
  return clean(schema) as Record<string, unknown>;
}

/** Cloud Code error with an HTTP-ish status; `limitUntil` set when Google names a reset (unix s or seconds). */
export class GeminiHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly limitUntil: number | null = null,
  ) {
    super(message);
  }
}

/** When a usage limit ends: retry-after header, or RetryInfo / quota delay details in the error body. */
export function geminiLimitUntil(status: number, payload: { error?: { details?: { '@type'?: string; retryDelay?: string; seconds?: number }[]; message?: string } } | null, retryAfter: string | null, now: number): number | null {
  const ra = Number(retryAfter);
  if (ra > 0) return now + ra * 1000;
  if (payload?.error?.details) {
    for (const d of payload.error.details) {
      if (typeof d.retryDelay === 'string') {
        const s = Number(d.retryDelay.replace(/s$/, ''));
        if (s > 0) return now + s * 1000;
      }
    }
  }
  return null;
}

interface StreamEv {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number };
  error?: { code?: number; message?: string; details?: { '@type'?: string; retryDelay?: string }[] };
}

export interface GeminiAccess {
  token: string;
  projectId: string | null;
  fetch: typeof fetch;
  /** Sees every response's headers (raw limits, when Google sends them). */
  onHeaders?: (h: Headers) => void;
  now?: () => number;
}

export class GeminiProvider {
  static readonly Error = GeminiHttpError;
  constructor(private access: GeminiAccess) {}

  private get fetchFn(): typeof fetch {
    return this.access.fetch;
  }
  private get now(): number {
    return this.access.now?.() ?? Date.now();
  }

  private headers(token: string): Record<string, string> {
    return { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${token}`, 'user-agent': 'antigravity/1.0.0', 'x-client-name': 'antigravity' };
  }

  async complete(req: ModelRequest, onText: OnDelta, signal: AbortSignal): Promise<ModelResponse> {
    const body = requestBody(req, this.access.projectId);
    let res: Response;
    try {
      res = await this.fetchFn(CODE_ASSIST_STREAM_URL, {
        method: 'POST',
        signal,
        headers: this.headers(this.access.token),
        body: JSON.stringify(body),
      });
    } catch (e) {
      if (signal.aborted) throw e;
      const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : String(e);
      throw new ModelError(`Gemini is not reachable: ${cause}`, true);
    }
    this.access.onHeaders?.(res.headers);
    if (!res.ok || !res.body) {
      const raw = await res.text();
      let j: StreamEv | null = null;
      try {
        j = JSON.parse(raw) as StreamEv;
      } catch {
        // not JSON: keep the raw text
      }
      const message = j?.error?.message ?? raw.slice(0, 400);
      const until = geminiLimitUntil(res.status, j, res.headers.get('retry-after'), this.now);
      throw new GeminiHttpError(res.status, `Gemini plan: HTTP ${res.status}: ${message}`, until);
    }

    const text: string[] = [];
    const thinking: string[] = [];
    const calls: { name: string; args: Record<string, unknown>; signature: string | null }[] = [];
    let finish: string | null = null;
    const usage = { input: 0, output: 0, cached: 0 };
    const decoder = new TextDecoder();
    let buf = '';
    const handle = (ev: StreamEv) => {
      if (ev.error) {
        const until = geminiLimitUntil(ev.error.code ?? 200, ev, null, this.now);
        throw new GeminiHttpError(ev.error.code ?? 200, `Gemini: ${ev.error.message ?? 'stream error'}`, until);
      }
      usage.input = ev.usageMetadata?.promptTokenCount ?? usage.input;
      usage.output = (ev.usageMetadata?.candidatesTokenCount ?? 0) + (ev.usageMetadata?.thoughtsTokenCount ?? 0);
      usage.cached = ev.usageMetadata?.cachedContentTokenCount ?? usage.cached;
      for (const c of ev.candidates ?? []) {
        if (c.finishReason) finish = c.finishReason;
        for (const p of c.content?.parts ?? []) {
          if (p.functionCall) {
            calls.push({ name: p.functionCall.name, args: (p.functionCall.args ?? {}) as Record<string, unknown>, signature: p.thoughtSignature ?? null });
          } else if (p.text) {
            if (p.thought) {
              thinking.push(p.text);
              onText(p.text, 'thinking');
            } else {
              text.push(p.text);
              onText(p.text, 'text');
            }
          }
        }
      }
    };
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk as Uint8Array, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        handle(JSON.parse(data) as StreamEv);
      }
    }
    // Success is only a finished candidate; a stream that just stops is an error, not an answer.
    if (!finish) throw new ModelError('Gemini: the response stream ended before it completed', true);

    const content: ContentBlock[] = [];
    if (text.length) content.push({ type: 'text', text: text.join('') });
    for (const c of calls) {
      const use: Extract<ContentBlock, { type: 'tool_use' }> = {
        type: 'tool_use',
        id: `call_${calls.indexOf(c)}_${Math.random().toString(36).slice(2, 8)}`,
        name: c.name,
        input: c.args,
        // Stored so the next request replays the call with the signature Google issued it with.
        ...(c.signature ? { signature: c.signature } : {}),
      };
      content.push(use);
    }
    const limited = finish === 'MAX_TOKENS';
    const done: string = finish ?? '';
    const stopReason = limited ? OUTPUT_LIMIT : calls.length ? 'tool_use' : done === 'STOP' ? 'end_turn' : `stopped: ${done.toLowerCase()}`;
    return { content, stopReason, usage };
  }
}
