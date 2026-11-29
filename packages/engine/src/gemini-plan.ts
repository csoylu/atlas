import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GEMINI_PLAN_SETTINGS, UpdateGeminiPlan, type GeminiPlanModel, type GeminiPlanSetting, type GeminiPlanStatus } from '@atlas/shared';
import type { Bus } from './events.ts';
import type { SecretStore } from './secrets.ts';
import { ConflictError } from './kanban.ts';
import { ModelError, type Provider } from './providers/types.ts';
import { PlanLimitError, rawLimitHeaders, type PlanAccounts, type PlanRow } from './plan-accounts.ts';
import { GeminiProvider } from './providers/gemini.ts';

/**
 * Gemini plan sign-in (task #415): a Google account's Gemini plan, over the documented Cloud Code backend. Atlas
 * embeds no OAuth client of its own: the user registers any Google « Desktop app » client (console.cloud.google.com →
 * APIs & Credentials) and pastes its id and secret in Settings → Subscriptions — like the Claude plan's connection
 * settings. Each sign-in is PKCE with a loopback callback; tokens live in the keychain, the billing project is
 * discovered (else provisioned) per account. Several Gemini subscriptions fail over in list order (plan-accounts.ts),
 * like the Claude plan and ChatGPT plan. Google's plan terms govern this use; Atlas identifies itself, never as
 * another client (see m290 of the project memory).
 */
export interface GeminiPlanOptions {
  fetch?: typeof fetch;
  now?: () => number;
  /** Loopback callback port; default any free port (Google's installed-app flow allows a dynamic loopback port). */
  port?: number;
}

interface Tokens {
  access: string;
  refresh: string | null;
}
interface Pending {
  accountId: string;
  state: string;
  verifier: string;
  redirectUri: string;
  server: Server | null;
  timer: NodeJS.Timeout;
}
interface Config {
  clientId: string;
  clientSecret: string;
  port: number | null;
}

const SCOPES = 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile';
export const CODE_ASSIST_API = 'https://cloudcode-pa.googleapis.com/v1internal';
/** Cloud Code client metadata, as the first-party clients send it (ideType 9 = Antigravity, pluginType 2 = GEMINI);
 * Master accepted this use of the endpoint and persona (29 Nov 2026, task #415). */
const CLIENT_METADATA = { ideType: 9, platform: process.platform === 'darwin' ? 2 : process.platform === 'win32' ? 5 : 3, pluginType: 2 };
const AUTH_HEADERS = { 'user-agent': 'antigravity/1.0.0', 'x-client-name': 'antigravity', 'content-type': 'application/json' };
const REFRESH_MARGIN_MS = 5 * 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** Refresh errors that mean the refresh token is dead: sign in again. */
const DEAD_REFRESH = new Set(['invalid_grant', 'unauthorized_client']);

const b64url = (b: Buffer) => b.toString('base64url');

