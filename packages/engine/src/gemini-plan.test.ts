import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GeminiPlanStatus } from '@atlas/shared';
import { startEngine, type Engine } from './index.ts';
import { CODE_ASSIST_API } from './gemini-plan.ts';
import { geminiLimitUntil, toContents, requestBody, thinkingBudget, SKIP_SIGNATURE } from './providers/gemini.ts';

const CLIENT_ID = 'atlas-test-client.apps.googleusercontent.com';
const CLIENT_SECRET = 'atlas-test-secret';
const SETTINGS = { ATLAS_GEMINI_CLIENT_ID: CLIENT_ID, ATLAS_GEMINI_CLIENT_SECRET: CLIENT_SECRET };

class MemoryStore {
  label = 'test keychain';
  m = new Map<string, string>();
  names = () => [...this.m.keys()];
  get = (n: string) => this.m.get(n);
  set = (n: string, v: string) => void this.m.set(n, v);
  delete = (n: string) => void this.m.delete(n);
}

const sse = (events: unknown[], extra: Record<string, string> = {}) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream', ...extra } });
const answer = (text: string, extra: Record<string, string> = {}) =>
  sse(
    [
      { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } },
    ],
    extra,
  );

/** A fake Google: token grants, userinfo, project discovery, and scripted streamGenerateContent answers. */
function fakeGoogle() {
  const seen: { url: string; form?: URLSearchParams; headers: Headers; body?: Record<string, unknown> }[] = [];
  let n = 0;
  const o = {
    seen,
    streams: [] as (() => Response)[],
    refreshFails: null as string | null,
    noProject: false,
    onboarded: false,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      if (url === 'https://oauth2.googleapis.com/token') {
        const form = new URLSearchParams(String(init?.body));
        seen.push({ url, form, headers });
        if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET)
          return Response.json({ error: 'invalid_client' }, { status: 401 });
        if (form.get('grant_type') === 'refresh_token' && o.refreshFails) return Response.json({ error: o.refreshFails }, { status: 400 });
        n++;
        return Response.json({ access_token: `gt${n}`, refresh_token: `grt${n}`, expires_in: 3600 });
      }
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        const email = o.seen.filter((s) => s.form?.get('grant_type') === 'authorization_code').length > 1 ? 'user2@example.com' : 'user@example.com';
        return Response.json({ email });
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      seen.push({ url, headers, body });
      if (url.startsWith(CODE_ASSIST_API + ':loadCodeAssist')) return Response.json(o.onboarded || !o.noProject ? { cloudaicompanionProject: 'atlas-test-project' } : { allowedTiers: [{ tierId: 'free-tier', default: true }] });
      if (url.startsWith(CODE_ASSIST_API + ':onboardUser')) {
        o.onboarded = true;
        return Response.json({ done: true });
      }
      if (url.startsWith(CODE_ASSIST_API + ':streamGenerateContent')) return (o.streams.length > 1 ? o.streams.shift()! : o.streams[0]!)();
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
  };
  return o;
}

let engine: Engine | undefined;
afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

