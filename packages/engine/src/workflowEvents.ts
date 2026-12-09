import type { Db } from './store/db.ts';

/**
 * Chat and pull request events for workflows (#258, design §9). Written into `workflow_events` by the code that makes
 * the change, inside its transaction (rule 2), and consumed by Workflows.tick, which deletes each event in the same
 * transaction as the runs it started: an event fires its workflows exactly once, whatever the instant of a kill.
 * Nothing is written while no enabled workflow listens to that kind of event, so the table stays empty when unused.
 */

export type EventSource = 'task' | 'pr';

/** The chat's state when the event happened (what filters look at), plus what the event says. */
export interface EventData {
  by: string | null;
  from: string | null;
  to: string | null;
  status: string;
  assignee: string | null;
  /** blocked: the reason; review_requested: the handoff. */
  text?: string | null;
  /** PR events: the PR as read then. */
  pr?: PrSnapshot;
  /** ci_finished / validated: success or failure. */
  result?: string | null;
}
export interface PrSnapshot {
  url: string;
  repo: string;
  number: number;
  branch: string | null;
  base: string | null;
  head: string | null;
  state: string;
  ci: string | null;
}

export function listening(db: Db, source: EventSource): boolean {
  return !!db
    .prepare("SELECT 1 FROM workflows w JOIN workflow_nodes n ON n.workflow_id = w.id AND n.kind = 'trigger' WHERE w.enabled = 1 AND json_extract(n.config, '$.kind') = ? LIMIT 1")
    .get(source);
}

interface CardState {
  status: string;
  assignee: string | null;
  project_id: string;
}
const cardState = (db: Db, cardId: string) => db.prepare('SELECT status, assignee, project_id FROM cards WHERE id = ?').get(cardId) as CardState | undefined;

function insert(db: Db, source: EventSource, name: string, cardId: string, project: string, prUrl: string | null, data: EventData): void {
  db.prepare('INSERT INTO workflow_events (at, source, name, card_id, project_id, pr_url, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    new Date().toISOString(),
    source,
    name,
    cardId,
    project,
    prUrl,
    JSON.stringify(data),
  );
}

/**
 * A chat event (card_events kind and payload, as Kanban writes it) as the trigger event it means (#562): only
 * `review_requested` (a chat's pr_link), so its project's Review workflow runs on its PR. The trigger kind stays
 * 'task' in stored graphs (« When a chat asks for review »).
 */
export function recordChatEvent(db: Db, cardId: string, kind: string, payload: unknown): void {
  if (kind !== 'review_requested' || !listening(db, 'task')) return;
  const p = (payload ?? {}) as { by?: string; summary?: string };
  const c = cardState(db, cardId);
  if (!c || !isSubAgentChat(db, cardId)) return;
  insert(db, 'task', 'review_requested', cardId, c.project_id, null, { by: p.by ?? null, from: null, to: null, status: c.status, assignee: c.assignee, text: p.summary ?? null });
}

/**
 * A chat whose PR a Review workflow takes (#561: « When a chat asks for review »): any chat but a review chat (#549).
 */
export function isSubAgentChat(db: Db, cardId: string): boolean {
  return !db.prepare('SELECT 1 FROM chat_children WHERE chat_id = ? AND review_pr IS NOT NULL').get(cardId);
}

/** A PR event of a chat's linked PR (inside the transaction that stored what GitHub said). */
export function recordPrEvent(db: Db, cardId: string, name: string, pr: PrSnapshot, extra: { result?: string | null; by?: string | null } = {}): void {
  if (!listening(db, 'pr')) return;
  const c = cardState(db, cardId);
  if (!c) return;
  insert(db, 'pr', name, cardId, c.project_id, pr.url, { by: extra.by ?? 'github', from: null, to: null, status: c.status, assignee: c.assignee, pr, result: extra.result ?? null });
}
