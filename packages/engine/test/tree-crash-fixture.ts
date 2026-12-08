import { randomUUID } from 'node:crypto';
import type { ContentBlock } from '@atlas/shared';
import type { ModelRequest, ModelResponse, OnDelta, Provider } from '../src/providers/types.ts';

/** The sub-agent jobs the parent chat starts (tree-crash.test.ts, #542). */
export const JOBS = ['JOB-1', 'JOB-2'];
export const PARENT = 'TREE-PARENT';
export const CHILD_STEPS = 3;

/**
 * Deterministic chat tree: the parent starts one sub-agent per job (again only for a job no agent_run returned yet),
 * then answers each wake; a child runs CHILD_STEPS shell commands, then gives its result. Answers depend only on what
 * the chat holds, so a resumed run picks up where the kill left it.
 */
export class TreeProvider implements Provider {
  constructor(private marker: string) {}
  async complete(req: ModelRequest, onText: OnDelta, signal: AbortSignal): Promise<ModelResponse> {
    await new Promise((r) => setTimeout(r, 20));
    signal.throwIfAborted();
    const blocks = req.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: 'text' as const, text: m.content }]));
    const results = blocks.flatMap((b) => (b.type === 'tool_result' ? [String(b.content)] : []));
    const said = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    const first = JSON.stringify(req.messages[0]?.content ?? '');
    const reply = (content: ContentBlock[]): ModelResponse => ({
      content,
      stopReason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
      usage: { input: 1, output: 1 },
    });
    const use = (name: string, input: unknown): ContentBlock => ({
      type: 'tool_use',
      id: 'toolu_' + randomUUID().slice(0, 8),
      name,
      input,
    });
    if (first.includes(PARENT)) {
      const missing = JOBS.filter((j) => !results.some((r) => r.startsWith('started sub-agent chat') && r.includes(`"${j}"`)));
      if (missing.length) return reply(missing.map((j) => use('agent_run', { prompt: j })));
      const got = JOBS.filter((j) => said.includes(`result of ${j}`));
      const text = got.length === JOBS.length ? 'parent done' : `waiting (${got.length}/${JOBS.length})`;
      onText(text, 'text');
      return reply([{ type: 'text', text }]);
    }
    const job = JOBS.find((j) => first.includes(j));
    if (!job) throw new Error(`tree fake: unknown chat ${first.slice(0, 100)}`);
    if (results.filter((r) => r.startsWith('exit 0')).length >= CHILD_STEPS) return reply([{ type: 'text', text: `result of ${job}` }]);
    return reply([use('shell', { command: `sleep 0.1 # ${this.marker}` })]);
  }
}
