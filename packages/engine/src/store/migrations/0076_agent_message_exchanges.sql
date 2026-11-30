-- Messages between agents as cards linked to their answers (#441). Each row is now an exchange the chat shows:
--   kind         'agent' (agent_message: answered back) or 'task' (task_message: one-way, read once the receiver's
--                reply had it in view). Task rows are never pending: reply_delivered_at is set when they are written.
--   tool_use_id  the sender's tool call (its line in the sender's chat); null on rows written before #441.
--   outcome      once replied: 'answered', 'failed' (error: the stored reason) or 'gone' (the receiver's chat was deleted).
ALTER TABLE agent_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE agent_messages ADD COLUMN tool_use_id TEXT;
ALTER TABLE agent_messages ADD COLUMN outcome TEXT;
ALTER TABLE agent_messages ADD COLUMN error TEXT;
CREATE INDEX agent_messages_from_card ON agent_messages(from_card);
CREATE INDEX agent_messages_to_card ON agent_messages(to_card);

-- Rows answered before #441: the outcome from the note the dispatcher wrote in the sender's chat.
UPDATE agent_messages SET outcome = (
  SELECT CASE
    WHEN t LIKE 'reply from @%' THEN 'answered'
    WHEN t LIKE '%could not answer: the conversation your message went to was deleted.' THEN 'gone'
    WHEN t LIKE '%could not answer: %' THEN 'failed'
  END
  FROM (
    SELECT json_extract(m.content, '$[0].text') AS t
    FROM messages m JOIN cards c ON c.conversation_id = m.conversation_id
    WHERE c.id = agent_messages.from_card AND m.seq = agent_messages.reply_seq
  )
)
WHERE replied_at IS NOT NULL AND reply_seq IS NOT NULL;
UPDATE agent_messages SET error = (
  SELECT substr(t, instr(t, 'could not answer: ') + 18, length(t) - instr(t, 'could not answer: ') - 18)
  FROM (
    SELECT json_extract(m.content, '$[0].text') AS t
    FROM messages m JOIN cards c ON c.conversation_id = m.conversation_id
    WHERE c.id = agent_messages.from_card AND m.seq = agent_messages.reply_seq
  )
)
WHERE outcome = 'failed';
