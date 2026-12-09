import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { CHAT_AGENT, FREE_PROJECT, type Card, type ChildChat, type ChildChatState, type ContentBlock, type Notification, type Run } from '@atlas/shared';
import type { Db } from './store/db.ts';
import type { Bus } from './events.ts';
import { ConflictError, InvalidError, NotFoundError, chatTitle, type Kanban } from './kanban.ts';
import { assertActive, filesRoot, freeChatsDir, projectFilesDir, projectRow, workspaceOf } from './projects.ts';
import type { Runner } from './runner.ts';
import { insertNotification } from './notifications.ts';
import { lastAsk, openAsk } from './asks.ts';

/**
 * The chat tree (#542, Atlas v2 phase 1, design §19). A direct chat starts sub-agents with agent_run: each is a child chat
 * of the parent's project, run by the parent's agent outside its work slot, in its own folder (a git worktree from
 * origin/main on its own branch, or a plain folder). Its turn's final message goes up to the parent as a result note and
 * wakes it; message_parent sends a note up mid-way; the parent answers with agent_run(chat). Every message of the tree
 * and the wake it owes are one transaction (chat_wakes, the outbox): `pump` starts what is owed, at most
 * MAX_RUNNING_CHILDREN children running per project, the rest waiting in order with the reason shown.
 */

/** Master's chat is depth 0; its children 1, their children 2. Deeper is refused. */
export const MAX_DEPTH = 2;
/** Children running at once in a project; more wait in order. */
export const MAX_RUNNING_CHILDREN = 4;
/** The folder of the agent's workspace that holds its children's folders (served, so not a dotfile). */
export const CHILD_DIR = 'atlas-chats';
/** Opens a parent's later message in a child (its first one is its job): the child tells it from Master's. */
export const PARENT_LEAD = '[From your parent chat, by agent_run:]';
/** The reason on the runs a tree stop ends. */
export const TREE_STOP = 'stopped with its parent chat';

interface LinkRow {
  chat_id: string;
  parent_id: string;
  depth: number;
  workspace: string | null;
  branch: string | null;
  workspace_state: 'pending' | 'ready' | 'failed';
  workspace_error: string | null;
  created_at: string;
  /** A review chat (#549): the url of the PR it reviews for its Review workflow; null for a sub-agent. */
  review_pr: string | null;
}
/** What ask_user answers (and a replay of it after a kill). */
export const ASKED = 'asked the user: your question is in their Inbox and on your card in the parent chat. End your turn now; their answer comes here as a new message and wakes you';

interface WakeRow {
  id: number;
  chat_id: string;
  reason: string;
  at: string;
}

export const childLink = (db: Db, chatId: string): LinkRow | undefined =>
  db.prepare('SELECT * FROM chat_children WHERE chat_id = ?').get(chatId) as LinkRow | undefined;

/**
 * Where a run on `card` works (#542): `dir` its working directory, `root` the agent's workspace in the card's project
 * (the sandbox's writable workspace and what `/api/files/<filesRoot>/` serves: a child's folder is inside it, and its
 * worktree writes the checkout's .git there). Any other card: `dir` is `root` (#214).
 */
export function runSpace(db: Db, dataDir: string, agentId: string, card: { id: string; projectId: string }): { dir: string; root: string; filesRoot: string; prefix: string } {
  // A chat without a named agent (#560): its own folder, made before its first run.
  const own = spaceRow(db, card.id);
  if (own) {
    if (own.state !== 'ready' || !own.workspace)
      throw new ConflictError(own.state === 'failed' ? `this chat has no workspace: ${own.error ?? 'it could not be made'}` : "this chat's workspace is being made");
    const base = workspaceOf(db, dataDir, CHAT_AGENT, card.projectId);
    const rel = relative(base, own.workspace).split(sep).join('/');
    return { dir: own.workspace, root: base, filesRoot: filesRoot(db, CHAT_AGENT, card.projectId), prefix: rel ? rel + '/' : '' };
  }
  const root = workspaceOf(db, dataDir, agentId, card.projectId);
  const served = filesRoot(db, agentId, card.projectId);
  const link = childLink(db, card.id);
  // A review chat (#549) works in its agent's own workspace, like a task's reviewer.
  if (!link || link.review_pr !== null) return { dir: root, root, filesRoot: served, prefix: '' };
  if (link.workspace_state !== 'ready' || !link.workspace)
    throw new ConflictError(link.workspace_state === 'failed' ? `this sub-agent chat has no workspace: ${link.workspace_error ?? 'it could not be made'}` : 'this sub-agent chat has no workspace yet: it is being made');
  return { dir: link.workspace, root, filesRoot: served, prefix: relative(root, link.workspace).split(sep).join('/') + '/' };
}

