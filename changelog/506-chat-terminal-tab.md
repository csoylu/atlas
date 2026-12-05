## Added · #506 · In the desktop app, a chat's side panel can open your own terminal, a shell in the chat agent's workspace that no agent can see or use.

- The Terminal icon (and the empty panel's « Terminal ») opens it, or switches to it: one per chat.
- It is your own shell ($SHELL), not sandboxed. It talks to the window directly, never through the engine, and nothing it shows is stored or sent to a model.
- Row 2: the shell, its folder, « New shell » or « Running », Restart and ⋯.
- After Atlas restarts, the tab comes back as a new blank shell and says so.
- Not in server mode or on a phone.
