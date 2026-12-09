import { randomUUID } from 'node:crypto';
import {
  CHAT_AGENT,
  FREE_PROJECT,
  isPaneLine,
  UpdateCard,
  type Card,
  type ContentBlock,
  type Message,
  type PaneSees,
  type TodoItem,
  parseComment,
  parseQuote,
} from '@atlas/shared';
import type { Db } from './store/db.ts';
import type { Bus } from './events.ts';
import { insertNotification, type NewNotification } from './notifications.ts';
import { stripData } from './images.ts';
import { cardPrs, parsePrUrl } from './prs.ts';
import { recordChatEvent, recordPrEvent } from './workflowEvents.ts';
import { assertActive, cardModel, projectRow, resolveProject } from './projects.ts';

/*
 * Chats (Atlas v2, #562): the rows of table `cards` (the name stays from the task board, which is gone). Every chat is
 * run as CHAT_AGENT (`assignee`), in a project or free (FREE_PROJECT, decision 5a); a sub-agent chat hangs under the
 * chat that started it (chat_children, children.ts). A chat is 'done' (open) or 'archived'.
 */
interface CardRow {
  id: string;
  title: string;
  status: Card['status'];
  conversation_id: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  model_id: string | null;
  effort: Card['effort'];
  project_id: string;
}
interface MessageRow {
  id: string;
  conversation_id: string;
  seq: number;
  role: 'user' | 'assistant';
  author: string;
  content: string;
  at: string;
  rewind_id?: string | null;
  pane?: string | null;
}

export class NotFoundError extends Error {}
/** A request that is understood but not allowed: HTTP 409. */
export class ConflictError extends Error {}
/** A value that can't work (bad cron expression, a time in the past…): HTTP 400. */
export class InvalidError extends Error {}

const toMessage = (r: MessageRow): Message => ({
  id: r.id,
  conversationId: r.conversation_id,
  seq: r.seq,
  role: r.role,
  author: r.author,
  content: JSON.parse(r.content) as ContentBlock[],
  at: r.at,
  ...(r.rewind_id ? { rewound: true } : {}),
  ...(r.pane ? { pane: JSON.parse(r.pane) as PaneSees } : {}),
});

const shortId = () => 'c_' + randomUUID().slice(0, 8);
/** Title of a chat before the user's first message. */
export const NEW_CHAT = 'New chat';
/** A chat's title from the user's first message: its start, cut at a word under 60 characters. */
export const chatTitle = (text: string): string => {
  if (text.length <= 60) return text;
  const cut = text.slice(0, 60);
  return (cut.lastIndexOf(' ') > 30 ? cut.slice(0, cut.lastIndexOf(' ')) : cut) + '…';
};
/** The user's message that has a chat renamed by the model, from the conversation so far. */
export const RENAME_AT = 3;

export class Kanban {
  /** Set by the engine: the plain-words reason a chat isn't moving (a sub-agent queued, its folder being made). */
  waitingReason: (card: Card) => string | null = () => null;
  /** Chats whose title the model is generating right now (in memory: a restart just keeps the old title). */
  private naming = new Set<string>();
  /** Events to send once the current transaction has committed. */
  private afterCommit: (() => void)[] = [];

  constructor(
    private db: Db,
    private bus: Bus,
  ) {}

  /** The model a chat runs on: its own, else its project's default. null = the app's default. */
  modelOf(card: Pick<Card, 'modelId' | 'projectId'>): string | null {
    return cardModel(this.db, card);
  }

