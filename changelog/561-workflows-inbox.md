## Changed · #561 · Workflow steps now pick a model and run in their own chats, approvals and failures land in the Inbox with no task card, and a new project's Review workflow stays off until you pick its review model and how PRs merge.

- A chat step picks a model and effort and works in a new chat each run, one chat that keeps its history, or the run's own chat; run chats stay out of the sidebar and show in the workflow's runs.
- The Review workflow's trigger reads « When a chat asks for review »; its review runs in « Review · PR N » under the asking chat; the merge step merges by itself or after your Accept.
- The Inbox lists a chat's question with one-tap answers, a PR waiting for your Accept, a workflow approval (a command step shows its command, secrets and network) and a failed run with its reason.
