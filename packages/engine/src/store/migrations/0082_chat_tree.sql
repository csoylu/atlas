-- #542 (Atlas v2 phase 1): chats start sub-agents that run as child chats. A child is a direct chat of the parent's
-- project, run by the parent's agent (outside its work slot), linked here to the chat that started it. `depth`: 1 for a
-- child of a chat Master opened, 2 for a grandchild (the limit). `workspace`: its own folder (a git worktree of the
-- project's checkout on its own branch, or a plain folder), made before its first run: `workspace_state` pending →
-- ready | failed (`workspace_error`).
CREATE TABLE chat_children (
  chat_id         TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  parent_id       TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  depth           INTEGER NOT NULL,
  workspace       TEXT,
  branch          TEXT,
  workspace_state TEXT NOT NULL DEFAULT 'pending',
  workspace_error TEXT,
  -- The parent's agent_run call that made it: a kill before that call's result was stored still answers it (no twin).
  tool_use_id     TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX chat_children_parent ON chat_children(parent_id);

-- The tree's outbox: a chat owes a turn because of a message of the tree (a parent's prompt to a child, a child's
-- result or message_parent note in its parent, Master writing in a child). Written in the transaction of that message;
-- `woken_at` is set once a run started on the chat (or nothing was owed any more, or the chat is gone or stopped), so a
-- restart wakes what a kill left unwoken and never twice. `run_id`: the child run whose end delivered a result (one
-- result per run, whatever happens). `tool_use_id`: the agent_run or message_parent call that wrote it (see chat_children).
CREATE TABLE chat_wakes (
  id         INTEGER PRIMARY KEY,
  chat_id    TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL,
  from_chat  TEXT,
  message_id TEXT,
  run_id     TEXT UNIQUE,
  tool_use_id TEXT,
  at         TEXT NOT NULL,
  woken_at   TEXT
);
CREATE INDEX chat_wakes_open ON chat_wakes(woken_at);
