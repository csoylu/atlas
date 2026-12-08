## Added · #542 · Chats can start sub-agents with agent_run: each runs as a child chat in its own folder, reports back with its result, and stops with its parent.

The engine part of Atlas v2's first phase. In a chat, `agent_run` starts a sub-agent as a child chat of the same
project, at most two levels below your chat, and returns at once; the child works in its own git worktree (or folder),
and its final message comes back to the parent as a note that wakes it. A child asks its parent with `message_parent`,
and the parent answers with `agent_run` on that chat. At most 4 sub-agents run per project, the others wait with the
reason shown. Stopping or archiving a chat stops everything below it, and a restart at any instant loses nothing and
delivers nothing twice. The tree view in the UI comes in a separate task: for now a child is a normal chat.