  private toCard(r: CardRow): Card {
    const card: Card = {
      id: r.id,
      title: r.title,
      status: r.status,
      waiting: null,
      conversationId: r.conversation_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      modelId: r.model_id,
      effort: r.effort,
      naming: this.naming.has(r.id),
      working: !!this.db.prepare("SELECT 1 FROM runs WHERE card_id = ? AND status = 'running'").get(r.id),
      ...this.readState(r),
      parentChat: (this.db.prepare('SELECT parent_id FROM chat_children WHERE chat_id = ?').pluck().get(r.id) as string | undefined) ?? null,
      // A review chat (#549) or a chat a workflow's model step opened (#561, decision 1a): not in the sidebar.
      runChat: !!this.db.prepare('SELECT 1 FROM chat_children WHERE chat_id = ? AND review_pr IS NOT NULL UNION ALL SELECT 1 FROM workflow_chats WHERE chat_id = ?').get(r.id, r.id),
      prs: cardPrs(this.db, r.id),
      projectId: r.project_id,
    };
    card.waiting = this.waitingReason(card);
    return card;
  }

  /** A chat's read state (#338, chatReads.ts): unread while its last final reply is after what Master has seen. */
  private readState(r: CardRow): { unread: boolean; readSeq: number } {
    const row = this.db.prepare('SELECT reply_seq, read_seq FROM chat_reads WHERE card_id = ?').get(r.id) as { reply_seq: number; read_seq: number } | undefined;
    return { unread: !!row && row.reply_seq > row.read_seq, readSeq: row?.read_seq ?? 0 };
  }

  /** The chat id for a reference: its id (c_1a2b3c4d). Old task numbers (#12) went with the board. */
  resolve(ref: string): string {
    const id = ref.trim();
    if (!this.db.prepare('SELECT 1 FROM cards WHERE id = ?').get(id)) throw new NotFoundError(`chat ${ref} not found`);
    return id;
  }

  /** How a chat is named in text: « chat “title” » (its id if it is gone). */
  ref(id: string): string {
    const r = this.db.prepare('SELECT title FROM cards WHERE id = ?').get(id) as { title: string } | undefined;
    return r ? `chat “${r.title}”` : id;
  }

  get(id: string): Card {
    const row = this.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as CardRow | undefined;
    if (!row) throw new NotFoundError(`chat ${id} not found`);
    return this.toCard(row);
  }

  /** A new chat row inside the caller's transaction: run as CHAT_AGENT, in `projectId` (already resolved). */
  private insert(projectId: string, by: string): Card {
    const now = new Date().toISOString();
    const id = shortId();
    const conv = 'conv_' + id;
    assertActive(this.db, projectId, 'it takes no new chat');
    this.db.prepare("INSERT INTO conversations (id, agent_id, kind) VALUES (?, ?, 'chat')").run(conv, CHAT_AGENT);
    this.db
      .prepare(
        `INSERT INTO cards (id, title, body, status, assignee, priority, board, conversation_id, created_by, created_at, updated_at, project_id)
         VALUES (?, ?, '', 'done', ?, 0, 'direct', ?, ?, ?, ?, ?)`,
      )
      .run(id, NEW_CHAT, CHAT_AGENT, conv, by, now, now, projectId);
    this.event(id, 'created', { by });
    return this.get(id);
  }

  /**
   * A new chat Master opens (#560): in `projectId`, or free (null: the hidden free project, decision 5a). Its own folder
   * is made before its first run (chat_spaces, pending: ChatSpaces.prepare). Its title is NEW_CHAT until the user's first
   * message names it (appendMessage).
   */
  newChat(projectId: string | null): Card {
    const project = projectId === null ? FREE_PROJECT : resolveProject(this.db, projectId);
    const id = this.db
      .transaction(() => {
        const c = this.insert(project, 'user');
        this.db.prepare("INSERT INTO chat_spaces (chat_id, state, created_at) VALUES (?, 'pending', ?)").run(c.id, new Date().toISOString());
        return c.id;
      })
      .immediate();
    this.onNewChat(id);
    return this.emit(id);
  }
  /** Set by the engine (#560): start making a new chat's folder. */
  onNewChat: (chatId: string) => void = () => {};

  /**
   * A sub-agent chat (#542) or a workflow step's chat (#561), inside the caller's transaction (children.ts writes its
   * link, first message and wake in the same one): a chat of `projectId` on `modelId` (null = the project's default).
   */
  insertChildChat(projectId: string, modelId: string | null, by: string): Card {
    const c = this.insert(projectId, by);
    if (modelId) this.db.prepare('UPDATE cards SET model_id = ? WHERE id = ?').run(modelId, c.id);
    return this.get(c.id);
  }

