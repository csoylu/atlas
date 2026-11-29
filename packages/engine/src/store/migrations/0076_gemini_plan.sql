-- atlas: foreign_keys off
-- Gemini plan subscriptions (task #415): a Google account's Gemini plan joins the Claude plan and ChatGPT plan
-- accounts, through Antigravity's public OAuth client over the Code Assist backend. Two CHECK constraints widen
-- (SQLite can't change one in place): plan_accounts gains the 'gemini' provider, models the 'gemini' model provider.
-- Accounts appear on sign-in, so nothing is migrated; agents keep their model ids.
CREATE TABLE plan_accounts_new (
  id           TEXT PRIMARY KEY,
  provider     TEXT NOT NULL CHECK (provider IN ('claude_plan', 'chatgpt', 'gemini')),
  label        TEXT NOT NULL,
  position     INTEGER NOT NULL,
  secret       TEXT NOT NULL UNIQUE,
  -- Claude: the OAuth client the tokens belong to. ChatGPT: this account's issued registration (oaiapp_…).
  -- Gemini: Google's public client the tokens belong to (constant, kept for parity).
  client_id    TEXT,
  subject      TEXT,
  email        TEXT,
  scopes       TEXT,
  expires_at   TEXT,
  signed_in_at TEXT,
  last_used_at TEXT,
  -- Usage limit: paused since paused_at, until paused_until (NULL = until the user resumes).
  paused_at    TEXT,
  paused_until TEXT,
  last_error   TEXT,
  -- The plan's usage windows from the latest response (JSON PlanQuota), and the raw limit headers (for checking).
  quota        TEXT,
  quota_raw    TEXT,
  created_at   TEXT NOT NULL
);
INSERT INTO plan_accounts_new SELECT * FROM plan_accounts;
DROP TABLE plan_accounts;
ALTER TABLE plan_accounts_new RENAME TO plan_accounts;

CREATE TABLE models_new (
  id             TEXT PRIMARY KEY,
  provider       TEXT NOT NULL CHECK (provider IN ('anthropic', 'openai_compat', 'chatgpt', 'claude_plan', 'gemini')),
  name           TEXT NOT NULL,
  base_url       TEXT,
  credential_env TEXT,
  max_tokens     INTEGER NOT NULL DEFAULT 16000,
  verified_at    TEXT,
  last_error     TEXT,
  context_window INTEGER NOT NULL DEFAULT 200000
);
INSERT INTO models_new (id, provider, name, base_url, credential_env, max_tokens, verified_at, last_error, context_window)
  SELECT id, provider, name, base_url, credential_env, max_tokens, verified_at, last_error, context_window FROM models;
DROP TABLE models;
ALTER TABLE models_new RENAME TO models;
