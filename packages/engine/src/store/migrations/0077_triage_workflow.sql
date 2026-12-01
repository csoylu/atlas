-- Triage is each project's default « Triage » workflow (#423, design §7, §9), no longer the dispatcher's own path.
--
-- projects.triage_seeded: the project's Triage workflow was made once (at the engine start after this update, or when
-- the project is created), its agent step's agent copied from the lead then. A Triage workflow Master deletes is not
-- made again by itself (« Turn it on » does).
ALTER TABLE projects ADD COLUMN triage_seeded INTEGER NOT NULL DEFAULT 0;
