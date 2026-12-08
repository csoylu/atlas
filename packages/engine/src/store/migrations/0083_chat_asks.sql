-- #544 (Atlas v2 phase 1b): a sub-agent chat asks Master (ask_user): the question, its options (recommended first) and
-- an optional artifact to look at. Open while `answered_at` is null: the chat « waits for you », the question is in
-- Inbox → Needs you and on its card in the parent. Master's next message in the chat (a tapped option or own words) is
-- its answer, written in that message's transaction. `tool_use_id`: the ask_user call that wrote it (a kill before its
-- result was stored still answers it, no twin).
CREATE TABLE chat_asks (
  id          INTEGER PRIMARY KEY,
  chat_id     TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  question    TEXT NOT NULL,
  options     TEXT NOT NULL,
  doc_id      TEXT,
  tool_use_id TEXT UNIQUE,
  at          TEXT NOT NULL,
  answer      TEXT,
  answered_at TEXT
);
CREATE INDEX chat_asks_chat ON chat_asks(chat_id, answered_at);

-- A sub-agent chat links its pull requests (pr_link) in card_prs like a task (a chat is a card): the proof on its result
-- card. GitHub's size of the change, and the chat's own line on its tests.
ALTER TABLE card_prs ADD COLUMN additions INTEGER;
ALTER TABLE card_prs ADD COLUMN deletions INTEGER;
ALTER TABLE card_prs ADD COLUMN changed_files INTEGER;
ALTER TABLE card_prs ADD COLUMN tests TEXT;