  /** A message in a chat inside the caller's transaction (#542); `emitStored` it after the commit. */
  insertInTx(cardId: string, role: 'user' | 'assistant', author: string, content: ContentBlock[]): { id: string; seq: number } {
    const id = this.insertMessage(this.get(cardId), role, author, content, null);
    return { id, seq: this.db.prepare('SELECT seq FROM messages WHERE id = ?').pluck().get(id) as number };
  }

  /** Tell the UI about a message stored by insertInTx (its chat refreshed too). */
  emitStored(messageId: string, cardId: string): void {
    this.emitMessage(messageId, this.get(cardId));
  }

  /** Set by the chat tree (#542): inside a chat's archive transaction, stop what runs below it. */
  onChatArchive: (chatId: string) => void = () => {};

  /**
   * Chats, latest activity first (a message bumps a chat's updated_at). `project`: that project's; else those of active
   * projects (`archivedProjects`: all).
   */
  directs(opts: { project?: string; archivedProjects?: boolean } = {}): Card[] {
    const scope = opts.project ? 'AND project_id = ?' : opts.archivedProjects ? '' : "AND project_id IN (SELECT id FROM projects WHERE status = 'active')";
    return (
      this.db.prepare(`SELECT id FROM cards WHERE status != 'archived' ${scope} ORDER BY updated_at DESC, created_at DESC`).all(...(opts.project ? [opts.project] : [])) as {
        id: string;
      }[]
    ).map((r) => this.get(r.id));
  }

  /** A chat's model, effort or title, or archive it (out of the sidebar; the row stays, searchable). */
  update(id: string, patch: UpdateCard, by: string): Card {
    const p = UpdateCard.parse(patch);
    const before = this.get(id);
    const cols: Record<string, unknown> = {};
    if (p.title !== undefined) cols.title = p.title;
    if (p.status !== undefined) cols.status = p.status;
    if (p.modelId !== undefined) cols.model_id = p.modelId;
    if (p.effort !== undefined) cols.effort = p.effort;
    if (Object.keys(cols).length === 0) return before;
    this.tx(() => {
      assertActive(this.db, before.projectId, 'this chat');
      if (p.modelId && !this.db.prepare('SELECT 1 FROM models WHERE id = ?').get(p.modelId)) throw new ConflictError(`model ${p.modelId} does not exist`);
      // Picking a chat's model or effort isn't activity: it must not move the chat up the history.
      if (Object.keys(cols).some((k) => k !== 'model_id' && k !== 'effort')) cols.updated_at = new Date().toISOString();
      const set = Object.keys(cols).map((k) => `${k} = @${k}`).join(', ');
      this.db.prepare(`UPDATE cards SET ${set} WHERE id = @id`).run({ ...cols, id });
      if (p.status === 'archived' && before.status !== 'archived') this.onChatArchive(id);
      this.event(id, 'edited', { by, fields: Object.keys(p) });
    });
    return this.emit(id);
  }

