## Added · #441 · Messages between agents show as cards linked to their answers: who sent it, from where, its state (waiting, answered, read, no answer), and a jump to the answer and back.

- The receiver's chat: the raw `[from @x, task …]` and `[message from @x (…)]` prefixes become one « From [face] x · #ref » card, with markdown folded after 6 lines and a foot saying what happened next. The reply that went back gets « ↳ Sent back to x as the answer ».
- The sender's chat: the sent message leaves the steps box as its own « To [face] x · where » line, and the « reply from @x » note becomes an « Answer from x » card (« No answer from x » with the error when it failed), with « ↑ Re: your message » jumping back.
- task_message is recorded like agent_message (migration 0076) and writes « main chat » instead of a raw chat id; what the agents receive is unchanged.
