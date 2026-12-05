import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { DOC_FOLDERS, KIND_FILE, docKindOf, docTitle, type Doc, type DocContent, type DocHit, type DocKind, type DocVersion, type Folder, type PanelTab, type BrowserTab } from '@atlas/shared';
import type { Db } from './store/db.ts';
import type { Bus } from './events.ts';
import { ConflictError, InvalidError, NotFoundError, type Kanban } from './kanban.ts';
import { inside } from './tools.ts';
import { assertActive, defaultProjectId, defaultProjectOrNull, workspaceOf, workspacesOf } from './projects.ts';

const KEEP_VERSIONS = 50;
/** Bigger files are not documents (the panel renders them whole). */
export const MAX_DOC_BYTES = 1_000_000;
/** Tabs per chat panel: opening one more closes the one focused longest ago. */
export const MAX_TABS = 8;
const SCAN_CAP = 500;

interface Row {
  id: string;
  agent_id: string;
  path: string;
  kind: Doc['kind'];
  title: string;
  card_id: string | null;
  version: number;
  updated_by: string;
  updated_at: string;
  file_stamp: string | null;
  pinned_at: string | null;
  folder_id: string | null;
  name: string | null;
  project_id: string;
  /** COALESCE(chat_id, the card's origin chat), from DOC_SELECT. */
  chat: string | null;
  /** How its workspace is served (#214), from DOC_SELECT. */
  files_root: string;
}
/** Documents with the chat they belong to: where first opened, else where their card came from. */
/** Documents of active projects (#213): archived projects are hidden unless asked. */
const ACTIVE_PROJECT = "d.project_id IN (SELECT id FROM projects WHERE status = 'active')";
// files_root (#214, projects.ts filesRoot): the agent's id for its home workspace, <agent>@<project> for a clone.
const DOC_SELECT = `SELECT d.*, COALESCE(d.chat_id, c.origin_card) AS chat,
  CASE WHEN COALESCE((SELECT m.home FROM project_members m WHERE m.agent_id = d.agent_id AND m.project_id = d.project_id),
                     (SELECT k.home FROM kept_workspaces k WHERE k.agent_id = d.agent_id AND k.project_id = d.project_id), 1) = 1
       THEN d.agent_id ELSE d.agent_id || '@' || d.project_id END AS files_root
  FROM documents d LEFT JOIN cards c ON c.id = d.card_id`;
const toDoc = (r: Row): Doc => ({
  id: r.id,
  agentId: r.agent_id,
  path: r.path,
  kind: r.kind,
  title: r.title,
  cardId: r.card_id,
  version: r.version,
  updatedBy: r.updated_by,
  updatedAt: r.updated_at,
  pinned: r.pinned_at !== null,
  folderId: r.folder_id,
  chatId: r.chat,
  projectId: r.project_id,
  filesRoot: r.files_root,
});

const stampOf = (file: string) => {
  const s = statSync(file);
  return { stamp: `${s.mtimeMs}:${s.size}`, size: s.size, isFile: s.isFile() };
};

/**
 * Documents (design §16 « Side panel »): files in agents' workspaces, indexed and versioned here, and the tabs each
 * direct chat's side panel shows. The file is the truth; a version is recorded whenever its content is seen to change
 * (after an agent's file tools or shell, and whenever a document is read).
 */
export class Documents {
  constructor(
    private db: Db,
    private bus: Bus,
    private kanban: Kanban,
    private dataDir: string,
    /**
     * Secret values out of everything stored (#226, rule 5): a file's text goes to SQLite as `[secret NAME]`. The
     * engine passes Secrets; absent (tests), nothing is replaced.
     */
    private secrets?: { redact(text: string): { text: string }; redactor(): { values: string[]; redact: (text: string) => string } },
  ) {
    // A deleted task leaves every pane it is open in (#505).
    bus.on((e) => {
      if (e.type !== 'card.deleted') return;
      const chats = this.db.prepare('SELECT chat_id FROM panel_cards WHERE card_id = ?').all(e.id) as { chat_id: string }[];
      if (!chats.length) return;
      this.db.prepare('DELETE FROM panel_cards WHERE card_id = ?').run(e.id);
      for (const c of chats) this.emitPanel(c.chat_id);
    });
  }

  /** The chat's browser tab (#306), from Browser (wired in index.ts); none in tests that don't wire it. */
  browserTab: (chatId: string) => { tab: BrowserTab; openedAt: string; focusedAt: string } | null = () => null;

  /** The browser tab changed (Browser.onPane): `focus` makes it the pane's active tab; the pane's tabs are sent again. */
  browserChanged(chatId: string, focus: boolean): void {
    this.db
      .transaction(() => {
        // A browser tab Browser just made has no place in the strip yet (#505): the end.
        if (this.db.prepare('SELECT 1 FROM browser_tabs WHERE chat_id = ? AND pos IS NULL').get(chatId))
          this.db.prepare('UPDATE browser_tabs SET pos = ? WHERE chat_id = ?').run(this.slot(chatId, false), chatId);
        if (focus) this.db.prepare('UPDATE browser_tabs SET focused_at = ? WHERE chat_id = ?').run(this.now(chatId), chatId);
      })
      .immediate();
    this.emitPanel(chatId);
  }

  private redact(text: string): string {
    return this.secrets ? this.secrets.redact(text).text : text;
  }

  /**
   * Versions, titles and names stored before a value was known (an older engine, a secret added or rotated later):
   * rewritten with the value as `[secret NAME]`. Runs at engine start and after every secret value change; finding the
   * rows is one SQL search per value. With secure_delete on, the old bytes are zeroed in the database file, and the
   * WAL is checkpointed and truncated after. Returns how many rows changed.
   */
  redactStored(): number {
    if (!this.secrets) return 0;
    const r = this.secrets.redactor();
    if (!r.values.length) return 0;
    const any = (col: string) => r.values.map(() => `instr(${col}, ?) > 0`).join(' OR ');
    const versions = this.db.prepare(`SELECT doc_id, version, content FROM document_versions WHERE ${any('content')}`).all(...r.values) as { doc_id: string; version: number; content: string }[];
    const docs = this.db.prepare(`SELECT id, title, name FROM documents WHERE ${any('title')} OR ${any("COALESCE(name, '')")}`).all(...r.values, ...r.values) as { id: string; title: string; name: string | null }[];
    if (!versions.length && !docs.length) return 0;
    const was = this.db.pragma('secure_delete', { simple: true }) as number;
    this.db.pragma('secure_delete = ON');
    try {
      this.db
        .transaction(() => {
          const setV = this.db.prepare('UPDATE document_versions SET content = ? WHERE doc_id = ? AND version = ?');
          for (const v of versions) setV.run(r.redact(v.content), v.doc_id, v.version);
          const setD = this.db.prepare('UPDATE documents SET title = ?, name = ? WHERE id = ?');
          for (const d of docs) setD.run(r.redact(d.title), d.name === null ? null : r.redact(d.name), d.id);
        })
        .immediate();
    } finally {
      this.db.pragma(`secure_delete = ${was ? 'ON' : 'OFF'}`);
    }
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    for (const id of new Set([...versions.map((v) => v.doc_id), ...docs.map((d) => d.id)])) this.emitDoc(id);
    return versions.length + docs.length;
  }