  /**
   * pr_link (#544): a chat links its pull requests, the proof on its result card, read from GitHub (prs.ts). It is the
   * chat's review request (#549): in the same transaction, `review_requested` (the project's Review workflow starts on
   * it) and the PRs' « opened ». Linking again (after a push) reads it afresh and starts a new round. `tests`: the
   * chat's own line on its tests.
   */
  linkChatPrs(id: string, urls: string[], tests: string | null): Card {
    const before = this.get(id);
    if (this.db.prepare('SELECT 1 FROM chat_children WHERE chat_id = ? AND review_pr IS NOT NULL').get(id)) throw new InvalidError('a review chat gives its verdict with pr_validate, not pr_link');
    if (before.status === 'archived') throw new ConflictError('this chat is archived');
    const prs = urls.map(parsePrUrl);
    const project = projectRow(this.db, before.projectId);
    if (!project.repo) throw new InvalidError(`project ${project.name} has no GitHub repo: set it on the project's page before linking a pull request`);
    const stray = prs.filter((p) => p.repo.toLowerCase() !== project.repo!.toLowerCase());
    if (stray.length) throw new InvalidError(`${stray.map((p) => p.url).join(', ')} ${stray.length > 1 ? 'are' : 'is'} not in ${project.repo}, the repo of project ${project.name}: open the PR there`);
    const now = new Date().toISOString();
    this.tx(() => {
      assertActive(this.db, before.projectId, 'this chat');
      for (const pr of prs)
        this.db
          .prepare(
            `INSERT INTO card_prs (card_id, repo, number, url, linked_at, tests) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (card_id, repo, number) DO UPDATE SET tests = COALESCE(excluded.tests, tests), reviewed_sha = NULL, failed_sha = NULL, ci = NULL,
               ci_failed_name = NULL, ci_failed_url = NULL, mergeable = NULL, qa = NULL, qa_description = NULL, checked_at = NULL`,
          )
          .run(id, pr.repo, pr.number, pr.url, now, tests);
      this.event(id, 'prs_linked', { by: CHAT_AGENT, prs: prs.map((p) => p.url) });
      this.event(id, 'review_requested', { by: CHAT_AGENT, summary: tests, prs: prs.map((p) => p.url) });
      for (const pr of prs) recordPrEvent(this.db, id, 'opened', { url: pr.url, repo: pr.repo, number: pr.number, branch: null, base: null, head: null, state: 'open', ci: null }, { by: CHAT_AGENT });
    });
    return this.emit(id);
  }

  private notify(n: NewNotification): void {
    const created = insertNotification(this.db, n);
    this.afterCommit.push(() => this.bus.emit({ type: 'notification.created', notification: created }));
  }

  /** A notification of its own, in its own transaction. */
  notifyNow(n: NewNotification): void {
    this.tx(() => this.notify(n));
  }

  /** Re-send a chat to the UI (its computed fields may have changed). */
  emit(id: string): Card {
    const card = this.get(id);
    this.bus.emit({ type: 'card.updated', card });
    return card;
  }

