-- The chat's pane as a workbench (#505, mockup #499): tasks and the Library open as tabs beside artifacts, files and the
-- browser, and every tab has a place in one strip (`pos`, ascending) so a link clicked inside a tab can open right
-- after it. Existing tabs keep their order: their position is their opening time in ms.
ALTER TABLE panel_tabs ADD COLUMN pos INTEGER;
ALTER TABLE panel_files ADD COLUMN pos INTEGER;
ALTER TABLE browser_tabs ADD COLUMN pos INTEGER;
UPDATE panel_tabs SET pos = CAST(ROUND((julianday(opened_at) - 2440587.5) * 86400000) AS INTEGER);
UPDATE panel_files SET pos = CAST(ROUND((julianday(opened_at) - 2440587.5) * 86400000) AS INTEGER);
UPDATE browser_tabs SET pos = CAST(ROUND((julianday(opened_at) - 2440587.5) * 86400000) AS INTEGER);

-- A task open in a chat's pane. No foreign key on the task: when it is deleted, Documents drops its tabs and tells
-- each chat's pane (a cascade would drop them silently).
CREATE TABLE panel_cards (
  chat_id    TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  card_id    TEXT NOT NULL,
  opened_by  TEXT NOT NULL,
  opened_at  TEXT NOT NULL,
  focused_at TEXT NOT NULL,
  pos        INTEGER NOT NULL,
  PRIMARY KEY (chat_id, card_id)
);

-- The project's Library as a tab of a chat's pane (one per chat).
CREATE TABLE panel_library (
  chat_id    TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  opened_by  TEXT NOT NULL,
  opened_at  TEXT NOT NULL,
  focused_at TEXT NOT NULL,
  pos        INTEGER NOT NULL
);
