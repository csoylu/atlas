-- atlas: foreign_keys off
-- #562 (Atlas v2): named agents go (0088 emptied their table); projects lose `lead` (it referenced agents) and
-- `triage_seeded` (no Triage workflows), so the table is made again.
-- projects without `lead` (it referenced agents) or `triage_seeded`.
CREATE TABLE projects_new (
  id            TEXT PRIMARY KEY,                       -- a slug of the first name ('atlas'), never changes
  name          TEXT NOT NULL,
  repo          TEXT,                                   -- GitHub owner/name; fixed once set
  colour        INTEGER NOT NULL,                       -- hue 0-359 from PROJECT_HUES (shared)
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at    TEXT NOT NULL,
  archived_at   TEXT,
  ci_job        TEXT,
  review_seeded INTEGER NOT NULL DEFAULT 0,
  network       TEXT NOT NULL DEFAULT 'on' CHECK (network IN ('on', 'hosts', 'off')),
  allowed_hosts TEXT NOT NULL DEFAULT '[]',
  instructions  TEXT NOT NULL DEFAULT '',
  default_model TEXT
);
INSERT INTO projects_new (id, name, repo, colour, status, created_at, archived_at, ci_job, review_seeded, network, allowed_hosts, instructions, default_model)
  SELECT id, name, repo, colour, status, created_at, archived_at, ci_job, review_seeded, network, allowed_hosts, instructions, default_model FROM projects;
DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;
DROP TABLE agents;
