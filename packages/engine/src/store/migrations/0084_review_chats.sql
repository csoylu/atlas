-- #549 (Atlas v2 phase 2): a sub-agent chat's PR goes through its project's Review workflow. Its review step runs in a
-- fresh chat, « Review · PR N », a child of the chat whose PR it reviews: `review_pr` is that PR's url (null for a
-- sub-agent started by agent_run). A review chat works in its agent's own workspace (no folder of its own), has no tree
-- tools and gets pr_validate on that PR only.
ALTER TABLE chat_children ADD COLUMN review_pr TEXT;
