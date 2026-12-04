import { describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicProvider } from './anthropic.ts';
import { OpenAiCompatProvider } from './openai.ts';
import { ModelError, watchdog, type ModelRequest } from './types.ts';

/**
 * Rule W1 (#496 G3): a model response that goes silent fails as transient after idleMs (5 min by default), instead of
 * holding the run until someone presses Stop. A stream that keeps sending is never cut, however long it takes.
 */
const req = (idleMs: number): ModelRequest => ({ model: 'm', system: 's', maxTokens: 10, tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], idleMs });

async function serve(handler: (res: ServerResponse) => void) {
  const open = new Set<ServerResponse>();
  const server = createServer((_req, res) => {
    open.add(res);
    handler(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () => {
      for (const r of open) r.destroy();
      server.close();
    },
  };
}

describe('a silent model stream (rule W1)', () => {
  it('OpenAI-compatible: headers then nothing fails as a transient ModelError after idleMs', async () => {
    const s = await serve((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] })}\n\n`);
    });
    const e = await new OpenAiCompatProvider(`http://127.0.0.1:${s.port}/v1`, 'k').complete(req(150), () => {}, new AbortController().signal).catch((x: unknown) => x);
    s.close();
    expect(e).toBeInstanceOf(ModelError);
    expect((e as ModelError).transient).toBe(true);
    expect((e as ModelError).message).toMatch(/sent nothing for/);
  });

  it('OpenAI-compatible: no headers at all fails the same way', async () => {
    const s = await serve(() => {});
    const e = await new OpenAiCompatProvider(`http://127.0.0.1:${s.port}/v1`, 'k').complete(req(150), () => {}, new AbortController().signal).catch((x: unknown) => x);
    s.close();
    expect((e as ModelError).transient).toBe(true);
  });

  it('a stream that keeps sending, slower than idleMs in total, is not cut', async () => {
    const parts = ['A', 'B', 'C', 'D', 'E', 'F'];
    const s = await serve((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const next = () => {
        const p = parts.shift();
        if (!p) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
          return res.end('data: [DONE]\n\n');
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
        setTimeout(next, 60);
      };
      next();
    });
    let text = '';
    const r = await new OpenAiCompatProvider(`http://127.0.0.1:${s.port}/v1`, 'k').complete(req(200), (t) => (text += t), new AbortController().signal);
    s.close();
    expect(text).toBe('ABCDEF');
    expect(r.content).toEqual([{ type: 'text', text: 'ABCDEF' }]);
  });

  it('Anthropic: a stream silent after message_start fails as transient', async () => {
    const s = await serve((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const start = { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } };
      res.write(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`);
    });
    const p = new AnthropicProvider('k', { baseURL: `http://127.0.0.1:${s.port}` });
    const e = await p.complete(req(150), () => {}, new AbortController().signal).catch((x: unknown) => x);
    s.close();
    expect(e).toBeInstanceOf(ModelError);
    expect((e as ModelError).transient).toBe(true);
    expect(e).not.toBeInstanceOf(Anthropic.APIError);
  });

  it('Stop still wins: an outer abort is not reported as idle', () => {
    const outer = new AbortController();
    const wd = watchdog(outer.signal, 60_000);
    outer.abort(new Error('stopped by you'));
    expect(wd.signal.aborted).toBe(true);
    expect(wd.idle()).toBeNull();
    wd.done();
  });
});
