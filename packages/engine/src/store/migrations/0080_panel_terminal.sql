-- Master's terminal as a tab of a chat's pane (#506, one per chat). Only the tab is stored: the shell lives in the
-- desktop app's main process, and nothing it shows or runs is ever written here (after a restart the tab opens a new
-- shell).
CREATE TABLE panel_terminal (
  chat_id    TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  opened_by  TEXT NOT NULL,
  opened_at  TEXT NOT NULL,
  focused_at TEXT NOT NULL,
  pos        INTEGER NOT NULL
);
