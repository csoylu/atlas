-- #561 (Atlas v2 build 3/4): workflows without tasks or named agents.
-- A chat a workflow's model step opened (« a new chat each run », « one chat that keeps its history »): run as the
-- built-in `chat` in the workflow's project, kept out of the sidebar, shown in the workflow's Runs and in the Inbox
-- when it needs Master (decision 1a). The workflow may be deleted later: its chats stay.
CREATE TABLE workflow_chats (
  chat_id     TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
-- A failed run is in the Inbox (Needs you) until Master dismisses it. Runs that failed before this one are not news.
ALTER TABLE workflow_runs ADD COLUMN dismissed_at TEXT;
UPDATE workflow_runs SET dismissed_at = COALESCE(ended_at, started_at) WHERE state = 'failed';
-- Its Inbox row (the unread mark and the desktop notification): kind workflow.failed.
ALTER TABLE workflow_runs ADD COLUMN note_id INTEGER;
