import type { ChildAsk } from '@atlas/shared';
import type { Db } from './store/db.ts';

/**
 * A sub-agent chat's questions to Master (#544, chat_asks): read by the tree (its card in the parent) and the Inbox
 * (Needs you). Written by children.ts (ask_user, and Master's answer).
 */

interface Row {
  id: number;
  chat_id: string;
  question: string;
  options: string;
  doc_id: string | null;
  at: string;
  answer: string | null;
  answered_at: string | null;
  doc_title: string | null;
  doc_kind: string | null;
  doc_version: number | null;
}

const SELECT = 'SELECT a.*, d.title AS doc_title, d.kind AS doc_kind, d.version AS doc_version FROM chat_asks a LEFT JOIN documents d ON d.id = a.doc_id';

const toAsk = (r: Row): ChildAsk => ({
  id: r.id,
  question: r.question,
  options: JSON.parse(r.options) as string[],
  artifact: r.doc_id && r.doc_title !== null ? { docId: r.doc_id, title: r.doc_title, kind: r.doc_kind ?? 'markdown', version: r.doc_version ?? 1 } : null,
  at: r.at,
  answer: r.answer,
  answeredAt: r.answered_at,
});

/** The chat's latest question, open or answered; null if it never asked. */
export function lastAsk(db: Db, chatId: string): ChildAsk | null {
  const r = db.prepare(`${SELECT} WHERE a.chat_id = ? ORDER BY a.id DESC LIMIT 1`).get(chatId) as Row | undefined;
  return r ? toAsk(r) : null;
}

/** The chat's open question, if any. */
export function openAsk(db: Db, chatId: string): ChildAsk | null {
  const r = db.prepare(`${SELECT} WHERE a.chat_id = ? AND a.answered_at IS NULL ORDER BY a.id DESC LIMIT 1`).get(chatId) as Row | undefined;
  return r ? toAsk(r) : null;
}

/** Every open question of a chat not archived, in an active project: Inbox → Needs you. */
export function openAsks(db: Db): { chatId: string; ask: ChildAsk }[] {
  const rows = db
    .prepare(
      `${SELECT} JOIN cards c ON c.id = a.chat_id WHERE a.answered_at IS NULL AND c.status != 'archived'
         AND c.project_id IN (SELECT id FROM projects WHERE status = 'active') ORDER BY a.id DESC`,
    )
    .all() as Row[];
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(r.chat_id) && seen.add(r.chat_id)).map((r) => ({ chatId: r.chat_id, ask: toAsk(r) }));
}