/** The own folder of a root chat without a named agent (#560), if it is one. */
export interface SpaceRow {
  chat_id: string;
  workspace: string | null;
  branch: string | null;
  state: 'pending' | 'ready' | 'failed';
  error: string | null;
  created_at: string;
}
export const spaceRow = (db: Db, chatId: string): SpaceRow | undefined =>
  db.prepare('SELECT * FROM chat_spaces WHERE chat_id = ?').get(chatId) as SpaceRow | undefined;

/** A child's folder (#542), inside its agent's workspace `dir`. */
export function childFilesDir(dir: string, chatId: string): string {
  if (!/^c_[\w-]+$/.test(chatId)) throw new NotFoundError(`no sub-agent chat ${chatId}`);
  return join(dir, CHILD_DIR, chatId);
}

const within = (a: string, b: string): boolean => {
  const rel = relative(b, a);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

export interface ChildrenOptions {
  dataDir: string;
  /** The engine's environment for git (login-shell PATH and credentials). */
  env: () => Promise<NodeJS.ProcessEnv>;
  /** Tests: a lower limit. */
  maxRunning?: number;
  /** A repo project's checkout for its chats without a named agent (#560: Projects.chatCheckout). */
  chatCheckout?: (projectId: string) => Promise<string>;
}

export class Children {
  private preparing = new Set<string>();
  private pumping = false;
  private again = false;
  private stopped = true;

  constructor(
    private db: Db,
    private bus: Bus,
    private kanban: Kanban,
    private runner: Runner,
    private o: ChildrenOptions,
  ) {}

  private get maxRunning(): number {
    return this.o.maxRunning ?? MAX_RUNNING_CHILDREN;
  }

  /** The depth of a chat in its tree: 0 for one Master opened. */
  depthOf(chatId: string): number {
    return childLink(this.db, chatId)?.depth ?? 0;
  }

  /**
   * agent_run without `chat`: a child chat of `fromChat`, its first message `prompt` from the parent's agent, and its
   * wake, in one transaction. Returns at once; `pump` starts it (now, or when the project has room).
   */
  spawn(fromChat: string, agentId: string, prompt: string, modelId?: string, toolUseId: string | null = null): { chat: Card; output: string } {
    const parent = this.kanban.get(fromChat);
    if (parent.status === 'archived') throw new ConflictError('this chat is archived: it starts no sub-agent');
    const depth = this.depthOf(fromChat) + 1;
    if (depth > MAX_DEPTH)
      throw new InvalidError(`depth limit: this chat is already at depth ${depth - 1} of ${MAX_DEPTH} below Master's chat, so it cannot start a sub-agent. Do the work here, or report to your parent with message_parent.`);
    const model = modelId ?? parent.modelId;
    if (modelId && !this.db.prepare('SELECT 1 FROM models WHERE id = ?').get(modelId)) throw new InvalidError(`model ${modelId} does not exist`);
    let chat!: Card;
    let message!: string;
    this.db.transaction(() => {
      assertActive(this.db, parent.projectId, 'it starts no sub-agent');
      chat = this.kanban.insertChildChat(parent.projectId, model ?? null, agentId);
      this.db
        .prepare('INSERT INTO chat_children (chat_id, parent_id, depth, tool_use_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(chat.id, fromChat, depth, toolUseId, new Date().toISOString());
      this.db.prepare('UPDATE cards SET title = ? WHERE id = ?').run(chatTitle(prompt), chat.id);
      message = this.post(chat.id, agentId, [{ type: 'text', text: prompt }], 'spawn', fromChat).id;
    })();
    this.kanban.emitStored(message, chat.id);
    this.kanban.emit(chat.id);
    this.told('spawned', fromChat, chat.id);
    this.soon();
    const queued = this.queueReason(parent.projectId);
    return { chat: this.kanban.get(chat.id), output: this.spawnedText(chat.id) + (queued ? `, ${queued}` : '') + '.' };
  }

  /**
   * What a tree tool call answered, from what it wrote (#542): a kill after its transaction and before its result was
   * stored still gets that result (the runner closes the dangling call with it), so the agent never does it twice.
   */
  answered(toolUseId: string): string | null {
    const child = this.db.prepare('SELECT chat_id FROM chat_children WHERE tool_use_id = ?').pluck().get(toolUseId) as string | undefined;
    if (child) return this.spawnedText(child) + '.';
    if (this.db.prepare('SELECT 1 FROM chat_asks WHERE tool_use_id = ?').get(toolUseId)) return ASKED;
    const wake = this.db.prepare("SELECT chat_id, from_chat, reason FROM chat_wakes WHERE tool_use_id = ? AND reason IN ('prompt', 'message')").get(toolUseId) as { chat_id: string; from_chat: string; reason: string } | undefined;
    if (!wake) return null;
    return wake.reason === 'prompt' ? this.sentText(wake.chat_id) : this.notedText(wake.chat_id);
  }

  private spawnedText(chatId: string): string {
    const c = this.kanban.get(chatId);
    return `started sub-agent chat ${c.id} ("${c.title}", depth ${this.depthOf(c.id)}). Its result comes back here as a note and wakes you: end your turn now unless you have other work`;
  }

  private sentText(chatId: string): string {
    return `sent to sub-agent chat ${chatId} ("${this.kanban.get(chatId).title}"); it wakes, and its next result comes back here`;
  }

  private notedText(parentId: string): string {
    return `note left in your parent chat ${parentId}; its answer comes here as a new message (end your turn if you need it to go on)`;
  }

  /** agent_run with `chat`: a new message from the parent to one of its children, which wakes it. */
  send(fromChat: string, agentId: string, chatId: string, prompt: string, toolUseId: string | null = null): string {
    const link = childLink(this.db, chatId);
    if (!link || link.parent_id !== fromChat) throw new InvalidError(`${chatId} is not a sub-agent chat of this chat: give one of yours (agent_run returned its id)`);
    const child = this.kanban.get(chatId);
    if (child.status === 'archived') throw new ConflictError(`sub-agent chat ${chatId} is archived: start a new one`);
    let message!: string;
    this.db.transaction(() => {
      assertActive(this.db, child.projectId, 'it takes no message');
      // A failed workspace is made again: the parent continuing it is a retry.
      this.db.prepare("UPDATE chat_children SET workspace_state = 'pending', workspace_error = NULL WHERE chat_id = ? AND workspace_state = 'failed'").run(chatId);
      message = this.post(chatId, agentId, [{ type: 'text', text: `${PARENT_LEAD}\n${prompt}` }], 'prompt', fromChat, null, toolUseId).id;
    })();
    this.kanban.emitStored(message, chatId);
    this.soon();
    return this.sentText(chatId);
  }

  /** message_parent: a note in the parent chat, from the child with a link to it, which wakes the parent. */
  messageParent(fromChat: string, text: string, toolUseId: string | null = null): string {
    const link = childLink(this.db, fromChat);
    if (!link) throw new InvalidError('message_parent works only in a sub-agent chat (one started by agent_run): this chat has no parent');
    const child = this.kanban.get(fromChat);
    const parent = this.kanban.get(link.parent_id);
    if (parent.status === 'archived') throw new ConflictError(`your parent chat ${parent.id} is archived: nobody reads it`);
    let message!: string;
    this.db.transaction(() => {
      message = this.post(parent.id, 'system', [{ type: 'text', text: `${this.label(child)} writes (answer with agent_run, chat: "${child.id}"):\n\n${text}` }], 'message', child.id, null, toolUseId).id;
    })();
    this.kanban.emitStored(message, parent.id);
    this.told('message', parent.id, child.id);
    this.soon();
    return this.notedText(parent.id);
  }

  /**
   * ask_user (#544): a sub-agent chat asks Master. The question, its options (recommended first) and an artifact to look
   * at, with its Inbox row, in one transaction. The chat « waits for you » once its turn ends (no result goes up while it
   * does); Master's next message in it is the answer (userWrote), which wakes it.
   */
  ask(chatId: string, question: string, options: string[], docId: string | null, toolUseId: string | null = null): string {
    const link = childLink(this.db, chatId);
    // A workflow's run chat (#561) asks too: nobody reads it live, its question reaches Master in the Inbox.
    if (!link && !this.isRunChat(chatId)) throw new InvalidError('ask_user works only in a sub-agent chat (one started by agent_run): here, just ask in your reply');
    const child = this.kanban.get(chatId);
    if (child.status === 'archived') throw new ConflictError('this chat is archived: nobody reads it');
    if (openAsk(this.db, chatId)) throw new ConflictError('you already asked the user and the question is still open: end your turn, the answer comes here as a new message');
    const opts = [...new Set(options.map((o) => o.trim()).filter(Boolean))];
    if (opts.length < 2) throw new InvalidError('options: at least two distinct answers, the one you recommend first');
    if (docId && !this.db.prepare('SELECT 1 FROM documents WHERE id = ?').get(docId)) throw new InvalidError(`artifact ${docId} does not exist (give the doc_… id artifact_create returned)`);
    const now = new Date().toISOString();
    let note!: Notification;
    this.db.transaction(() => {
      assertActive(this.db, child.projectId, 'it asks nothing');
      this.db
        .prepare('INSERT INTO chat_asks (chat_id, question, options, doc_id, tool_use_id, at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(chatId, question, JSON.stringify(opts), docId, toolUseId, now);
      // Its Inbox row (unread mark, the desktop notification): the item itself is the live question (notifications.ts).
      note = insertNotification(this.db, { kind: 'card.blocked', title: child.title, body: question, cardId: chatId }, new Date());
    })();
    this.bus.emit({ type: 'notification.created', notification: note });
    this.bus.emit({ type: 'inbox.changed' });
    this.kanban.emit(chatId);
    if (link) this.told('asked', link.parent_id, chatId, 'asking');
    return ASKED;
  }

  /**
   * Master wrote in a child chat: it wakes as any chat, through the queue (the project's limit holds for it too). An open
   * question is answered by that message (#544), in the same transaction.
   */
  userWrote(chatId: string): void {
    const ask = openAsk(this.db, chatId);
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO chat_wakes (chat_id, reason, at) VALUES (?, ?, ?)').run(chatId, 'user', now);
      // Writing again in a chat whose folder could not be made (#560) tries again.
      this.db.prepare("UPDATE chat_spaces SET state = 'pending', error = NULL WHERE chat_id = ? AND state = 'failed'").run(chatId);
      if (ask) {
        const said = this.kanban.messages(chatId).filter((m) => m.role === 'user' && m.author === 'user').at(-1);
        const text = said?.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim() || '(an attachment)';
        this.db.prepare('UPDATE chat_asks SET answer = ?, answered_at = ? WHERE id = ?').run(text, now, ask.id);
        this.db.prepare("UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE kind = 'card.blocked' AND card_id = ? AND read_at IS NULL").run(now, chatId);
      }
    })();
    if (ask) {
      this.bus.emit({ type: 'inbox.changed' });
      const link = childLink(this.db, chatId);
      if (link) this.told('asked', link.parent_id, chatId, 'waiting');
    }
    this.soon();
  }

  /** pr_link (#544): the chat's PRs, the proof on its result card (Kanban.linkChatPrs). */
  linkPrs(chatId: string, urls: string[], tests: string | null): string {
    const card = this.kanban.linkChatPrs(chatId, urls, tests);
    return `linked ${card.prs.map((p) => `PR #${p.number}`).join(', ')}: Atlas reads CI and QA from GitHub; the user accepts (merges) from your result card once QA passed. Put the link in your result too.`;
  }

  isChild(chatId: string): boolean {
    return !!childLink(this.db, chatId);
  }

  /** A chat a workflow's model step opened (#561): it wakes through the tree's outbox and asks Master with ask_user. */
  isRunChat(chatId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM workflow_chats WHERE chat_id = ?').get(chatId);
  }

  /** A root chat without a named agent (#560): it wakes through the tree's outbox too, once its folder is made. */
  hasSpace(chatId: string): boolean {
    return !!spaceRow(this.db, chatId);
  }

  /** Its own folder, if it is a chat without a named agent (#560). */
  /** The folder a chat's runs work in (runSpace); a ConflictError while it is being made or failed. */
  dir(card: { id: string; projectId: string }): string {
    return runSpace(this.db, this.o.dataDir, CHAT_AGENT, card).dir;
  }

  space(chatId: string): SpaceRow | undefined {
    return spaceRow(this.db, chatId);
  }

  /** A review chat (#549): made by a Review workflow's step, not by agent_run. */
  isReview(chatId: string): boolean {
    return (childLink(this.db, chatId)?.review_pr ?? null) !== null;
  }

  /**
   * A run ended, inside its end's transaction (Runner.routeEnd): a child's final turn goes up as a result note in its
   * parent with the parent's wake, a failure as a failure note. One per run (chat_wakes.run_id): a kill before this
   * transaction leaves the run running (it resumes, or recover closes it and comes here), after it nothing is owed.
   * A stop sends nothing: Master stopped it (the parent sees its state), or the whole tree stopped.
   */
  afterRun(run: Run): void {
    const link = childLink(this.db, run.cardId);
    if (!link || run.kind !== 'chat' || (run.status !== 'done' && run.status !== 'failed')) return;
    // A review chat (#549): its verdict moves its Review workflow, which tells the builder chat; no result goes up.
    if (link.review_pr !== null) return;
    const parent = this.db.prepare("SELECT id FROM cards WHERE id = ? AND status != 'archived'").get(link.parent_id);
    if (!parent) return;
    if (this.db.prepare('SELECT 1 FROM chat_wakes WHERE run_id = ?').get(run.id)) return;
    // It asked Master (#544) and ended its turn: no result yet, it waits for the answer (a failure still goes up).
    if (run.status === 'done' && !run.limit && openAsk(this.db, run.cardId)) {
      setImmediate(() => {
        if (this.db.open) this.told('asked', link.parent_id, run.cardId, 'asking');
      });
      return;
    }
    const child = this.kanban.get(run.cardId);
    const text =
      run.status === 'failed'
        ? `${this.label(child)} failed: ${run.error ?? 'its run failed'}. Continue it with agent_run (chat: "${child.id}"), or start another.`
        : run.limit
          ? `${this.label(child)} was stopped by the loop guard: ${run.limit}. Continue it with agent_run (chat: "${child.id}") if it should go on.`
          : `${this.label(child)} finished its turn. Its result:\n\n${this.lastText(child.id) ?? '(it ended without any text)'}`;
    const m = this.post(link.parent_id, 'system', [{ type: 'text', text }], 'result', child.id, run.id);
    const state: ChildChatState = run.status === 'failed' || run.limit ? 'failed' : 'done';
    // After the run's transaction commits (we are inside it).
    setImmediate(() => {
      if (!this.db.open) return; // the engine stopped meanwhile: the note is stored, the UI reads it on load
      this.kanban.emitStored(m.id, link.parent_id);
      this.told('finished', link.parent_id, child.id, state);
      this.soon();
    });
  }

  /**
   * Stop every run below `chatId` in one transaction (and the chat's own, with the reason `self`, if given): their rows
   * end stopped, their owed wakes are dropped (a queued child does not start later), then their loops are aborted.
   * Archive calls it inside its own transaction: the loops are aborted after it.
   */
  stopTree(chatId: string, o: { why?: string; self?: string } = {}): string[] {
    const why = o.why ?? TREE_STOP;
    const self = o.self !== undefined;
    const selfWhy = o.self ?? 'stopped by you';
    const ids = this.descendants(chatId);
    const all = self ? [chatId, ...ids] : ids;
    if (!all.length) return [];
    const now = new Date().toISOString();
    const marks = all.map(() => '?').join(', ');
    const stop = this.db.prepare("UPDATE runs SET status = 'stopped', error = ?, ended_at = ? WHERE status = 'running' AND card_id = ?");
    this.db.transaction(() => {
      for (const id of all) stop.run(id === chatId ? selfWhy : why, now, id);
      this.db.prepare(`UPDATE chat_wakes SET woken_at = ? WHERE woken_at IS NULL AND chat_id IN (${marks})`).run(now, ...all);
    })();
    // The loops see their rows stopped and end there (rule R1); the abort kills their model calls and commands now.
    const abort = () => {
      for (const id of all) this.runner.stop(id, id === chatId ? selfWhy : why);
    };
    if (this.db.inTransaction) setImmediate(abort);
    else abort();
    return ids;
  }

  /** Every chat below `chatId`, children before grandchildren. */
  descendants(chatId: string): string[] {
    return (
      this.db
        .prepare(
          `WITH RECURSIVE t(id, d) AS (SELECT chat_id, 1 FROM chat_children WHERE parent_id = ?
             UNION ALL SELECT k.chat_id, t.d + 1 FROM chat_children k JOIN t ON k.parent_id = t.id) SELECT id FROM t ORDER BY d`,
        )
        .all(chatId) as { id: string }[]
    ).map((r) => r.id);
  }

  /** Start what the tree owes: one pass over the open wakes, oldest first (also after a restart). */
  pump(): void {
    if (this.stopped) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        this.pass();
      } while (this.again);
    } finally {
      this.pumping = false;
    }
  }

  private unsubscribe: (() => void) | undefined;

  /** Start what a restart left owed, then again whenever a run ends (a project's slot frees, a parent's run ends). */
  start(): void {
    this.stopped = false;
    // The folders a stop or a kill left half-made (#560): made again (a half-made worktree is thrown away first).
    for (const r of this.db.prepare("SELECT s.chat_id FROM chat_spaces s JOIN cards c ON c.id = s.chat_id WHERE s.state = 'pending' AND c.status != 'archived'").all() as { chat_id: string }[])
      this.prepareSpace(r.chat_id);
    this.unsubscribe = this.bus.on((e) => {
      if (e.type === 'run.updated' && e.run.status !== 'running') this.soon();
    });
    this.pump();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private soon(): void {
    if (this.stopped) return;
    setImmediate(() => {
      try {
        this.pump();
      } catch (e) {
        console.error('chat tree: pump failed', e);
      }
    });
  }

  private pass(): void {
    const rows = this.db.prepare('SELECT id, chat_id, reason, at FROM chat_wakes WHERE woken_at IS NULL ORDER BY id').all() as WakeRow[];
    const seen = new Set<string>();
    const done = (chatId: string) => this.db.prepare('UPDATE chat_wakes SET woken_at = ? WHERE chat_id = ? AND woken_at IS NULL').run(new Date().toISOString(), chatId);
    for (const w of rows) {
      if (seen.has(w.chat_id)) continue;
      seen.add(w.chat_id);
      try {
        const card = this.db.prepare('SELECT status, project_id FROM cards WHERE id = ?').get(w.chat_id) as { status: string; project_id: string } | undefined;
        if (!card || card.status === 'archived') {
          done(w.chat_id);
          continue;
        }
        if (this.runner.current(w.chat_id)) continue; // it reads the message at its next turn; if it ends first, it is owed again
        if (!this.runner.owesReply(w.chat_id)) {
          done(w.chat_id);
          continue;
        }
        // A chat without a named agent (#560): its folder first; it is Master's chat, outside the sub-agent limit.
        const own = spaceRow(this.db, w.chat_id);
        if (own?.state === 'failed') {
          done(w.chat_id);
          continue;
        }
        if (own?.state === 'pending') {
          this.prepareSpace(w.chat_id);
          continue;
        }
        const link = childLink(this.db, w.chat_id);
        if (link) {
          if (link.workspace_state === 'failed') {
            done(w.chat_id);
            continue;
          }
          if (link.workspace_state === 'pending') {
            this.prepare(w.chat_id);
            continue;
          }
          if (this.queueReason(card.project_id)) continue;
        }
        if (this.runner.wake(w.chat_id, { kind: 'chat' })) done(w.chat_id);
      } catch (e) {
        console.error(`chat tree: waking ${w.chat_id} failed`, e);
      }
    }
  }

  /** Why a child of the project would not start now (the project's limit), or null. */
  private queueReason(projectId: string): string | null {
    const n = this.running(projectId);
    if (n < this.maxRunning) return null;
    return `queued: ${n} sub-agent chats already run in project ${projectRow(this.db, projectId).name} (at most ${this.maxRunning}); it starts when one ends`;
  }

  private running(projectId: string): number {
    return this.db
      // A review chat (#549) is the Review workflow's, outside the sub-agent limit.
      .prepare("SELECT COUNT(*) FROM runs r JOIN chat_children k ON k.chat_id = r.card_id JOIN cards c ON c.id = r.card_id WHERE r.status = 'running' AND c.project_id = ? AND k.review_pr IS NULL")
      .pluck()
      .get(projectId) as number;
  }

  /** Why a child chat isn't running though it owes a turn (Card.waiting), or null. */
  reason(card: Card): string | null {
    const own = spaceRow(this.db, card.id);
    if (own && !this.runner.current(card.id)) {
      if (own.state === 'failed') return `its workspace could not be made: ${own.error ?? 'unknown error'}. Write again to try again`;
      if (own.state === 'pending') return 'making its workspace';
      return null;
    }
    const link = childLink(this.db, card.id);
    if (!link || this.runner.current(card.id)) return null;
    if (link.workspace_state === 'failed') return `its workspace could not be made: ${link.workspace_error ?? 'unknown error'}`;
    if (!this.db.prepare('SELECT 1 FROM chat_wakes WHERE chat_id = ? AND woken_at IS NULL').get(card.id)) return null;
    if (link.workspace_state === 'pending') return 'making its workspace';
    return this.queueReason(card.projectId) ?? 'starting…';
  }

  /** A chat's children with their state (GET /api/cards/:id/children), oldest first. */
  list(chatId: string): ChildChat[] {
    this.kanban.get(chatId);
    const links = this.db.prepare('SELECT * FROM chat_children WHERE parent_id = ? ORDER BY created_at, rowid').all(chatId) as LinkRow[];
    return links.map((l) => {
      const card = this.kanban.get(l.chat_id);
      const last = this.runner.runs(l.chat_id)[0];
      const open = !!this.db.prepare('SELECT 1 FROM chat_wakes WHERE chat_id = ? AND woken_at IS NULL').get(l.chat_id);
      let state: ChildChatState;
      let reason: string | null = null;
      const asking = !!openAsk(this.db, l.chat_id);
      if (last?.status === 'running') state = 'working';
      else if (asking && !open) {
        state = 'asking';
        reason = 'waits for your answer';
      } else if (l.workspace_state === 'failed') {
        state = 'failed';
        reason = `its workspace could not be made: ${l.workspace_error ?? 'unknown error'}`;
      } else if (open || last?.status === 'interrupted' || !last) {
        state = 'waiting';
        reason = last?.status === 'interrupted' && !open ? 'resuming after a restart' : (this.reason(card) ?? 'starting…');
      } else if (last.status === 'failed' || last.limit) {
        state = 'failed';
        reason = last.limit ?? last.error;
      } else state = last.status === 'stopped' ? 'stopped' : 'done';
      return {
        chatId: l.chat_id,
        title: card.title,
        agentId: CHAT_AGENT,
        modelId: card.modelId,
        depth: l.depth,
        state,
        reason,
        step: this.step(l.chat_id, state === 'working'),
        workspace: l.workspace,
        branch: l.branch,
        createdAt: l.created_at,
        children: this.db.prepare('SELECT COUNT(*) FROM chat_children WHERE parent_id = ?').pluck().get(l.chat_id) as number,
        ask: lastAsk(this.db, l.chat_id),
        prs: card.prs,
        reviews: l.review_pr === null ? null : Number(l.review_pr.split('/').pop()) || null,
      };
    });
  }

  /** The tool call running now on the chat (else its last), as « name: input in short ». */
  private step(chatId: string, live: boolean): string | null {
    if (!live) return null;
    const row = this.db
      .prepare("SELECT t.name, t.input, t.status FROM tool_calls t JOIN runs r ON r.id = t.run_id WHERE r.card_id = ? ORDER BY t.id DESC LIMIT 1")
      .get(chatId) as { name: string; input: string; status: string } | undefined;
    if (!row) return 'thinking';
    let what = '';
    try {
      const input = JSON.parse(row.input) as Record<string, unknown>;
      const first = Object.values(input).find((v) => typeof v === 'string') as string | undefined;
      what = first ? first.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    } catch {
      what = ''; // an input that isn't JSON: the name alone
    }
    return `${row.name}${what ? `: ${what}` : ''}${row.status === 'running' ? '' : ' (done; thinking)'}`;
  }

  /** « Sub-agent chat "Title" (c_x) », with a link the chat opens. */
  private label(child: Card): string {
    return `Sub-agent chat [${child.title.replace(/[[\]]/g, '')}](#/chat/${child.id}) (${child.id})`;
  }

  /** A message of the tree and the wake it owes its chat, inside the caller's transaction. */
  private post(chatId: string, author: string, content: ContentBlock[], reason: string, fromChat: string, runId: string | null = null, toolUseId: string | null = null): { id: string; seq: number } {
    const m = this.kanban.insertInTx(chatId, 'user', author, content);
    this.db
      .prepare('INSERT INTO chat_wakes (chat_id, reason, from_chat, message_id, run_id, tool_use_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(chatId, reason, fromChat, m.id, runId, toolUseId, new Date().toISOString());
    return m;
  }

  private told(kind: 'spawned' | 'message' | 'finished' | 'asked', parentId: string, chatId: string, state?: ChildChatState): void {
    const s = state ?? this.list(parentId).find((c) => c.chatId === chatId)?.state ?? 'waiting';
    this.bus.emit({ type: 'chat.tree', kind, parentId, chatId, state: s });
  }

  /** The child's last text: its result. */
  private lastText(chatId: string): string | null {
    const last = this.kanban.messages(chatId).filter((m) => m.role === 'assistant').at(-1);
    const text = last?.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
    return text || null;
  }

  /**
   * Make the child's folder before its first run, once (in the background; a restart starts it again): a git worktree
   * of the project's checkout in the agent's workspace, fresh from origin's default branch on `atlas/<chat>`, or a plain
   * folder when there is no checkout. A failure is a failure note in the parent, which wakes it.
   */
  private prepare(chatId: string): void {
    if (this.preparing.has(chatId)) return;
    this.preparing.add(chatId);
    void this.make(chatId)
      .then(
        (made) => {
          this.db.prepare("UPDATE chat_children SET workspace = ?, branch = ?, workspace_state = 'ready', workspace_error = NULL WHERE chat_id = ?").run(made.dir, made.branch, chatId);
        },
        (e: unknown) => this.failed(chatId, e instanceof Error ? e.message : String(e)),
      )
      .finally(() => {
        this.preparing.delete(chatId);
        if (this.db.open && this.db.prepare('SELECT 1 FROM cards WHERE id = ?').get(chatId)) this.kanban.emit(chatId);
        this.soon();
      });
  }

  private async make(chatId: string): Promise<{ dir: string; branch: string | null }> {
    const card = this.kanban.get(chatId);
    const base = workspaceOf(this.db, this.o.dataDir, CHAT_AGENT, card.projectId);
    const dir = childFilesDir(base, chatId);
    const src = await this.checkout(base, projectRow(this.db, card.projectId).repo);
    if (!src) {
      mkdirSync(dir, { recursive: true });
      return { dir, branch: null };
    }
    return this.worktree(src, dir, chatId);
  }

  /**
   * Make the own folder of a root chat without a named agent (#560), once, in the background (a restart starts it again):
   * in a repo project a git worktree of the project's checkout for chats on its own branch, in one without a repo the
   * project's shared folder, for a free chat its own scratch folder. A failure is a note in the chat itself.
   */
  prepareSpace(chatId: string): void {
    if (this.stopped || this.preparing.has(chatId)) return;
    this.preparing.add(chatId);
    void this.makeSpace(chatId)
      .then(
        (made) => {
          if (!this.db.open) return;
          this.db.prepare("UPDATE chat_spaces SET workspace = ?, branch = ?, state = 'ready', error = NULL WHERE chat_id = ?").run(made.dir, made.branch, chatId);
        },
        (e: unknown) => {
          if (this.stopped || !this.db.open) return; // engine stopping: still pending, made again at the next start
          this.spaceFailed(chatId, e instanceof Error ? e.message : String(e));
        },
      )
      .finally(() => {
        this.preparing.delete(chatId);
        if (this.db.open && this.db.prepare('SELECT 1 FROM cards WHERE id = ?').get(chatId)) this.kanban.emit(chatId);
        this.soon();
      });
  }

  private async makeSpace(chatId: string): Promise<{ dir: string; branch: string | null }> {
    const card = this.kanban.get(chatId);
    if (card.projectId === FREE_PROJECT) {
      const dir = childFilesDir(freeChatsDir(this.o.dataDir), chatId);
      mkdirSync(dir, { recursive: true });
      return { dir, branch: null };
    }
    const p = projectRow(this.db, card.projectId);
    if (!p.repo) {
      const dir = projectFilesDir(this.o.dataDir, p.id);
      mkdirSync(dir, { recursive: true });
      return { dir, branch: null };
    }
    if (!this.o.chatCheckout) throw new Error(`no checkout of ${p.repo} for chats in this engine`);
    const src = await this.o.chatCheckout(p.id);
    return this.worktree(src, childFilesDir(src, chatId), chatId);
  }

  /** The folder could not be made (#560): the chat says so in a note; writing again tries again. */
  private spaceFailed(chatId: string, error: string): void {
    if (!this.db.prepare('SELECT 1 FROM cards WHERE id = ?').get(chatId)) return;
    let note!: { id: string };
    this.db.transaction(() => {
      this.db.prepare("UPDATE chat_spaces SET state = 'failed', error = ? WHERE chat_id = ?").run(error, chatId);
      this.db.prepare('UPDATE chat_wakes SET woken_at = ? WHERE chat_id = ? AND woken_at IS NULL').run(new Date().toISOString(), chatId);
      note = this.kanban.insertInTx(chatId, 'user', 'system', [{ type: 'text', text: `This chat could not start: its workspace could not be made (${error}). Write again to try again.` }]);
    })();
    this.kanban.emitStored(note.id, chatId);
  }

  /** A git worktree of `src` at `dir`, fresh from origin's default branch on `atlas/<chat>` (#542). */
  private async worktree(src: string, dir: string, chatId: string): Promise<{ dir: string; branch: string }> {
    const branch = `atlas/${chatId}`;
    if (existsSync(join(dir, '.git'))) return { dir, branch }; // made before a restart
    rmSync(dir, { recursive: true, force: true }); // a half-made one
    await this.git(src, ['worktree', 'prune']);
    await this.git(src, ['fetch', '--quiet', 'origin']);
    const head = (await this.git(src, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')).trim() || 'origin/main';
    await this.git(src, ['worktree', 'add', '--quiet', '--no-track', '-B', branch, dir, head]);
    // A worktree inside the checkout's own tree: git status there doesn't list it.
    if (within(dir, src)) {
      const exclude = join(src, '.git', 'info', 'exclude');
      const line = `/${CHILD_DIR}/`;
      const has = existsSync(exclude) && readFileSync(exclude, 'utf8').split('\n').includes(line);
      if (!has) {
        mkdirSync(join(src, '.git', 'info'), { recursive: true });
        appendFileSync(exclude, `\n${line}\n`);
      }
    }
    return { dir, branch };
  }

  /**
   * The project's checkout in the agent's workspace: the workspace itself, or a folder right in it, that is a git
   * repository whose origin is the project's repo (any repository with an origin when the project has no repo).
   */
  private async checkout(base: string, repo: string | null): Promise<string | null> {
    const candidates = [base, ...readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== CHILD_DIR && !e.name.startsWith('.')).map((e) => join(base, e.name))];
    for (const dir of candidates) {
      if (!existsSync(join(dir, '.git'))) continue;
      const url = (await this.git(dir, ['remote', 'get-url', 'origin']).catch(() => '')).trim();
      if (!url) continue;
      if (!repo) return dir === base ? dir : null;
      const tail = url.replace(/\.git$/, '').replace(/\/$/, '');
      if (tail.endsWith('/' + repo) || tail.endsWith(':' + repo) || tail === repo) return dir;
    }
    return null;
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    const env = { ...(await this.o.env()), GIT_TERMINAL_PROMPT: '0' };
    return new Promise((done, fail) =>
      execFile('git', ['-C', cwd, ...args], { env, timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) fail(new Error(`git ${args[0]} failed: ${(String(stderr).trim().split('\n').at(-1) || err.message).slice(0, 500)}`));
        else done(String(stdout));
      }),
    );
  }

  /** The workspace could not be made: the child fails, its parent is told and woken (one transaction). */
  private failed(chatId: string, error: string): void {
    const link = childLink(this.db, chatId);
    if (!link) return;
    let note: { id: string } | null = null;
    const parentOpen = !!this.db.prepare("SELECT 1 FROM cards WHERE id = ? AND status != 'archived'").get(link.parent_id);
    this.db.transaction(() => {
      this.db.prepare("UPDATE chat_children SET workspace_state = 'failed', workspace_error = ? WHERE chat_id = ?").run(error, chatId);
      this.db.prepare('UPDATE chat_wakes SET woken_at = ? WHERE chat_id = ? AND woken_at IS NULL').run(new Date().toISOString(), chatId);
      if (parentOpen)
        note = this.post(link.parent_id, 'system', [{ type: 'text', text: `${this.label(this.kanban.get(chatId))} could not start: its workspace could not be made (${error}). Continue it with agent_run (chat: "${chatId}") to try again.` }], 'result', chatId);
    })();
    if (note) {
      this.kanban.emitStored((note as { id: string }).id, link.parent_id);
      this.told('finished', link.parent_id, chatId, 'failed');
    }
  }
}