  /** The agent's workspace in a project (#214): throws when it has none there or it is not ready (never another one). */
  private root(agentId: string, projectId: string): string {
    return workspaceOf(this.db, this.dataDir, agentId, projectId);
  }

  /**
   * The project of a new artifact (#213): `project` (the run's: its task's or its chat's, #501), else the project of
   * `cardId`, else the default one. Its file goes in the agent's workspace of that project (#214).
   */
  private projectFor(cardId: string | null, project?: string): string {
    if (project) return project;
    const r = cardId ? (this.db.prepare('SELECT project_id FROM cards WHERE id = ?').get(cardId) as { project_id: string } | undefined) : undefined;
    return r?.project_id ?? defaultProjectId(this.db);
  }

  get(id: string): Doc {
    const row = this.db.prepare(DOC_SELECT + ' WHERE d.id = ?').get(id) as Row | undefined;
    if (!row) throw new NotFoundError(`document ${id} not found`);
    return toDoc(row);
  }

  /** `project`: that project's artifacts only (#213); else those of active projects (`archived`: all). */
  list(filter: { cardId?: string; project?: string; archived?: boolean } = {}): Doc[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.cardId) {
      where.push('d.card_id = ?');
      args.push(filter.cardId);
    }
    if (filter.project) {
      where.push('d.project_id = ?');
      args.push(filter.project);
    } else if (!filter.cardId && !filter.archived) where.push(ACTIVE_PROJECT);
    const rows = this.db.prepare(`${DOC_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY d.updated_at DESC`).all(...args);
    return (rows as Row[]).map(toDoc);
  }

  /** The Library: every artifact, fresh (re-reads every agent's artifact folders: edits made outside Atlas), latest first. */
  library(filter: { project?: string; archived?: boolean } = {}): Doc[] {
    const agents = this.db.prepare('SELECT id FROM agents').all() as { id: string }[];
    for (const a of agents) this.sync(a.id, a.id);
    return this.list(filter);
  }

  /** Pin an artifact on top of its folder, or unpin it. */
  pin(id: string, pinned: boolean): Doc {
    assertActive(this.db, this.get(id).projectId, 'its Library');
    this.db.prepare('UPDATE documents SET pinned_at = ? WHERE id = ?').run(pinned ? new Date().toISOString() : null, id);
    return this.emitDoc(id);
  }

  /** Move an artifact to a folder (null: Unfiled). */
  move(id: string, folderId: string | null): Doc {
    const doc = this.get(id);
    assertActive(this.db, doc.projectId, 'its Library');
    if (folderId && this.folder(folderId).projectId !== doc.projectId) throw new InvalidError('that folder is in another project');
    this.db.prepare('UPDATE documents SET folder_id = ? WHERE id = ?').run(folderId, id);
    return this.emitDoc(id);
  }

  /**
   * Delete an artifact for good (#242): its file in the author's workspace, then in one transaction its row, every
   * version and its panel tabs. secure_delete is on (a version may have held a secret), and the WAL is checkpointed
   * after, like redactStored. A file that can't be deleted stops everything before the database changes (a file
   * left behind would be indexed again by the next sync). No workspace there any more, or no file: nothing to delete.
   */
  remove(id: string): { doc: Doc; versions: number; file: boolean } {
    const doc = this.get(id);
    assertActive(this.db, doc.projectId, 'its Library');
    const space = workspacesOf(this.db, this.dataDir, doc.agentId).find((w) => w.projectId === doc.projectId);
    let file = false;
    if (space) {
      const full = inside(space.dir, doc.path);
      try {
        unlinkSync(full);
        file = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
          throw new ConflictError(`could not delete the file ${doc.path} in @${doc.agentId}'s workspace (${(e as Error).message}): the artifact is kept`);
      }
    }
    const chats = (this.db.prepare('SELECT chat_id FROM panel_tabs WHERE doc_id = ?').all(id) as { chat_id: string }[]).map((r) => r.chat_id);
    const was = this.db.pragma('secure_delete', { simple: true }) as number;
    this.db.pragma('secure_delete = ON');
    let versions = 0;
    try {
      this.db
        .transaction(() => {
          this.db.prepare('DELETE FROM panel_tabs WHERE doc_id = ?').run(id);
          versions = this.db.prepare('DELETE FROM document_versions WHERE doc_id = ?').run(id).changes;
          this.db.prepare('DELETE FROM documents WHERE id = ?').run(id);
        })
        .immediate();
    } finally {
      this.db.pragma(`secure_delete = ${was ? 'ON' : 'OFF'}`);
    }
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    this.bus.emit({ type: 'document.deleted', id });
    for (const c of chats) this.emitPanel(c);
    return { doc, versions, file };
  }

  /**
   * Artifacts made in a direct chat of another project before #501 were filed under the default project, their file
   * in the agent's workspace there. Each one goes to its chat's project: the file moves to the agent's workspace of
   * that project, the row follows (same id, versions, tabs), its folder becomes the folder of that name there (the
   * old one is removed once empty). Only artifact_create's (named), unattached ones whose chat is the agent's own.
   * Run at each start; a file in the way or an unreachable workspace leaves the artifact where it is (logged).
   * Crash-safe: copy, then the row, then delete the old file. Returns how many moved.
   */
  refileChatArtifacts(): number {
    const fallback = defaultProjectOrNull(this.db);
    if (!fallback) return 0;
    const rows = this.db
      .prepare(
        `SELECT d.id, d.agent_id, d.path, d.project_id, d.folder_id, c.project_id AS chat_project FROM documents d
           JOIN cards c ON c.id = d.chat_id
          WHERE d.card_id IS NULL AND d.name IS NOT NULL AND c.board = 'direct' AND c.assignee = d.agent_id
            AND d.project_id = ? AND c.project_id <> d.project_id`,
      )
      .all(fallback) as { id: string; agent_id: string; path: string; project_id: string; folder_id: string | null; chat_project: string }[];
    let moved = 0;
    for (const r of rows) {
      try {
        const from = inside(this.root(r.agent_id, r.project_id), r.path);
        const to = inside(this.root(r.agent_id, r.chat_project), r.path);
        if (from === to) continue;
        if (this.db.prepare('SELECT 1 FROM documents WHERE agent_id = ? AND project_id = ? AND path = ?').get(r.agent_id, r.chat_project, r.path)) {
          console.error(`not moving artifact ${r.id} to its chat's project: ${r.path} is already an artifact there`);
          continue;
        }
        const has = (f: string) => statSync(f, { throwIfNoEntry: false })?.isFile() ?? false;
        if (has(from)) {
          const text = readFileSync(from);
          if (has(to) && !readFileSync(to).equals(text)) {
            console.error(`not moving artifact ${r.id} to its chat's project: another file ${r.path} is in the way`);
            continue;
          }
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, text);
        } else if (!has(to)) continue; // the file is gone: nothing to move
        this.db
          .transaction(() => {
            let folder: string | null = null;
            if (r.folder_id) {
              const name = this.folder(r.folder_id).name;
              folder = (this.folderNamed(name, r.chat_project) ?? this.createFolder(name, r.chat_project)).id;
            }
            this.db.prepare('UPDATE documents SET project_id = ?, folder_id = ?, file_stamp = ? WHERE id = ?').run(r.chat_project, folder, stampOf(to).stamp, r.id);
            if (r.folder_id && !this.db.prepare('SELECT 1 FROM documents WHERE folder_id = ?').get(r.folder_id)) this.db.prepare('DELETE FROM folders WHERE id = ?').run(r.folder_id);
          })
          .immediate();
        if (has(from)) unlinkSync(from);
        moved++;
        if (r.folder_id) this.emitFolders();
        this.emitDoc(r.id);
      } catch (e) {
        console.error(`moving artifact ${r.id} to its chat's project failed (retried at the next start)`, e);
      }
    }
    return moved;
  }

  /* ── Library folders (flat) ──────────────────────────────────────────── */

  /** `project`: that project's folders (#213); else every folder. */
  folders(project?: string): Folder[] {
    const rows = (project
      ? this.db.prepare('SELECT * FROM folders WHERE project_id = ? ORDER BY name COLLATE NOCASE').all(project)
      : this.db.prepare('SELECT * FROM folders ORDER BY name COLLATE NOCASE').all()) as { id: string; name: string; created_at: string; project_id: string }[];
    return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, projectId: r.project_id }));
  }

  folder(id: string): Folder {
    const f = this.folders().find((x) => x.id === id);
    if (!f) throw new NotFoundError(`folder ${id} not found`);
    return f;
  }

  /** A folder by name (case-insensitive) in a project (default: the default project), if any. */
  folderNamed(name: string, project = defaultProjectId(this.db)): Folder | null {
    return this.folders(project).find((f) => f.name.toLowerCase() === name.trim().toLowerCase()) ?? null;
  }

  createFolder(name: string, project = defaultProjectId(this.db)): Folder {
    const n = folderName(name);
    assertActive(this.db, project, 'its Library');
    if (this.folderNamed(n, project)) throw new ConflictError(`a folder named "${n}" exists already`);
    const id = 'fld_' + randomUUID().slice(0, 8);
    this.db.prepare('INSERT INTO folders (id, name, created_at, project_id) VALUES (?, ?, ?, ?)').run(id, n, new Date().toISOString(), project);
    this.emitFolders();
    return this.folder(id);
  }

  renameFolder(id: string, name: string): Folder {
    const f = this.folder(id);
    assertActive(this.db, f.projectId, 'its Library');
    const n = folderName(name);
    const other = this.folderNamed(n, f.projectId);
    if (other && other.id !== id) throw new ConflictError(`a folder named "${n}" exists already`);
    this.db.prepare('UPDATE folders SET name = ? WHERE id = ?').run(n, id);
    this.emitFolders();
    return this.folder(id);
  }

  /** Delete a folder: its artifacts move to Unfiled (nothing else is deleted). */
  deleteFolder(id: string): void {
    assertActive(this.db, this.folder(id).projectId, 'its Library');
    const moved = (this.db.prepare('SELECT id FROM documents WHERE folder_id = ?').all(id) as { id: string }[]).map((r) => r.id);
    this.db
      .transaction(() => {
        this.db.prepare('UPDATE documents SET folder_id = NULL WHERE folder_id = ?').run(id);
        this.db.prepare('DELETE FROM folders WHERE id = ?').run(id);
      })
      .immediate();
    this.emitFolders();
    for (const d of moved) this.emitDoc(d);
  }

  /* ── Search: titles and latest content, every folder ─────────────────── */

  /** `project`: that project's artifacts only (#213); else those of active projects. */
  search(query: string, limit = 50, project?: string): DocHit[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const rows = this.db
      .prepare(
        `SELECT d.id, v.content FROM documents d JOIN document_versions v ON v.doc_id = d.id AND v.version = d.version
         ORDER BY d.updated_at DESC`,
      )
      .all() as { id: string; content: string }[];
    const hits: DocHit[] = [];
    const active = new Set((this.db.prepare("SELECT id FROM projects WHERE status = 'active'").all() as { id: string }[]).map((p) => p.id));
    for (const r of rows) {
      const doc = this.get(r.id);
      if (project ? doc.projectId !== project : !active.has(doc.projectId)) continue;
      const inTitle = doc.title.toLowerCase().includes(q);
      const text = searchableText(doc.kind, r.content);
      const at = text.toLowerCase().indexOf(q);
      if (!inTitle && at < 0) continue;
      hits.push({ doc, snippet: at < 0 ? null : snippetAt(text, at, q.length) });
      if (hits.length >= limit) break;
    }
    // Title matches first, then content matches; latest first within each.
    return [...hits.filter((h) => h.doc.title.toLowerCase().includes(q)), ...hits.filter((h) => !h.doc.title.toLowerCase().includes(q))];
  }

  /* ── artifact_create / artifact_update ───────────────────────────────── */

  /**
   * A new artifact: its file is written in the agent's workspace (docs/, pages/, diagrams/ or links/, from the title
   * unless `path` is given) and indexed as v1. A link's content is its address.
   */
  create(agentId: string, a: { kind: DocKind; title: string; content: string; path?: string; folder?: string | null }, by: string, cardId: string | null = null, inProject?: string): Doc {
    const project = this.projectFor(cardId, inProject);
    assertActive(this.db, project, 'its Library');
    const root = this.root(agentId, project);
    const spec = KIND_FILE[a.kind];
    let rel = a.path?.trim() ? this.rel(root, a.path.trim()) : null;
    if (rel && docKindOf(rel) !== a.kind) throw new InvalidError(`${rel}: a ${a.kind} artifact needs a .${spec.ext} file`);
    if (!rel) {
      const base = slug(a.title) || 'untitled';
      rel = `${spec.dir}/${base}.${spec.ext}`;
      for (let n = 2; this.exists(root, rel); n++) rel = `${spec.dir}/${base}-${n}.${spec.ext}`;
    } else if (this.exists(root, rel)) throw new ConflictError(`${rel} exists already: use artifact_update`);
    const content = a.kind === 'url' ? a.content.trim() + '\n' : a.content;
    if (a.kind === 'url' && !/^(https?:\/\/|\/api\/files\/)/.test(content.trim())) throw new InvalidError('a link is an http(s) address or /api/files/<agent>/<path>');
    if (Buffer.byteLength(content) > MAX_DOC_BYTES) throw new InvalidError(`artifacts are at most ${MAX_DOC_BYTES} bytes`);
    const folder = a.folder?.trim() ? (this.folderNamed(a.folder, project) ?? this.createFolder(a.folder, project)) : null;
    const full = inside(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    const doc = this.record(agentId, project, rel, content, stampOf(full).stamp, by, cardId, a.title.trim()).doc;
    if (folder) this.db.prepare('UPDATE documents SET folder_id = ? WHERE id = ?').run(folder.id, doc.id);
    return folder ? this.emitDoc(doc.id) : doc;
  }

  /** A new version of an artifact: the whole content, or one exact replacement in it. */
  update(id: string, change: { content?: string; oldText?: string; newText?: string; title?: string }, by: string, cardId: string | null = null): Doc {
    const doc = this.get(id);
    assertActive(this.db, doc.projectId, 'its Library');
    const current = this.content(id).content;
    let next: string;
    if (change.content !== undefined) next = doc.kind === 'url' ? change.content.trim() + '\n' : change.content;
    else if (change.oldText !== undefined) {
      const n = current.split(change.oldText).length - 1;
      if (n !== 1) throw new InvalidError(n ? `old_text is found ${n} times: add context so it is unique` : 'old_text is not in the artifact');
      next = current.replace(change.oldText, () => change.newText ?? '');
    } else if (change.title === undefined) throw new InvalidError('give content, old_text/new_text or title');
    else next = current;
    if (Buffer.byteLength(next) > MAX_DOC_BYTES) throw new InvalidError(`artifacts are at most ${MAX_DOC_BYTES} bytes`);
    if (change.title !== undefined) this.db.prepare('UPDATE documents SET name = ? WHERE id = ?').run(this.redact(change.title.trim()) || null, id);
    const full = inside(this.root(doc.agentId, doc.projectId), doc.path);
    writeFileSync(full, next);
    const res = this.record(doc.agentId, doc.projectId, doc.path, next, stampOf(full).stamp, by, cardId);
    // A rename alone: the title changes without a new version.
    if (!res.changed && change.title !== undefined) {
      this.db.prepare('UPDATE documents SET title = ? WHERE id = ?').run(this.redact(docTitle(doc.path, next, change.title.trim() || null)), id);
      return this.emitDoc(id);
    }
    return res.doc;
  }

  /** An artifact by id, or by a path in the agent's workspace (indexed on the way). */
  resolve(agentId: string, ref: string, cardId: string | null = null, inProject?: string): Doc {
    if (/^doc_[\w-]+$/.test(ref)) return this.get(ref);
    return this.byPath(agentId, ref, cardId, inProject) ?? this.indexFile(agentId, ref, agentId, cardId, inProject);
  }

  /** The document of a file in the agent's workspace of `cardId`'s project (default project without a card), if indexed. */
  byPath(agentId: string, path: string, cardId: string | null = null, inProject?: string): Doc | null {
    const project = this.projectFor(cardId, inProject);
    const rel = this.rel(this.root(agentId, project), path);
    const row = this.db.prepare(DOC_SELECT + ' WHERE d.agent_id = ? AND d.project_id = ? AND d.path = ?').get(agentId, project, rel) as Row | undefined;
    return row ? toDoc(row) : null;
  }

  /** The artifact served at `/api/files/<filesRoot>/<path>` (#339: a link to it in a chat opens it in the panel), if any. */
  byServed(filesRoot: string, path: string): Doc | null {
    const row = this.db.prepare(`SELECT * FROM (${DOC_SELECT}) WHERE files_root = ? AND path = ?`).get(filesRoot, path) as Row | undefined;
    return row ? toDoc(row) : null;
  }

  /**
   * Index one file of an agent's workspace (of `cardId`'s project): create its document, or add a version if the
   * content changed. `cardId` attaches the document to that card when it isn't attached yet.
   */
  indexFile(agentId: string, path: string, by: string, cardId: string | null = null, inProject?: string): Doc {
    const project = this.projectFor(cardId, inProject);
    const root = this.root(agentId, project);
    const full = inside(root, path);
    const rel = this.rel(root, path);
    if (!docKindOf(rel)) throw new InvalidError(`${rel}: artifacts are .md, .html, .svg and .url files`);
    let st: ReturnType<typeof stampOf>;
    try {
      st = stampOf(full);
    } catch {
      throw new NotFoundError(`no file ${rel} in ${agentId}'s workspace`);
    }
    if (!st.isFile) throw new InvalidError(`${rel} is not a file`);
    if (st.size > MAX_DOC_BYTES) throw new InvalidError(`${rel} is ${st.size} bytes; documents are at most ${MAX_DOC_BYTES}`);
    const content = readFileSync(full, 'utf8');
    return this.record(agentId, project, rel, content, st.stamp, by, cardId).doc;
  }

  /**
   * Re-read the agent's indexed files that changed on disk, and index new files in docs/, pages/ and diagrams/.
   * `cardId`: only the workspace of its project (after a run's file tools); else every ready workspace of the agent.
   * Returns the documents that got a new version. Missing files are left as they were (their versions stay readable).
   */
  sync(agentId: string, by: string, cardId: string | null = null, inProject?: string): Doc[] {
    const spaces = cardId || inProject
      ? [{ projectId: this.projectFor(cardId, inProject), dir: this.root(agentId, this.projectFor(cardId, inProject)) }]
      : workspacesOf(this.db, this.dataDir, agentId);
    const changed: Doc[] = [];
    for (const { projectId, dir: root } of spaces) {
      const known = this.db.prepare('SELECT * FROM documents WHERE agent_id = ? AND project_id = ?').all(agentId, projectId) as Row[];
      const seen = new Set<string>();
      for (const r of known) {
        seen.add(r.path);
        let st: ReturnType<typeof stampOf>;
        try {
          st = stampOf(inside(root, r.path));
        } catch {
          continue; // deleted or moved: keep the versions
        }
        if (st.stamp === r.file_stamp || !st.isFile || st.size > MAX_DOC_BYTES) continue;
        const res = this.record(agentId, projectId, r.path, readFileSync(inside(root, r.path), 'utf8'), st.stamp, by, cardId);
        if (res.changed) changed.push(res.doc);
      }
      for (const rel of this.scan(root)) {
        if (seen.has(rel)) continue;
        const st = stampOf(join(root, rel));
        if (st.size > MAX_DOC_BYTES) continue;
        changed.push(this.record(agentId, projectId, rel, readFileSync(join(root, rel), 'utf8'), st.stamp, by, cardId).doc);
      }
    }
    return changed;
  }

  /** A version's text (default the latest, re-synced from the file first). */
  content(id: string, version?: number): DocContent {
    let doc = this.get(id);
    if (version === undefined) {
      doc = this.resync(doc);
      version = doc.version;
    }
    const row = this.db.prepare('SELECT content FROM document_versions WHERE doc_id = ? AND version = ?').get(id, version) as
      | { content: string }
      | undefined;
    if (!row) throw new NotFoundError(`document ${id} has no version ${version} (the last ${KEEP_VERSIONS} are kept)`);
    return { doc, version, content: row.content };
  }

  versions(id: string): DocVersion[] {
    this.get(id);
    return (
      this.db
        .prepare('SELECT version, updated_by, updated_at FROM document_versions WHERE doc_id = ? ORDER BY version DESC')
        .all(id) as { version: number; updated_by: string; updated_at: string }[]
    ).map((r) => ({ version: r.version, updatedBy: r.updated_by, updatedAt: r.updated_at }));
  }

  /** Go back to an earlier version: the file gets that content again, recorded as a new version (undoable). */
  restore(id: string, version: number, by: string): Doc {
    const doc = this.get(id);
    assertActive(this.db, doc.projectId, 'its Library');
    const { content } = this.content(id, version);
    const full = inside(this.root(doc.agentId, doc.projectId), doc.path);
    writeFileSync(full, content);
    return this.record(doc.agentId, doc.projectId, doc.path, content, stampOf(full).stamp, by, null).doc;
  }

  attach(id: string, cardId: string): Doc {
    this.kanban.get(cardId);
    this.db.prepare('UPDATE documents SET card_id = ? WHERE id = ?').run(cardId, id);
    return this.emitDoc(id);
  }

  /* ── Side panel tabs (one panel per direct chat) ─────────────────────── */

  tabs(chatId: string): PanelTab[] {
    const files = this.db
      .prepare('SELECT * FROM panel_files WHERE chat_id = ? ORDER BY opened_at, rowid')
      .all(chatId) as { path: string; opened_by: string; opened_at: string; focused_at: string; line: number | null; pos: number | null }[];
    const rows = this.db
      .prepare(
        `SELECT t.*, c.title AS card_title FROM panel_tabs t JOIN documents d ON d.id = t.doc_id
         LEFT JOIN cards c ON c.id = d.card_id WHERE t.chat_id = ? ORDER BY t.opened_at, t.rowid`,
      )
      .all(chatId) as { doc_id: string; opened_by: string; opened_at: string; focused_at: string; section: string | null; seen_version: number; card_title: string | null; pos: number | null }[];
    type Item = { opened_by: string; opened_at: string; focused_at: string; pos: number };
    const cards = this.db.prepare('SELECT * FROM panel_cards WHERE chat_id = ? ORDER BY opened_at, rowid').all(chatId) as (Item & { card_id: string })[];
    const lib = this.db.prepare('SELECT * FROM panel_library WHERE chat_id = ?').get(chatId) as Item | undefined;
    const term = this.db.prepare('SELECT * FROM panel_terminal WHERE chat_id = ?').get(chatId) as Item | undefined;
    const placed: { tab: PanelTab; pos: number | null }[] = [
      ...rows.map((r) => ({
        pos: r.pos,
        tab: {
          kind: 'artifact' as const,
          doc: this.get(r.doc_id),
          openedBy: r.opened_by,
          openedAt: r.opened_at,
          focusedAt: r.focused_at,
          section: r.section,
          seenVersion: r.seen_version,
          active: false,
          cardTitle: r.card_title,
        },
      })),
      ...files.map((r) => ({ pos: r.pos, tab: { kind: 'file' as const, path: r.path, openedBy: r.opened_by, openedAt: r.opened_at, focusedAt: r.focused_at, line: r.line, active: false } })),
      ...cards.map((r) => ({ pos: r.pos, tab: { kind: 'task' as const, card: this.kanban.get(r.card_id), openedBy: r.opened_by, openedAt: r.opened_at, focusedAt: r.focused_at, active: false } })),
      ...(lib ? [{ pos: lib.pos, tab: { kind: 'library' as const, openedBy: lib.opened_by, openedAt: lib.opened_at, focusedAt: lib.focused_at, active: false } }] : []),
      ...(term ? [{ pos: term.pos, tab: { kind: 'terminal' as const, cwd: this.chatRoot(chatId), openedBy: term.opened_by, openedAt: term.opened_at, focusedAt: term.focused_at, active: false } }] : []),
    ];
    // The chat's browser (#306): one tab, ordered with the others.
    const b = this.browserTab(chatId);
    if (b) placed.push({ pos: this.browserPos(chatId), tab: { kind: 'browser', tab: b.tab, openedAt: b.openedAt, focusedAt: b.focusedAt, active: false } });
    // One strip (#505): by position; a tab without one yet (a browser tab just made) goes last, by opening time.
    // Stable: tabs opened in the same millisecond keep their table order.
    placed.sort((x, y) => (x.pos ?? Infinity) - (y.pos ?? Infinity) || (x.tab.openedAt < y.tab.openedAt ? -1 : x.tab.openedAt > y.tab.openedAt ? 1 : 0));
    const tabs = placed.map((p) => p.tab);
    const active = tabs.reduce<PanelTab | null>((a, t) => (!a || t.focusedAt >= a.focusedAt ? t : a), null);
    if (active) active.active = true;
    return tabs;
  }

  /**
   * Open a document in a chat's panel (or focus it and scroll to `section` if it's open). `after`: a new tab goes right
   * after the active one (#505: a link clicked inside a tab), else at the end of the strip.
   */
  open(chatId: string, docId: string, by: string, section: string | null = null, after = false): PanelTab[] {
    this.chat(chatId);
    const doc = this.get(docId);
    const now = this.now(chatId);
    this.db
      .transaction(() => {
        const had = this.db.prepare('SELECT 1 FROM panel_tabs WHERE chat_id = ? AND doc_id = ?').get(chatId, docId);
        this.db.prepare('UPDATE documents SET chat_id = COALESCE(chat_id, ?) WHERE id = ?').run(chatId, docId);
        if (had) this.db.prepare('UPDATE panel_tabs SET focused_at = ?, section = ?, opened_by = ? WHERE chat_id = ? AND doc_id = ?').run(now, section, by, chatId, docId);
        else {
          this.db
            .prepare('INSERT INTO panel_tabs (chat_id, doc_id, opened_by, opened_at, focused_at, section, seen_version, pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(chatId, docId, by, now, now, section, doc.version, this.slot(chatId, after));
          const extra = this.db.prepare('SELECT doc_id FROM panel_tabs WHERE chat_id = ? ORDER BY focused_at DESC, rowid DESC LIMIT -1 OFFSET ?').all(chatId, MAX_TABS) as { doc_id: string }[];
          for (const e of extra) this.db.prepare('DELETE FROM panel_tabs WHERE chat_id = ? AND doc_id = ?').run(chatId, e.doc_id);
        }
      })
      .immediate();
    return this.emitPanel(chatId);
  }

  /**
   * Close one tab, or the whole panel (docId null). An agent's close (`byAgent`) never touches Master's terminal
   * (#506): its tab stays, and the agent's answer doesn't count it.
   */
  close(chatId: string, docId: string | null, byAgent = false): PanelTab[] {
    this.chat(chatId);
    if (docId) {
      const r = this.db.prepare('DELETE FROM panel_tabs WHERE chat_id = ? AND doc_id = ?').run(chatId, docId);
      if (!r.changes) throw new NotFoundError(`document ${docId} is not open in chat ${chatId}`);
    } else {
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM panel_tabs WHERE chat_id = ?').run(chatId);
        this.db.prepare('DELETE FROM panel_files WHERE chat_id = ?').run(chatId);
        this.db.prepare('DELETE FROM panel_cards WHERE chat_id = ?').run(chatId);
        this.db.prepare('DELETE FROM panel_library WHERE chat_id = ?').run(chatId);
        if (!byAgent) this.db.prepare('DELETE FROM panel_terminal WHERE chat_id = ?').run(chatId);
      })();
    }
    const tabs = this.emitPanel(chatId);
    return byAgent ? tabs.filter((t) => t.kind !== 'terminal') : tabs;
  }

  /**
   * Open a file of the chat's agent workspace in its pane (#303), or focus it and jump to `line`. `path` is already
   * checked against the workspace (WorkspaceFiles.resolve). Like artifacts, at most MAX_TABS files: the oldest go.
   */
  openFile(chatId: string, path: string, by: string, line: number | null = null, after = false): PanelTab[] {
    this.chat(chatId);
    const now = this.now(chatId);
    this.db
      .transaction(() => {
        const r = this.db.prepare('UPDATE panel_files SET focused_at = ?, line = ?, opened_by = ? WHERE chat_id = ? AND path = ?').run(now, line, by, chatId, path);
        if (r.changes) return;
        this.db.prepare('INSERT INTO panel_files (chat_id, path, opened_by, opened_at, focused_at, line, pos) VALUES (?, ?, ?, ?, ?, ?, ?)').run(chatId, path, by, now, now, line, this.slot(chatId, after));
        const extra = this.db.prepare('SELECT path FROM panel_files WHERE chat_id = ? ORDER BY focused_at DESC, rowid DESC LIMIT -1 OFFSET ?').all(chatId, MAX_TABS) as { path: string }[];
        for (const e of extra) this.db.prepare('DELETE FROM panel_files WHERE chat_id = ? AND path = ?').run(chatId, e.path);
      })
      .immediate();
    return this.emitPanel(chatId);
  }

  closeFile(chatId: string, path: string): PanelTab[] {
    this.chat(chatId);
    const r = this.db.prepare('DELETE FROM panel_files WHERE chat_id = ? AND path = ?').run(chatId, path);
    if (!r.changes) throw new NotFoundError(`file ${path} is not open in chat ${chatId}`);
    return this.emitPanel(chatId);
  }

  /** The user shows a file tab: it becomes the active one (no line to jump to any more). */
  focusFile(chatId: string, path: string): PanelTab[] {
    const r = this.db.prepare('UPDATE panel_files SET focused_at = ?, line = NULL WHERE chat_id = ? AND path = ?').run(this.now(chatId), chatId, path);
    if (!r.changes) throw new NotFoundError(`file ${path} is not open in chat ${chatId}`);
    return this.emitPanel(chatId);
  }

  /** The user shows a tab: it becomes the active one and its changes count as seen. */
  focus(chatId: string, docId: string): PanelTab[] {
    const doc = this.get(docId);
    const r = this.db
      .prepare('UPDATE panel_tabs SET focused_at = ?, seen_version = ?, section = NULL WHERE chat_id = ? AND doc_id = ?')
      .run(this.now(chatId), this.resync(doc).version, chatId, docId);
    if (!r.changes) throw new NotFoundError(`document ${docId} is not open in chat ${chatId}`);
    return this.emitPanel(chatId);
  }

  /** The user dismisses the « changed » marks of a tab. */
  seen(chatId: string, docId: string): PanelTab[] {
    const doc = this.get(docId);
    const r = this.db.prepare('UPDATE panel_tabs SET seen_version = ? WHERE chat_id = ? AND doc_id = ?').run(doc.version, chatId, docId);
    if (!r.changes) throw new NotFoundError(`document ${docId} is not open in chat ${chatId}`);
    return this.emitPanel(chatId);
  }

  /**
   * Open a task in a chat's pane (#505), or focus its tab. Like a document: `after` puts a new tab right after the
   * active one. Only tasks: a chat is not a tab.
   */
  openTask(chatId: string, cardId: string, by: string, after = false): PanelTab[] {
    this.chat(chatId);
    if (this.kanban.get(cardId).board === 'direct') throw new InvalidError(`${cardId} is a chat, not a task`);
    const now = this.now(chatId);
    this.db
      .transaction(() => {
        const r = this.db.prepare('UPDATE panel_cards SET focused_at = ? WHERE chat_id = ? AND card_id = ?').run(now, chatId, cardId);
        if (r.changes) return;
        this.db.prepare('INSERT INTO panel_cards (chat_id, card_id, opened_by, opened_at, focused_at, pos) VALUES (?, ?, ?, ?, ?, ?)').run(chatId, cardId, by, now, now, this.slot(chatId, after));
        const extra = this.db.prepare('SELECT card_id FROM panel_cards WHERE chat_id = ? ORDER BY focused_at DESC, rowid DESC LIMIT -1 OFFSET ?').all(chatId, MAX_TABS) as { card_id: string }[];
        for (const e of extra) this.db.prepare('DELETE FROM panel_cards WHERE chat_id = ? AND card_id = ?').run(chatId, e.card_id);
      })
      .immediate();
    return this.emitPanel(chatId);
  }

  closeTask(chatId: string, cardId: string): PanelTab[] {
    this.chat(chatId);
    const r = this.db.prepare('DELETE FROM panel_cards WHERE chat_id = ? AND card_id = ?').run(chatId, cardId);
    if (!r.changes) throw new NotFoundError(`task ${cardId} is not open in chat ${chatId}`);
    return this.emitPanel(chatId);
  }

  focusTask(chatId: string, cardId: string): PanelTab[] {
    const r = this.db.prepare('UPDATE panel_cards SET focused_at = ? WHERE chat_id = ? AND card_id = ?').run(this.now(chatId), chatId, cardId);
    if (!r.changes) throw new NotFoundError(`task ${cardId} is not open in chat ${chatId}`);
    return this.emitPanel(chatId);
  }

  /** The project's Library as a tab (#505): one per chat, opened at the end of the strip or focused. */
  openLibrary(chatId: string, by: string): PanelTab[] {
    this.chat(chatId);
    const now = this.now(chatId);
    this.db
      .transaction(() => {
        const r = this.db.prepare('UPDATE panel_library SET focused_at = ? WHERE chat_id = ?').run(now, chatId);
        if (!r.changes) this.db.prepare('INSERT INTO panel_library (chat_id, opened_by, opened_at, focused_at, pos) VALUES (?, ?, ?, ?, ?)').run(chatId, by, now, now, this.slot(chatId, false));
      })
      .immediate();
    return this.emitPanel(chatId);
  }

  closeLibrary(chatId: string): PanelTab[] {
    this.chat(chatId);
    const r = this.db.prepare('DELETE FROM panel_library WHERE chat_id = ?').run(chatId);
    if (!r.changes) throw new NotFoundError(`the Library is not open in chat ${chatId}`);
    return this.emitPanel(chatId);
  }

  /**
   * Master's terminal as a tab (#506): one per chat, opened at the end of the strip or focused. Only the tab is here;
   * its shell runs in the desktop app (apps/desktop/src/terminal.ts) and never passes through the engine. Only the
   * user's routes call this: no agent tool opens, reads or names it.
   */
  openTerminal(chatId: string, by: string): PanelTab[] {
    this.chat(chatId);
    const now = this.now(chatId);
    this.db
      .transaction(() => {
        const r = this.db.prepare('UPDATE panel_terminal SET focused_at = ? WHERE chat_id = ?').run(now, chatId);
        if (!r.changes) this.db.prepare('INSERT INTO panel_terminal (chat_id, opened_by, opened_at, focused_at, pos) VALUES (?, ?, ?, ?, ?)').run(chatId, by, now, now, this.slot(chatId, false));
      })
      .immediate();
    return this.emitPanel(chatId);
  }

  closeTerminal(chatId: string): PanelTab[] {
    this.chat(chatId);
    const r = this.db.prepare('DELETE FROM panel_terminal WHERE chat_id = ?').run(chatId);
    if (!r.changes) throw new NotFoundError(`the terminal is not open in chat ${chatId}`);
    return this.emitPanel(chatId);
  }

  /** Where the chat's terminal starts (#506): its agent's workspace in the chat's project; null without one. */
  private chatRoot(chatId: string): string | null {
    const card = this.kanban.get(chatId);
    if (!card.assignee) return null;
    try {
      return this.root(card.assignee, card.projectId);
    } catch (e) {
      if (e instanceof ConflictError || e instanceof NotFoundError) return null; // no workspace there (yet): the shell starts in the home folder
      throw e;
    }
  }

  /* ── internals ─────────────────────────────────────────────────────────── */

  /** The tables holding a chat's tabs, each with a `pos` (#505). */
  private static readonly TAB_TABLES = ['panel_tabs', 'panel_files', 'panel_cards', 'panel_library', 'panel_terminal', 'browser_tabs'] as const;

  /** The browser tab's position (browserChanged gives a new tab the end of the strip). */
  private browserPos(chatId: string): number | null {
    return (this.db.prepare('SELECT pos FROM browser_tabs WHERE chat_id = ?').get(chatId) as { pos: number | null } | undefined)?.pos ?? null;
  }

  /**
   * The position of a new tab (inside the caller's transaction): the end of the strip, or right after the active tab
   * (`after`), the tabs behind it moving one place on.
   */
  private slot(chatId: string, after: boolean): number {
    const all = Documents.TAB_TABLES.map((t) => `SELECT pos, focused_at FROM ${t} WHERE chat_id = @chat`).join(' UNION ALL ');
    const end = (this.db.prepare(`SELECT COALESCE(MAX(pos), 0) + 1 AS p FROM (${all})`).get({ chat: chatId }) as { p: number }).p;
    if (!after) return end;
    const active = this.db.prepare(`SELECT pos FROM (${all}) ORDER BY focused_at DESC LIMIT 1`).get({ chat: chatId }) as { pos: number | null } | undefined;
    if (active?.pos == null) return end;
    for (const t of Documents.TAB_TABLES) this.db.prepare(`UPDATE ${t} SET pos = pos + 1 WHERE chat_id = ? AND pos > ?`).run(chatId, active.pos);
    return active.pos + 1;
  }

  private chat(chatId: string): void {
    if (this.kanban.get(chatId).board !== 'direct') throw new ConflictError(`${chatId} is not a direct chat: panels belong to chats`);
  }

  /** A timestamp strictly after the chat's latest focus, so the order of tabs is exact even within a millisecond. */
  private now(chatId: string): string {
    const now = new Date().toISOString();
    const last = (
      this.db.prepare('SELECT MAX(m) AS m FROM (SELECT MAX(focused_at) AS m FROM panel_tabs WHERE chat_id = ? UNION ALL SELECT MAX(focused_at) FROM panel_files WHERE chat_id = ? UNION ALL SELECT MAX(focused_at) FROM panel_cards WHERE chat_id = ? UNION ALL SELECT focused_at FROM panel_library WHERE chat_id = ? UNION ALL SELECT focused_at FROM panel_terminal WHERE chat_id = ? UNION ALL SELECT focused_at FROM browser_tabs WHERE chat_id = ?)').get(chatId, chatId, chatId, chatId, chatId, chatId) as {
        m: string | null;
      }
    ).m;
    return last && last >= now ? new Date(Date.parse(last) + 1).toISOString() : now;
  }

  private rel(root: string, path: string): string {
    return relative(root, inside(root, path)).split(sep).join('/');
  }

  private resync(doc: Doc): Doc {
    let root: string;
    let st: ReturnType<typeof stampOf>;
    try {
      root = this.root(doc.agentId, doc.projectId);
      st = stampOf(inside(root, doc.path));
    } catch {
      return doc; // file gone, or no workspace there any more (a removed member's): its versions stay readable
    }
    const row = this.db.prepare('SELECT file_stamp FROM documents WHERE id = ?').get(doc.id) as { file_stamp: string | null };
    if (st.stamp === row.file_stamp || !st.isFile || st.size > MAX_DOC_BYTES) return doc;
    return this.record(doc.agentId, doc.projectId, doc.path, readFileSync(inside(root, doc.path), 'utf8'), st.stamp, doc.agentId, null).doc;
  }

  /** docs/, pages/, diagrams/, links/ artifact files (3 levels deep, capped). */
  private scan(root: string): string[] {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (out.length >= SCAN_CAP || e.name.startsWith('.') || e.name === 'node_modules') continue;
        const p = join(dir, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.isFile() && docKindOf(e.name)) out.push(relative(root, p).split(sep).join('/'));
      }
    };
    for (const f of DOC_FOLDERS) walk(join(root, f), 1);
    return out;
  }

  private record(agentId: string, projectId: string, rel: string, raw: string, stamp: string, by: string, cardId: string | null, rawName: string | null = null): { doc: Doc; changed: boolean } {
    // Every road that stores a file's text comes here (sync, indexFile, artifact_create/update, restore): no known
    // secret value reaches SQLite (#226). The file on disk stays as the agent wrote it.
    const content = this.redact(raw);
    const name = rawName === null ? null : this.redact(rawName);
    const kind = docKindOf(rel)!;
    const now = new Date().toISOString();
    let changed = false;
    const doc = this.db
      .transaction(() => {
        const row = this.db.prepare('SELECT * FROM documents WHERE agent_id = ? AND project_id = ? AND path = ?').get(agentId, projectId, rel) as Row | undefined;
        const title = docTitle(rel, content, row?.name ?? name);
        if (!row) {
          const id = newId();
          this.db
            .prepare('INSERT INTO documents (id, agent_id, path, kind, title, card_id, version, updated_by, updated_at, file_stamp, name, project_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)')
            .run(id, agentId, rel, kind, title, cardId, by, now, stamp, name, projectId);
          this.db.prepare('INSERT INTO document_versions VALUES (?, 1, ?, ?, ?)').run(id, content, by, now);
          changed = true;
          return this.get(id);
        }
        const last = this.db.prepare('SELECT content FROM document_versions WHERE doc_id = ? AND version = ?').get(row.id, row.version) as
          | { content: string }
          | undefined;
        if (last?.content === content) {
          this.db.prepare('UPDATE documents SET file_stamp = ?, card_id = COALESCE(card_id, ?) WHERE id = ?').run(stamp, cardId, row.id);
          return this.get(row.id);
        }
        const version = row.version + 1;
        this.db
          .prepare('UPDATE documents SET title = ?, version = ?, updated_by = ?, updated_at = ?, file_stamp = ?, card_id = COALESCE(card_id, ?) WHERE id = ?')
          .run(title, version, by, now, stamp, cardId, row.id);
        this.db.prepare('INSERT INTO document_versions VALUES (?, ?, ?, ?, ?)').run(row.id, version, content, by, now);
        this.db.prepare('DELETE FROM document_versions WHERE doc_id = ? AND version <= ?').run(row.id, version - KEEP_VERSIONS);
        changed = true;
        return this.get(row.id);
      })
      .immediate();
    if (changed) this.bus.emit({ type: 'document.updated', doc });
    return { doc, changed };
  }

  private emitDoc(id: string): Doc {
    const doc = this.get(id);
    this.bus.emit({ type: 'document.updated', doc });
    return doc;
  }

  private emitFolders(): void {
    this.bus.emit({ type: 'folders.updated', folders: this.folders() });
  }

  private exists(root: string, rel: string): boolean {
    try {
      statSync(inside(root, rel));
      return true;
    } catch {
      return false;
    }
  }

  private emitPanel(chatId: string): PanelTab[] {
    const tabs = this.tabs(chatId);
    this.bus.emit({ type: 'panel.updated', chatId, tabs });
    return tabs;
  }
}

const newId = () => 'doc_' + randomUUID().slice(0, 8);

/** A file name from a title: « Artifacts viewer spec » → artifacts-viewer-spec. */
export const slug = (title: string) =>
  title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');

function folderName(name: string): string {
  const n = name.trim().replace(/\s+/g, ' ');
  if (!n) throw new InvalidError('a folder needs a name');
  if (n.length > 60) throw new InvalidError('folder names are at most 60 characters');
  return n;
}

/** The text search looks in: html and svg without their tags, scripts and styles. */
export function searchableText(kind: DocKind, content: string): string {
  if (kind === 'markdown' || kind === 'url') return content;
  return content
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ');
}

/** About 120 characters around a match, on one line, with … where cut. */
export function snippetAt(text: string, at: number, len: number): string {
  const from = Math.max(0, at - 50);
  const to = Math.min(text.length, at + len + 70);
  const s = text.slice(from, to).replace(/\s+/g, ' ').trim();
  return (from > 0 ? '…' : '') + s + (to < text.length ? '…' : '');
}