async function setup(o: { dispatch?: boolean; t?: number } = {}) {
  const clock = { t: o.t ?? Date.parse('2026-11-10T12:00:00Z') };
  const g = fakeGoogle();
  g.streams = [() => answer('Hello from Gemini.')];
  const secrets = new MemoryStore();
  engine = await startEngine({
    dbFile: ':memory:',
    dataDir: mkdtempSync(join(tmpdir(), 'atlas-')),
    port: 0,
    secrets,
    dispatch: o.dispatch ?? false,
    env: { ...SETTINGS },
    gemini: { fetch: g.fetch, now: () => clock.t, port: 0 },
  });
  const u = engine.url + '/api';
  const status = async () => (await (await fetch(u + '/gemini')).json()) as GeminiPlanStatus;
  const signIn = async (accountId?: string, back: (q: URLSearchParams) => Record<string, string> = (q) => ({ code: 'c1', state: q.get('state')! })) => {
    const res0 = await fetch(u + '/gemini/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accountId }) });
    const { url } = (await res0.json()) as { url: string };
    const q = new URL(url).searchParams;
    const cb = new URL(q.get('redirect_uri')!);
    for (const [k, v] of Object.entries(back(q))) cb.searchParams.set(k, v);
    const res = await fetch(cb);
    return { url, q, res, page: await res.text() };
  };
  const call = async () => {
    const { model, provider } = engine!.models.provider('flash');
    return provider.complete(
      { model: model.name, maxTokens: 50, system: 'You are atlas, the lead agent.', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [{ name: 'task_list', description: 'List cards', input_schema: { type: 'object', properties: {} } }] },
      () => {},
      AbortSignal.timeout(5000),
    );
  };
  return { clock, g, secrets, u, status, signIn, call };
}

describe('Gemini plan (user’s OAuth client over the Cloud Code backend)', () => {
  it('signs in with PKCE on a loopback callback, keeps tokens in the keychain, and calls with the bearer token', async () => {
    const { g, secrets, u, status, signIn, call } = await setup();
    const { q, res, page } = await signIn();
    expect(q.get('client_id')).toBe(CLIENT_ID);
    expect(q.get('scope')).toContain('cloud-platform');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(q.get('access_type')).toBe('offline');
    expect(res.status).toBe(200);
    expect(page).toContain('Connected to Gemini');
    const grant = g.seen.find((s) => s.form?.get('grant_type') === 'authorization_code')!;
    expect(createHash('sha256').update(grant.form!.get('code_verifier')!).digest('base64url')).toBe(q.get('code_challenge'));
    expect(grant.form!.get('redirect_uri')).toBe(q.get('redirect_uri'));

    expect(await status()).toMatchObject({ signedIn: true, email: 'user@example.com', showWelcome: true, pending: false, projectId: 'atlas-test-project' });
    expect(JSON.parse(secrets.get('GEMINI_TOKENS')!)).toEqual({ access: 'gt1', refresh: 'grt1' });
    // Tokens never leave the keychain: not in the secrets list, not in the engine env.
    expect(((await (await fetch(u + '/secrets')).json()) as { names: string[] }).names).not.toContain('GEMINI_TOKENS');

    expect((await fetch(u + '/models', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'flash', provider: 'gemini', name: 'gemini-3-flash' }) })).status).toBe(201);
    expect(engine!.models.get('flash').credentialPresent).toBe(true);

    const out = await call();
    expect(out.content).toEqual([{ type: 'text', text: 'Hello from Gemini.' }]);
    const req = g.seen.find((s) => s.url.includes(':streamGenerateContent'))!;
    expect(req.headers.get('authorization')).toBe('Bearer gt1');
    expect(req.headers.get('x-client-name')).toBe('antigravity');
    expect((req.body!.request as { model: string }).model).toBe('gemini-3-flash');
    expect((req.body as { project?: string }).project).toBe('atlas-test-project');
    expect((req.body!.request as { systemInstruction?: unknown }).systemInstruction).toBeTruthy();
    expect((req.body!.request as { tools?: { functionDeclarations: { name: string }[] }[] }).tools![0]!.functionDeclarations[0]!.name).toBe('task_list');
  });

  it('provisions a project when the account has none yet', async () => {
    const { g, status, signIn } = await setup();
    g.noProject = true;
    await signIn();
    expect((await status()).projectId).toBe('atlas-test-project'); // fake answers loadCodeAssist the same way after onboarding
    expect(g.seen.some((s) => s.url.includes(':onboardUser'))).toBe(true);
  });

  it('refreshes near expiry, pauses on a 429 until the reset, and signs out on 401', async () => {
    const { clock, g, secrets, status, signIn, call, u } = await setup();
    await signIn();
    await fetch(u + '/models', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'flash', provider: 'gemini', name: 'gemini-3-flash' }) });

    clock.t += 58 * 60_000; // 2 min left: refresh first
    await call();
    expect(g.seen.filter((s) => s.form?.get('grant_type') === 'refresh_token')).toHaveLength(1);
    expect(JSON.parse(secrets.get('GEMINI_TOKENS')!)).toEqual({ access: 'gt2', refresh: 'grt2' });

    g.streams = [() => new Response(JSON.stringify({ error: { code: 429, message: 'resource exhausted', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '90s' }] } }), { status: 429 })];
    const err = (await call().then(() => null, (e: unknown) => e)) as { message: string; transient: boolean; retryAt?: string };
    expect(err.message).toMatch(/every Gemini subscription reached its usage limit/);
    expect(err).toMatchObject({ transient: true, retryAt: new Date(clock.t + 90_000).toISOString() });
    expect(Date.parse((await status()).pausedUntil!)).toBe(clock.t + 90_000);
    clock.t += 91_000; // the pause ends by itself
    expect((await status()).pausedUntil).toBeNull();

    g.streams = [() => new Response(JSON.stringify({ error: { code: 401, message: 'invalid credentials' } }), { status: 401 })];
    await expect(call()).rejects.toThrow(/sign in again/);
    expect(secrets.get('GEMINI_TOKENS')).toBeUndefined();
    expect((await status()).signedIn).toBe(false);
  });

  it('a dead refresh token signs the account out', async () => {
    const { clock, g, status, signIn, call, u } = await setup();
    await signIn();
    await fetch(u + '/models', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'flash', provider: 'gemini', name: 'gemini-3-flash' }) });
    g.refreshFails = 'invalid_grant';
    clock.t += 59 * 60_000;
    await expect(call()).rejects.toThrow(/invalid_grant/);
    expect(await status()).toMatchObject({ signedIn: false });
  });

  it('a wrong state leaves the sign-in open; a declined one records why', async () => {
    const { status, signIn } = await setup();
    const bad = await signIn(undefined, () => ({ code: 'c', state: 'forged' }));
    expect(bad.res.status).toBe(400);
    expect((await status()).signedIn).toBe(false);
    const declined = await signIn(undefined, (q) => ({ error: 'access_denied', state: q.get('state')! }));
    expect(declined.page).toContain('declined');
    expect(await status()).toMatchObject({ signedIn: false, pending: false, lastError: 'Google sign-in was declined.' });
  });

  it('fails over to the next subscription on a usage limit and waits for the earliest reset when all are out', async () => {
    const t0 = Math.floor(Date.now() / 1000) * 1000;
    const { g, u, status, clock } = await setup({ dispatch: true, t: t0 });
    const j = { 'content-type': 'application/json' };
    const complete = async (accountId?: string) => {
      const { url } = (await (await fetch(u + '/gemini/login', { method: 'POST', headers: j, body: JSON.stringify({ accountId }) })).json()) as { url: string };
      const state = new URL(url).searchParams.get('state');
      const redirect = new URL(url).searchParams.get('redirect_uri')!;
      const cb = new URL(redirect);
      cb.searchParams.set('code', 'c');
      cb.searchParams.set('state', state!);
      expect((await fetch(cb)).status).toBe(200);
    };
    await complete(); // the first sign-in makes « Main »
    const created = (await (await fetch(u + '/plan-accounts', { method: 'POST', headers: j, body: JSON.stringify({ provider: 'gemini', label: 'Work' }) })).json()) as GeminiPlanStatus;
    const work = created.accounts.find((a) => a.label === 'Work')!;
    await complete(work.id);
    const s0 = await status();
    expect(s0.accounts.map((a) => [a.label, a.signedIn, a.email])).toEqual([
      ['Main', true, 'user@example.com'],
      ['Work', true, 'user2@example.com'],
    ]);
    engine!.models.create({ id: 'flash', provider: 'gemini', name: 'gemini-3-flash' });
    engine!.agents.update('atlas', { modelId: 'flash' });

    const mainReset = clock.t + 2 * 3600_000;
    const limited = (reset: number) => () =>
      new Response(JSON.stringify({ error: { code: 429, message: 'resource exhausted', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: `${Math.round((reset - clock.t) / 1000)}s` }] } }), { status: 429 });

    g.streams = [limited(mainReset), () => answer('from Work')];
    const run = async () => {
      const { model, provider } = engine!.models.provider('flash');
      return provider.complete(
        { model: model.name, maxTokens: 50, system: 'sys', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [] },
        () => {},
        AbortSignal.timeout(5000),
      );
    };
    expect((await run()).content).toEqual([{ type: 'text', text: 'from Work' }]);
    expect(g.seen.filter((s) => s.url.includes(':onboardUser'))).toHaveLength(0);
    const paused = await status();
    expect(paused.accounts[0]!.paused).toBe(true);

    // Both paused: transient with the earliest reset; and the notification went out.
    g.streams = [limited(mainReset)];
    const err = (await run().then(() => null, (e: unknown) => e)) as { transient?: boolean; retryAt?: string };
    expect(err.transient).toBe(true);
    expect(Date.parse(err.retryAt!)).toBe(mainReset);
  });
});

