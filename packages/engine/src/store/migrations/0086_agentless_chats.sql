-- #560 (Atlas v2 build 2/4): chats without a named agent. Such a chat runs as the built-in `chat` (CHAT_AGENT, not a row
-- of agents) in its project, or free. A free chat (decision 5a) belongs to the hidden project `free`: never listed, no
-- repo, no workflows, no secrets, only the global memory.
INSERT INTO projects (id, name, repo, lead, colour, status, created_at, review_seeded, triage_seeded)
VALUES ('free', 'Free chats', NULL, NULL, 0, 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1, 1);

-- The own folder of a root chat without a named agent (a sub-agent's is on chat_children): in a repo project a git
-- worktree of the project's checkout on its own branch, in a project without a repo the project's shared folder, for a
-- free chat its own scratch folder. Made before its first run: `state` pending → ready | failed (`error`).
CREATE TABLE chat_spaces (
  chat_id    TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  workspace  TEXT,
  branch     TEXT,
  state      TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'failed')),
  error      TEXT,
  created_at TEXT NOT NULL
);
