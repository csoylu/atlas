-- #562 (Atlas v2 build 4/4): tasks, the board and named agents go. The data is converted first, in this migration's
-- transaction, by store/v2cut.ts (db.ts runs it before this file, after copying the database to data/backups/).
-- Here: the tables only named agents and tasks used (agents itself goes in 0089, with projects.lead).
DROP TABLE agent_messages;
DROP TABLE card_counter;
DROP TABLE project_members;
-- Every run is a chat's now (no work or triage runs): the runs left (chats, workflow step chats) read as chat runs.
UPDATE runs SET kind = 'chat' WHERE kind != 'chat';