/** Cloud Code project the account's usage bills to: discovered, else provisioned with a tier, then polled for. */
async function discoverProject(fetchFn: typeof fetch, token: string, pollMs: (ms: number) => Promise<void>): Promise<string | null> {
  const probe = async (): Promise<string | null> => {
    const res = await fetchFn(`${CODE_ASSIST_API}:loadCodeAssist`, {
      method: 'POST',
      headers: { ...AUTH_HEADERS, authorization: `Bearer ${token}` },
      body: JSON.stringify({ metadata: CLIENT_METADATA }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new ModelError(`Gemini plan: project discovery failed (HTTP ${res.status})`, res.status >= 500 || res.status === 429);
    const j = (await res.json()) as { cloudaicompanionProject?: string | { id?: string } };
    return typeof j.cloudaicompanionProject === 'string' ? j.cloudaicompanionProject : j.cloudaicompanionProject?.id ?? null;
  };
  const project = await probe();
  if (project) return project;
  // No project yet: onboard, then poll until the project shows up (a few seconds, when it comes at all).
  const on = await fetchFn(`${CODE_ASSIST_API}:onboardUser`, {
    method: 'POST',
    headers: { ...AUTH_HEADERS, authorization: `Bearer ${token}` },
    body: JSON.stringify({ tierId: 'legacy-tier', metadata: CLIENT_METADATA }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!on.ok) throw new ModelError(`Gemini plan: provisioning this account failed (HTTP ${on.status})`);
  for (let i = 0; i < 15; i++) {
    await pollMs(2000);
    const p = await probe().catch(() => null);
    if (p) return p;
  }
  return null;
}

export class GeminiPlan {
  private pending: Pending | null = null;
  private refreshing = new Map<string, Promise<string>>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly port: number | undefined;

  constructor(
    private bus: Bus,
    private secrets: SecretStore | undefined,
    /** The engine env (process env + keychain entries), read at every use so new settings apply without restart. */
    private env: NodeJS.ProcessEnv,
    private plans: PlanAccounts,
    o: GeminiPlanOptions = {},
  ) {
    this.fetchFn = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.port = o.port;
    plans.onChange.gemini = () => this.emit();
  }

  private rows(): PlanRow[] {
    return this.plans.rows('gemini');
  }
  private tokens(r: PlanRow): Tokens | null {
    return this.plans.tokens<Tokens>(r);
  }
  /** Tokens issued to another client id don't count: changing the client id means signing in again. */
  private signedIn(r: PlanRow, config = this.config().config): boolean {
    return !!this.tokens(r) && !!r.client_id && (!config || config.clientId === r.client_id);
  }
  private emit(): void {
    this.bus.emit({ type: 'gemini.updated', status: this.status() });
  }
  /** A setting changed (keychain entry set or removed): tell the UI. */
  notify(): void {
    this.emit();
  }
  private setting(n: GeminiPlanSetting): string | null {
    return this.env[n]?.trim() || null;
  }

  /** The settings, checked. Problems are listed for Settings → Subscriptions; config is null until there are none. */
  private config(): { config: Config | null; problems: string[] } {
    const problems: string[] = [];
    for (const s of GEMINI_PLAN_SETTINGS) if (s.required && !this.setting(s.name)) problems.push(`${s.label} is not set (${s.name}).`);
    const clientId = this.setting('ATLAS_GEMINI_CLIENT_ID');
    const clientSecret = this.setting('ATLAS_GEMINI_CLIENT_SECRET');
    const portRaw = this.setting('ATLAS_GEMINI_CALLBACK_PORT');
    let port: number | null = null;
    if (portRaw) {
      port = Number(portRaw);
      if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push('ATLAS_GEMINI_CALLBACK_PORT must be a port number.');
    }
    if (problems.length || !clientId || !clientSecret) return { config: null, problems };
    return { config: { clientId, clientSecret, port }, problems };
  }

  status(): GeminiPlanStatus {
    const { config, problems } = this.config();
    const settings = Object.fromEntries(GEMINI_PLAN_SETTINGS.map((s) => [s.name, s.secret ? (this.setting(s.name) ? 'set' : null) : this.setting(s.name)])) as Record<
      GeminiPlanSetting,
      string | null
    >;
    const rows = this.rows();
    const accounts = rows.map((r) => this.plans.view(r, this.signedIn(r, config)));
    const live = accounts.filter((a) => a.signedIn);
    const signedIn = live.length > 0;
    const all = this.plans.allPausedUntil('gemini', (r) => this.signedIn(r, config));
    return {
      available: !!this.secrets,
      unavailableReason: this.secrets ? null : 'Gemini sign-in works in the desktop app: a server engine has no keychain to keep the tokens in.',
      configured: !!config,
      configProblems: problems,
      settings,
      signedIn,
      pending: !!this.pending,
      pendingAccountId: this.pending?.accountId ?? null,
      email: live[0]?.email ?? accounts[0]?.email ?? null,
      projectId: this.rows().find((r) => this.signedIn(r, config))?.subject ?? null,
      showWelcome: signedIn && !this.plans.welcomed('gemini'),
      pausedUntil: all.until,
      lastError: (live.length ? live : accounts).find((a) => a.lastError)?.lastError ?? null,
      accounts,
    };
  }

  update(patch: UpdateGeminiPlan): GeminiPlanStatus {
    const p = UpdateGeminiPlan.parse(patch);
    if (p.welcomed) this.plans.setWelcomed('gemini');
    if (p.resume) for (const r of this.rows()) this.plans.set(r.id, { paused_at: null, paused_until: null, last_error: null });
    this.emit();
    return this.status();
  }

  /** Start a sign-in for one subscription (default: the first, made when there is none) — returns the URL to open. */
  async login(accountId?: string | null): Promise<{ url: string }> {
    if (!this.secrets) throw new ConflictError(this.status().unavailableReason!);
    const { config: c, problems } = this.config();
    if (!c) throw new ConflictError(`Gemini plan is not set up: ${problems.join(' ')} (Settings → Subscriptions)`);
    this.cancel();
    const account = this.plans.forLogin('gemini', accountId);
    const server = createServer();
    const fixed = c.port ?? this.port;
    await new Promise<void>((resolve, reject) => {
      const listen = (port: number, isLast: boolean): void => {
        server.once('error', (e: NodeJS.ErrnoException) => {
          if (e.code === 'EADDRINUSE' && !isLast) listen(0, true);
          else reject(e.code === 'EADDRINUSE' ? new ConflictError(`callback port ${port} is in use; free it or change ATLAS_GEMINI_CALLBACK_PORT`) : e);
        });
        server.listen(port, '127.0.0.1', () => resolve());
      };
      listen(fixed ?? 0, fixed == null);
    });
    const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
    const verifier = b64url(randomBytes(32));
    const p: Pending = {
      accountId: account.id,
      state: b64url(randomBytes(24)),
      verifier,
      redirectUri,
      server,
      timer: setTimeout(() => {
        this.cancel();
        this.emit();
      }, LOGIN_TIMEOUT_MS),
    };
    this.pending = p;
    server.on('request', (req, res) => {
      const u = new URL(req.url ?? '/', redirectUri);
      if (u.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      void this.callback(p, c, u.searchParams).then((out) => {
        res.writeHead(out.ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' }).end(page(out.ok, out.message));
        if (!out.retry) this.close(p);
      });
    });
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: c.clientId,
      redirect_uri: redirectUri,
      scope: SCOPES,
      state: p.state,
      access_type: 'offline',
      prompt: 'consent',
      code_challenge: b64url(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
    });
    this.emit();
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    for (const [k, v] of q) url.searchParams.set(k, v);
    return { url: url.toString() };
  }

  private async callback(p: Pending, c: Config, q: URLSearchParams): Promise<{ ok: boolean; message: string; retry?: boolean }> {
    if (q.get('state') !== p.state) return { ok: false, message: 'This sign-in link is not the one Atlas opened. Start again from Atlas.', retry: true };
    const fail = (message: string) => {
      this.plans.set(p.accountId, { last_error: message });
      this.emit();
      return { ok: false, message };
    };
    const err = q.get('error');
    if (err) return fail(err === 'access_denied' ? 'Google sign-in was declined.' : `Google sign-in failed: ${err} ${q.get('error_description') ?? ''}`.trim());
    const code = q.get('code');
    if (!code) return fail('Google sign-in returned no code. Try again.');
    try {
      const tok = await this.tokenCall(c, { grant_type: 'authorization_code', code, code_verifier: p.verifier, redirect_uri: p.redirectUri });
      if (!tok.ok) return fail(`Google sign-in: token exchange failed (${tok.code ?? 'HTTP ' + tok.status}). Try again.`);
      const t = tok.body;
      if (!t.access_token) return fail('Google sign-in: the answer had no access token.');
      const email = await this.email(t.access_token);
      const r = this.plans.row(p.accountId);
      const twin = email && this.rows().find((o) => o.id !== r.id && o.email === email && this.tokens(o));
      if (twin) return fail(`${email} is already signed in as « ${twin.label} »; sign in with another Google account.`);
      // Provisioning polls for seconds: only while a browser waits, never on the call path.
      const projectId = await discoverProject(this.fetchFn, t.access_token, (ms) => new Promise((r2) => setTimeout(r2, this.port === undefined && c.port == null ? 0 : ms)));
      this.plans.setTokens(r, { access: t.access_token, refresh: t.refresh_token ?? null } satisfies Tokens);
      this.plans.set(r.id, {
        client_id: c.clientId,
        subject: projectId,
        email: email ?? r.email,
        scopes: SCOPES,
        expires_at: t.expires_in ? new Date(this.now() + t.expires_in * 1000).toISOString() : null,
        signed_in_at: new Date(this.now()).toISOString(),
        paused_at: null,
        paused_until: null,
        last_error: null,
      });
      this.emit();
      return { ok: true, message: 'Atlas can now use your Gemini plan. You can close this tab and go back to Atlas.' };
    } catch (e) {
      return fail(`Gemini sign-in failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async email(access: string): Promise<string | null> {
    try {
      const res = await this.fetchFn('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      const j = (await res.json()) as { email?: string };
      return j.email ?? null;
    } catch {
      return null; // identity is cosmetic: the plan works without it
    }
  }

  private async tokenCall(
    c: Config,
    form: Record<string, string>,
  ): Promise<{ ok: true; body: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string } } | { ok: false; status: number; code?: string }> {
    const body = new URLSearchParams({ ...form, client_id: c.clientId, client_secret: c.clientSecret });
    const res = await this.fetchFn('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) return { ok: false, status: res.status, code: typeof j.error === 'string' ? j.error : undefined };
    return { ok: true, body: j as never };
  }

  /** A valid access token for one account, refreshed near expiry (one refresh at a time: the refresh token is reused). */
  private async accessToken(c: Config, id: string): Promise<string> {
    const r = this.plans.row(id);
    const t = this.tokens(r);
    if (!t || !r.client_id) throw new ModelError(`Gemini plan « ${r.label} »: not signed in. Use Sign in with Google in Settings → Subscriptions.`);
    if (r.client_id !== c.clientId) throw new ModelError(`Gemini plan « ${r.label} » was signed in with another OAuth client: sign in again in Settings → Subscriptions`);
    if (!r.expires_at || Date.parse(r.expires_at) - this.now() > REFRESH_MARGIN_MS) return t.access;
    if (!t.refresh) {
      this.signedOut(r, 'Gemini sign-in expired (no refresh token)');
      throw new ModelError(`Gemini sign-in « ${r.label} » expired: sign in again in Settings → Subscriptions`);
    }
    const running = this.refreshing.get(id);
    if (running) return running;
    const next = this.refresh(c, r, t).finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, next);
    return next;
  }

  private async refresh(c: Config, r: PlanRow, t: Tokens): Promise<string> {
    let out;
    try {
      out = await this.tokenCall(c, { grant_type: 'refresh_token', refresh_token: t.refresh! });
    } catch (e) {
      throw new ModelError(`Gemini plan: could not renew the sign-in (${e instanceof Error ? e.message : String(e)}); will retry`, true);
    }
    if (!out.ok) {
      if (out.code && DEAD_REFRESH.has(out.code)) {
        this.signedOut(r, `Gemini sign-in expired (${out.code})`);
        throw new ModelError(`Gemini sign-in « ${r.label} » expired (${out.code}): sign in again in Settings → Subscriptions`);
      }
      throw new ModelError(`Gemini plan: renewing the sign-in failed (${out.code ?? 'HTTP ' + out.status})`, out.status >= 500);
    }
    const b = out.body;
    if (!b.access_token) throw new ModelError('Gemini refresh response had no access token');
    this.plans.setTokens(r, { access: b.access_token, refresh: b.refresh_token ?? t.refresh } satisfies Tokens);
    this.plans.set(r.id, {
      expires_at: b.expires_in ? new Date(this.now() + b.expires_in * 1000).toISOString() : null,
    });
    return b.access_token;
  }

  private signedOut(r: PlanRow, reason: string): void {
    this.plans.dropTokens(r);
    this.plans.set(r.id, { expires_at: null, last_error: reason + ': sign in again.' });
    this.emit();
  }

  /** Sign one account out (default: the first). Google's installed-app clients have no revocation endpoint here. */
  async logout(accountId?: string | null): Promise<GeminiPlanStatus> {
    const r = accountId ? this.plans.row(accountId) : this.rows()[0];
    if (!r) return this.status();
    if (this.pending?.accountId === r.id) this.cancel();
    this.plans.dropTokens(r);
    this.plans.set(r.id, { client_id: null, subject: null, scopes: null, expires_at: null, paused_at: null, paused_until: null, last_error: null });
    this.emit();
    return this.status();
  }

  /** Sign out and forget a subscription. */
  async remove(accountId: string): Promise<GeminiPlanStatus> {
    await this.logout(accountId);
    this.plans.remove(accountId);
    return this.status();
  }

  private ready(): Config {
    const s = this.status();
    if (!s.available) throw new ModelError(s.unavailableReason!);
    const { config, problems } = this.config();
    if (!config) throw new ModelError(`Gemini plan is not set up: ${problems.join(' ')} (Settings → Subscriptions)`);
    if (!s.signedIn) throw new ModelError('Gemini plan: not signed in. Use Sign in with Google in Settings → Subscriptions.');
    if (s.accounts.filter((a) => a.signedIn).every((a) => a.paused))
      throw this.plans.exhausted('gemini', this.rows().filter((r) => this.signedIn(r, config)));
    return config;
  }

  /** Why the plan can't be used right now, or null. */
  problem(): string | null {
    try {
      this.ready();
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Models the first usable account can use (the backend's per-account quota view). */
  async models(): Promise<GeminiPlanModel[]> {
    const c = this.ready();
    const live = this.rows().filter((r) => this.signedIn(r, c));
    const r = live.find((x) => !this.plans.paused(x)) ?? live[0]!;
    const token = await this.accessToken(c, r.id);
    const res = await this.fetchFn(`${CODE_ASSIST_API}:retrieveUserQuota`, {
      method: 'POST',
      headers: { ...AUTH_HEADERS, authorization: `Bearer ${token}` },
      body: JSON.stringify({ project: r.subject, metadata: CLIENT_METADATA }),
    });
    if (res.status === 401) this.signedOut(r, 'Google refused the access token (HTTP 401)');
    if (!res.ok) throw new ModelError(`Gemini models: HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = (await res.json()) as { buckets?: { modelId?: string }[] };
    const ids = [...new Set((j.buckets ?? []).map((b) => b.modelId).filter((x): x is string => !!x))];
    if (!ids.length) throw new ModelError('Gemini models: this account reported none');
    return ids.map((id) => ({ id, displayName: id }));
  }

  /** Calls go to the signed-in subscriptions in order; a usage limit moves the call to the next one. */
  provider(): Provider {
    this.ready();
    return {
      complete: async (req, onText, signal) => {
        const c = this.ready();
        return this.plans.call(
          'gemini',
          (r) => this.signedIn(r, c),
          async (r, onStream) => {
            const token = await this.accessToken(c, r.id);
            const p = new GeminiProvider({
              token,
              projectId: r.subject,
              fetch: this.fetchFn,
              now: () => this.now(),
              onHeaders: (h: Headers) => this.plans.recordQuota(r.id, null, rawLimitHeaders(h)),
            });
            try {
              return await p.complete(req, (t, kind) => (onStream(), onText(t, kind)), signal);
            } catch (e) {
              if (e instanceof GeminiProvider.Error && e.status === 401) {
                this.signedOut(r, 'Google refused the access token (HTTP 401)');
                throw new ModelError(`Gemini plan « ${r.label} »: Google refused the sign-in (HTTP 401): sign in again in Settings → Subscriptions`);
              }
              if (e instanceof GeminiProvider.Error && e.limitUntil !== null) {
                throw new PlanLimitError(`Gemini plan limit reached. Requests resume at ${new Date(e.limitUntil).toLocaleString()}.`, e.limitUntil);
              }
              throw e;
            }
          },
        );
      },
    };
  }

  private close(p: Pending): void {
    clearTimeout(p.timer);
    p.server?.close();
    p.server?.closeAllConnections();
    if (this.pending === p) {
      this.pending = null;
      this.emit();
    }
  }
  cancel(): void {
    if (this.pending) this.close(this.pending);
  }
  stop(): void {
    this.cancel();
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
function page(ok: boolean, message: string): string {
  return `<!doctype html><meta charset="utf-8"><title>Atlas · Gemini</title>
<style>body{font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#f6f7f8;color:#1d1f21}
main{max-width:420px;padding:28px;border:1px solid #e3e6e8;border-radius:14px;background:#fff}h1{font-size:18px;margin:0 0 8px}</style>
<main><h1>${ok ? 'Connected to Gemini' : 'Not connected'}</h1><p>${esc(message)}</p></main>`;
}
