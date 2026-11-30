/**
 * The words Atlas writes around a message between agents (#441). The agents read them as they are; the chat reads them
 * back to draw a card. Stored messages keep every older form, so each parser reads them all.
 */

/** A received message: who sent it, from where (« task #12 », « main chat », an old raw « task c_1234abcd »), its words. */
export interface ExchangePrefix {
  kind: 'agent' | 'task';
  from: string;
  /** « #12 », « main chat », or an old chat id « c_1234abcd ». */
  where: string;
  text: string;
}

// agent_message (#96): « [message from @x (task #12); your answer is sent back to them] … », or « (main chat) ».
const AGENT = /^\[message from @([\w.-]+) \((?:task (#\d+|c_[0-9a-f]{8})|(main chat))\); your answer is sent back to them\]\s*([\s\S]*)$/;
// task_message: « [from @x, task #12] … »; older « card #12 » and « task c_1234abcd »; since #441 « [from @x, main chat] ».
const TASK = /^\[from @([\w.-]+), (?:(?:card|task) (#\d+|c_[0-9a-f]{8})|(main chat))\]\s*([\s\S]*)$/;

export function parseExchangePrefix(text: string): ExchangePrefix | null {
  const t = text.trimStart();
  const a = AGENT.exec(t);
  if (a) return { kind: 'agent', from: a[1]!, where: a[2] ?? a[3]!, text: a[4]! };
  const m = TASK.exec(t);
  if (m) return { kind: 'task', from: m[1]!, where: m[2] ?? m[3]!, text: m[4]! };
  return null;
}

/** The words of a received message without Atlas's prefix (as they are when there is none). */
export const stripExchangePrefix = (text: string): string => parseExchangePrefix(text)?.text ?? text;

/** The note an agent_message's answer leaves in the sender's chat (dispatcher.deliverAgentMessages). */
export interface ExchangeReply {
  from: string;
  state: 'answered' | 'failed' | 'gone';
  /** The answer's words, or why there is none. */
  text: string;
}

const REPLY = /^reply from @([\w.-]+): ([\s\S]*)$/;
const NO_ANSWER = /^@([\w.-]+) could not answer: ([\s\S]*?)\.?$/;
export const GONE_REASON = 'the conversation your message went to was deleted';

export function parseExchangeReply(text: string): ExchangeReply | null {
  const t = text.trim();
  const r = REPLY.exec(t);
  if (r) return { from: r[1]!, state: 'answered', text: r[2]! };
  const n = NO_ANSWER.exec(t);
  if (n) return { from: n[1]!, state: n[2] === GONE_REASON ? 'gone' : 'failed', text: n[2]! };
  return null;
}