describe('Gemini provider translation (pure)', () => {
  const req = {
    model: 'gemini-3-flash',
    system: 'Be brief.',
    messages: [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] },
      {
        role: 'assistant' as const,
        content: [
          { type: 'tool_use' as const, id: 't1', name: 'read_file', input: { path: 'a.ts' } },
          { type: 'thinking' as const, thinking: 'hmm', signature: 'sig1' },
        ],
      },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'read_file', content: 'file body' }] },
    ],
    tools: [{ name: 'read_file', description: 'Read', input_schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } } } }],
    maxTokens: 1000,
  };

  it('converts the Anthropic-shaped transcript to Gemini Contents, signatures included', () => {
    const turns = toContents(req);
    expect(turns).toHaveLength(3);
    expect(turns[0]).toEqual({ role: 'user', parts: [{ text: 'hello' }] });
    expect(turns[1]!.role).toBe('model');
    const callPart = turns[1]!.parts.find((p) => p.functionCall)!;
    expect(callPart.functionCall!.name).toBe('read_file');
    // A stored call without a signature replays with the sentinel; thinking replays with its own.
    expect(callPart.thoughtSignature).toBe(SKIP_SIGNATURE);
    expect(turns[1]!.parts.some((p) => p.thought && p.text === 'hmm' && p.thoughtSignature === 'sig1')).toBe(true);
    // The result addresses the function by its declared name, not the generated call id.
    expect(turns[2]!.parts[0]!.functionResponse!.name).toBe('read_file');
    expect(turns[2]!.parts[0]!.functionResponse!.response!.result).toBe('file body');
  });

  it('builds the body: project, system instruction, cleaned tool schemas, effort as a thinking budget', () => {
    const body = requestBody(req, 'proj-1');
    expect(body.project).toBe('proj-1');
    expect(body.request.contents).toHaveLength(3);
    expect(body.request.systemInstruction!.parts[0]!.text).toBe('Be brief.');
    const decl = body.request.tools![0]!.functionDeclarations[0]!;
    expect(decl.name).toBe('read_file');
    expect(decl.parameters.additionalProperties).toBeUndefined();
    expect(requestBody({ ...req, effort: 'high' }, null).request.generationConfig!.thinkingConfig!.thinkingBudget).toBe(24576);
    expect(thinkingBudget('low')).toBe(1024);
    expect(thinkingBudget(undefined)).toBeUndefined();
  });

  it('limit until: retry-after header, else RetryInfo delay', () => {
    const now = Date.parse('2026-11-10T12:00:00Z');
    expect(geminiLimitUntil(429, null, '30', now)! - now).toBe(30_000);
    expect(geminiLimitUntil(429, { error: { details: [{ retryDelay: '90s' }] } }, null, now)! - now).toBe(90_000);
    expect(geminiLimitUntil(429, null, null, now)).toBeNull();
  });
});