  /**
   * A chat's messages. Reads the conversation id directly: get() computes `waiting`, which may read messages. Messages
   * hidden by a rewind are left out unless `rewound` (history_search, marked `rewound: true`).
   */
  messages(cardId: string, o: { rewound?: boolean } = {}): Message[] {
    const row = this.db.prepare('SELECT conversation_id FROM cards WHERE id = ?').get(cardId) as { conversation_id: string } | undefined;
    if (!row) throw new NotFoundError(`chat ${cardId} not found`);
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE conversation_id = ? ${o.rewound ? '' : 'AND rewind_id IS NULL'} ORDER BY seq`)
      .all(row.conversation_id) as MessageRow[];
    return rows.map(toMessage);
  }

  /** The chat's todo list (todo_write); empty if none. */
  todos(cardId: string): TodoItem[] {
    const row = this.db
      .prepare('SELECT v.todos FROM cards c JOIN conversations v ON v.id = c.conversation_id WHERE c.id = ?')
      .get(cardId) as { todos: string | null } | undefined;
    if (!row) throw new NotFoundError(`chat ${cardId} not found`);
    return row.todos ? (JSON.parse(row.todos) as TodoItem[]) : [];
  }

  /** Replace the todo list (todo_write always sends the whole list). */
  setTodos(cardId: string, todos: TodoItem[]): void {
    const r = this.db
      .prepare('UPDATE conversations SET todos = ? WHERE id = (SELECT conversation_id FROM cards WHERE id = ?)')
      .run(JSON.stringify(todos), cardId);
    if (!r.changes) throw new NotFoundError(`chat ${cardId} not found`);
  }

  /** Append a message to a chat. */
  appendMessage(
    cardId: string,
    role: 'user' | 'assistant',
    author: string,
    content: ContentBlock[],
    contextUpto: number | null = null,
    /** Master's message: the pane tab open when it was sent (#305). */
    pane: PaneSees | null = null,
  ): Message {
    const card = this.get(cardId);
    const id = this.db.transaction(() => this.insertMessage(card, role, author, content, contextUpto, pane))();
    return this.emitMessage(id, card);
  }

  /** Insert a message (no transaction, no event: the caller holds the transaction and emits after the commit). */
  private insertMessage(card: Card, role: 'user' | 'assistant', author: string, content: ContentBlock[], contextUpto: number | null, pane: PaneSees | null = null): string {
    const id = 'm_' + randomUUID();
    const { next } = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE conversation_id = ?')
      .get(card.conversationId) as { next: number };
    this.db
      .prepare('INSERT INTO messages (id, conversation_id, seq, role, author, content, at, context_upto, pane) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, card.conversationId, next, role, author, JSON.stringify(stripData(content)), new Date().toISOString(), contextUpto, pane ? JSON.stringify(pane) : null);
    // The latest chat goes first, and the user's first message names a new chat. Comments (#304) name it by their
    // words, not by their place lines; the pane line (#305) never names it. Quotes (#367) by their note, else the passage.
    const quote = (t: string) => {
      const q = parseQuote(t);
      return q ? q.note || q.passage : null;
    };
    const words = (b: (typeof content)[number]) => (b.type !== 'text' || isPaneLine(b.text) ? '' : (parseComment(b.text)?.comment ?? quote(b.text) ?? b.text));
    const plain = content.filter((b) => b.type === 'text' && !isPaneLine(b.text) && !parseComment(b.text) && !parseQuote(b.text));
    const text = (plain.length ? plain : content).map(words).join(' ').replace(/\s+/g, ' ').trim();
    const title = card.title === NEW_CHAT && role === 'user' && author !== 'system' && text ? chatTitle(text) : card.title;
    this.db.prepare('UPDATE cards SET title = ?, updated_at = ? WHERE id = ?').run(title, new Date().toISOString(), card.id);
    return id;
  }

  private emitMessage(id: string, card: Card): Message {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow;
    const message = toMessage(row);
    this.bus.emit({ type: 'message.appended', message });
    this.emit(card.id);
    return message;
  }

  /** A transaction whose events are sent after it commits (and dropped if it rolls back). */
  private tx(fn: () => void): void {
    try {
      this.db.transaction(fn)();
    } catch (e) {
      this.afterCommit = [];
      throw e;
    }
    const todo = this.afterCommit;
    this.afterCommit = [];
    for (const f of todo) f();
  }

  /** Mark a chat as being named by the model (shown in the UI), or done. */
  setNaming(cardId: string, on: boolean): void {
    if (on) this.naming.add(cardId);
    else this.naming.delete(cardId);
    this.emit(cardId);
  }

  /** Give a chat its generated title (once: recorded as a 'renamed' event). Keeps its place in the history. */
  renameChat(cardId: string, title: string): void {
    this.db.prepare('UPDATE cards SET title = ? WHERE id = ?').run(title, cardId);
    this.event(cardId, 'renamed', { title });
  }

  /** Time of the latest event of a kind on a chat, or '' if none. */
  lastEventAt(cardId: string, kind: string): string {
    const r = this.db.prepare('SELECT MAX(at) AS at FROM card_events WHERE card_id = ? AND kind = ?').get(cardId, kind) as { at: string | null };
    return r.at ?? '';
  }

  /** How many events of a kind a chat has. */
  eventCount(cardId: string, kind: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM card_events WHERE card_id = ? AND kind = ?').get(cardId, kind) as { n: number }).n;
  }

  event(cardId: string, kind: string, payload: unknown): void {
    this.db
      .prepare('INSERT INTO card_events (card_id, at, kind, payload) VALUES (?, ?, ?, ?)')
      .run(cardId, new Date().toISOString(), kind, JSON.stringify(payload));
    // The chat events workflows start on (#258, #561), in the same transaction as the change.
    recordChatEvent(this.db, cardId, kind, payload);
  }
}
