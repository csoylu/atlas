-- Projects as briefs (#559, Atlas v2 build 1/4): what every run in a project starts from, set on the project's page.
-- `instructions`: free text added to the prompt of every run in the project (a repo's AGENTS.md / CLAUDE.md is still
-- read from the workspace). `default_model`: the model of a chat with no model of its own, before the agent's; a model
-- in use as one can't be removed (models.ts), like an agent's.
ALTER TABLE projects ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN default_model TEXT;

-- Secrets granted to projects: a run in the project gets them, whatever agent runs it; never a run of another project.
-- A global secret (secrets.project NULL) may be granted to several projects (GH_TOKEN); a project's own secret only to
-- that project. Grants to agents (secrets.grant_to / agents) keep working alongside until named agents go (#559 task 4).
CREATE TABLE secret_projects (
  secret     TEXT NOT NULL REFERENCES secrets(name) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  granted_at TEXT NOT NULL,
  PRIMARY KEY (secret, project_id)
);
CREATE INDEX secret_projects_project ON secret_projects(project_id);
