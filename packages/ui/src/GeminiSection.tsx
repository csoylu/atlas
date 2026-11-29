import { useCallback, useEffect, useState } from 'react';
import { GEMINI_CONSOLE_URL, GEMINI_PLAN_SETTINGS, type GeminiPlanSetting, type GeminiPlanStatus } from '@atlas/shared';
import { api } from './api.ts';
import { PlanAccountList } from './PlanAccounts.tsx';
import type { MessageStream } from './useMessages.ts';
import { EmptyState } from './Kit.tsx';

/**
 * Gemini subscription sign-in, accounts and limit status (engine gemini-plan.ts). One connection (any Google « Desktop
 * app » OAuth client, registered once in Google's Console), then any number of Gemini subscriptions fail over in list
 * order. Models are added on Settings → Model list (#101).
 */
export function GeminiSection(props: { stream: MessageStream; keyStore: string | null; onChanged(): void; onError(e: unknown): void }) {
  const { stream, onError } = props;
  const [s, setS] = useState<GeminiPlanStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const load = useCallback(() => api.gemini().then(setS, onError), [onError]);
  useEffect(() => {
    void load();
    return stream.listen('gemini', (e) => {
      if (e.type === 'gemini') setS(e.status);
    });
  }, [load, stream]);
  const act = async (key: string, f: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await f();
      await load();
      props.onChanged();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(null);
    }
  };

  const signIn = (accountId?: string) =>
    act('login', async () => {
      const { url } = await api.geminiLogin(accountId);
      window.open(url, '_blank', 'noopener');
    });
  const showSettings = editing || (s && !s.configured);
  const waiting = (accountId?: string) =>
    s?.pending && (!accountId || s.pendingAccountId === accountId) ? (
      <>
        <span className="muted">Waiting for the browser…</span>
        <button className="btn ghost" onClick={() => act('cancel', () => api.geminiCancel())}>
          Cancel
        </button>
      </>
    ) : null;

  return (
    <section className="set-sec">
      <header className="section-head">
        <h2>Gemini plan</h2>
        <p>
          Sign in with one or more Gemini subscriptions (Google AI Pro / Ultra) using OAuth. Connect one Google OAuth
          client first (the « Connection settings » below links to where) — then every Google account signs in with one
          click, and none of your passwords or conversations ever reach Atlas. Your plan's terms govern this use.
        </p>
      </header>
      {!s ? null : !s.available ? (
        <EmptyState title={s.unavailableReason} />
      ) : (
        <div className="model-list">
          {showSettings ? <GeminiSettings status={s} keyStore={props.keyStore} onDone={() => setEditing(false)} onSaved={load} onError={onError} /> : null}
          {s.configured && s.accounts.length === 0 ? (
            <div className="model-row plan-card">
              <div className="model-main">
                <div className="model-title">
                  <span className="model-name">Use your Gemini plan</span>
                </div>
                <p className="plan-text">Complete AI requests in Atlas with usage included in your Gemini plan.</p>
                {s.lastError && <div className="state-err">{s.lastError}</div>}
              </div>
              <div className="model-actions">
                {waiting() ?? (
                  <button className="btn primary" disabled={busy === 'login' || !!s.pending} onClick={() => signIn()}>
                    Sign in with Google
                  </button>
                )}
              </div>
            </div>
          ) : s.configured ? (
            <PlanAccountList
              provider="gemini"
              accounts={s.accounts}
              quotaNone={<span className="muted">Google sends no plan usage to Atlas yet: the bar shows after the next answer.</span>}
              signIn={(a) =>
                waiting(a.id) ?? (
                  <button className="btn primary" disabled={busy === 'login' || !!s.pending} onClick={() => signIn(a.id)}>
                    Sign in with Google
                  </button>
                )
              }
              signOut={(a) => api.geminiLogout(a.id)}
              badge={() => <span className="badge ok">Using Gemini plan</span>}
              onChanged={() => void load().then(props.onChanged)}
              onError={onError}
            />
          ) : null}
          {s.configured && !editing && (
            <div className="plan-add">
              <button className="btn ghost small" onClick={() => setEditing(true)}>
                Connection settings
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** The connection details: each one a keychain entry (desktop) or an env var (server). Secrets never come back. */
function GeminiSettings(props: { status: GeminiPlanStatus; keyStore: string | null; onDone(): void; onSaved(): Promise<unknown>; onError(e: unknown): void }) {
  const { status: s } = props;
  const [draft, setDraft] = useState<Partial<Record<GeminiPlanSetting, string>>>({});
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try {
      for (const [name, value] of Object.entries(draft)) {
        if (value.trim()) await api.setSecret(name, value.trim());
        else if (s.settings[name as GeminiPlanSetting] !== null) await api.deleteSecret(name);
      }
      setDraft({});
      await props.onSaved();
    } catch (e) {
      props.onError(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="model-row plan-card gemini-settings">
      <div className="model-main">
        <div className="model-title">
          <span className="model-name">Connection settings from Google</span>
          {s.configured ? <span className="badge ok">Complete</span> : <span className="badge bad">Not set up</span>}
        </div>
        <p className="plan-text">
          One-time setup: create an OAuth « Desktop app » client in{' '}
          <a href={GEMINI_CONSOLE_URL} target="_blank" rel="noreferrer">
            Google Cloud Console → APIs &amp; Credentials
          </a>{' '}
          (no screen configuration needed — Atlas uses a local loopback redirect), then paste its client ID and secret
          here. Every Gemini subscription signs in through it.{' '}
          {props.keyStore ? `They are saved in the ${props.keyStore}.` : 'This engine reads them from its environment (.env); set them there and restart it.'}
        </p>
        <div className="claude-fields">
          {GEMINI_PLAN_SETTINGS.map((f) => (
            <label key={f.name}>
              <span>
                {f.label} {f.required && <b>*</b>}
              </span>
              <input
                type={f.secret ? 'password' : 'text'}
                name={f.name}
                autoComplete={f.secret ? 'new-password' : 'off'}
                spellCheck={false}
                data-1p-ignore=""
                data-lpignore="true"
                disabled={!props.keyStore}
                value={draft[f.name] ?? (f.secret ? '' : (s.settings[f.name] ?? ''))}
                placeholder={f.secret && s.settings[f.name] ? 'saved (type to replace)' : f.name}
                onChange={(e) => setDraft({ ...draft, [f.name]: e.target.value })}
              />
            </label>
          ))}
        </div>
        {s.configProblems.length > 0 && (
          <ul className="state-err claude-problems">
            {s.configProblems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="model-actions">
        {props.keyStore && (
          <button className="btn primary" disabled={saving || Object.keys(draft).length === 0} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        )}
        {s.configured && (
          <button className="btn ghost" onClick={props.onDone}>
            Close
          </button>
        )}
      </div>
    </div>
  );
}

/** The one-time notice after the first Gemini sign-in. */
export function GeminiWelcome(props: { onDone(): void }) {
  return (
    <div className="modal-scrim" role="presentation">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="gemini-welcome">
        <h2 id="gemini-welcome">You're using your Gemini plan</h2>
        <p>Agents on Gemini models now use your Gemini plan's usage. When a subscription reaches its limit, work moves to your next one; when all are out, Atlas waits until the first resets.</p>
        <button className="btn primary" autoFocus onClick={props.onDone}>
          Got it
        </button>
      </div>
    </div>
  );
}
