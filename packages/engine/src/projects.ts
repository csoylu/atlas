import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CHAT_AGENT, CreateProject, FREE_PROJECT, PROJECT_HUES, UpdateProject, type NetworkLevel, type KeptWorkspace, type Project, type ProjectFile, type RepoCheck } from '@atlas/shared';
import type { Db } from './store/db.ts';
import type { Bus } from './events.ts';
import { ConflictError, InvalidError, NotFoundError } from './kanban.ts';

/**
 * Projects (#213, design §17). A project owns chats (cards.project_id), artifacts and folders, workflows (null =
 * global), memories and secrets. Atlas v2 (#562): no named agents, no members; every chat of a project works in its own
 * folder (chatBase).
 */

interface ProjectRow {
  id: string;
  name: string;
  repo: string | null;
  ci_job: string | null;
  review_seeded: number;
  colour: number;
  network: NetworkLevel;
  allowed_hosts: string;
  status: 'active' | 'archived';
  created_at: string;
  archived_at: string | null;
  instructions: string;
  default_model: string | null;
}
interface KeptRow {
  project_id: string;
  agent_id: string;
  path: string;
  home: number;
  kept_at: string;
}

/** Where a project's clone goes: data/projects/<project>/<who> (#245); the chats' checkout is <who> = CHAT_AGENT (#560). */
export const cloneDir = (dataDir: string, agentId: string, projectId: string) => resolve(dataDir, 'projects', projectId, agentId);
/**
 * The shared folder of a project without a repo (#559): every chat of the project reads and writes the same files.
 * Outside every agent's workdir and every clone (data/projects/<project>/<agent>), so no other project's run reaches it.
 */
export const projectFilesDir = (dataDir: string, projectId: string) => resolve(dataDir, 'project-files', projectId);
/**
 * Free chats' folders (#560, decision 5a): each free chat's own scratch folder is inside it (atlas-chats/<chat>), outside
 * every agent's workdir, every clone and every project's shared folder.
 */
export const freeChatsDir = (dataDir: string) => resolve(dataDir, 'free-chats');

/** `a` is `b` or a folder inside it. */
const within = (a: string, b: string): boolean => {
  const rel = relative(b, a);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

/**
 * The workspace of `agentId` in `projectId`: the chats' base for CHAT_AGENT (the only one that runs, #562), else the
 * workspace kept from a named agent there (its artifacts stay in the Library). Throws when there is none.
 */
export function workspaceOf(db: Db, dataDir: string, agentId: string, projectId: string): string {
  if (agentId === CHAT_AGENT) return chatBase(db, dataDir, projectId);
  const k = db.prepare('SELECT path FROM kept_workspaces WHERE project_id = ? AND agent_id = ?').get(projectId, agentId) as { path: string } | undefined;
  if (!k) throw new ConflictError(`@${agentId} has no workspace in this project: named agents are gone (Atlas v2)`);
  return k.path;
}

/**
 * The workspace of a project's chats (#560): the folder that holds their own folders
 * (atlas-chats/<chat>) and what the sandbox lets them write. A repo project: the project's checkout for these chats
 * (cloned once, before the first chat's worktree: Projects.chatCheckout); one without: its shared folder; free chats:
 * freeChatsDir.
 */
export function chatBase(db: Db, dataDir: string, projectId: string): string {
  if (projectId === FREE_PROJECT) return freeChatsDir(dataDir);
  const p = projectRow(db, projectId);
  if (!p.repo) return projectFilesDir(dataDir, p.id);
  const dir = cloneDir(dataDir, CHAT_AGENT, p.id);
  if (!existsSync(join(dir, '.git'))) throw new ConflictError(`${p.name}'s checkout for chats is not cloned yet: a new chat clones it`);
  return dir;
}

/**
 * How a workspace is served (#214): `/api/files/<root>/<path>`: `chat@<project>` for a project's chats (#560);
 * `<agent>` or `<agent>@<project>` for a workspace kept from a named agent (#562), where its artifacts stay.
 */
export function filesRoot(db: Db, agentId: string, projectId: string): string {
  if (agentId === CHAT_AGENT) return `${CHAT_AGENT}@${projectId}`;
  const k = db.prepare('SELECT home FROM kept_workspaces WHERE project_id = ? AND agent_id = ?').get(projectId, agentId) as { home: number } | undefined;
  return !k || k.home === 1 ? agentId : `${agentId}@${projectId}`;
}

/** The folder behind `/api/files/<root>/…`: a project's chats' base, or a kept workspace. */
export function filesDir(db: Db, dataDir: string, root: string): { agentId: string; dir: string } {
  const at = root.indexOf('@');
  const agentId = at < 0 ? root : root.slice(0, at);
  const projectId = at < 0 ? null : root.slice(at + 1);
  if (agentId === CHAT_AGENT && projectId) return { agentId, dir: chatBase(db, dataDir, projectId) };
  const kept = (projectId
    ? db.prepare('SELECT path FROM kept_workspaces WHERE project_id = ? AND agent_id = ?').get(projectId, agentId)
    : db.prepare('SELECT path FROM kept_workspaces WHERE agent_id = ? AND home = 1').get(agentId)) as { path: string } | undefined;
  if (!kept) throw new NotFoundError(`no workspace ${root}`);
  return { agentId, dir: kept.path };
}

/**
 * What the Library re-reads for artifacts: for CHAT_AGENT, the chats' base of every active project that has one ready
 * (and the free chats'); else the workspaces kept from that named agent (#562), one per project.
 */
export function workspacesOf(db: Db, dataDir: string, agentId: string): { projectId: string; dir: string }[] {
  if (agentId === CHAT_AGENT) {
    const ids = (db.prepare("SELECT id FROM projects WHERE status = 'active' ORDER BY created_at, rowid").pluck().all() as string[]);
    return ids.flatMap((projectId) => {
      try {
        const dir = chatBase(db, dataDir, projectId);
        return existsSync(dir) ? [{ projectId, dir }] : [];
      } catch (e) {
        if (e instanceof ConflictError) return []; // a repo project not cloned yet: no artifact there
        throw e;
      }
    });
  }
  return (db.prepare('SELECT project_id, path FROM kept_workspaces WHERE agent_id = ? ORDER BY home DESC, kept_at').all(agentId) as { project_id: string; path: string }[]).map((k) => ({ projectId: k.project_id, dir: k.path }));
}

/** The default project: the oldest active one (what an artifact or folder gets when none is given). */
export function defaultProjectId(db: Db): string {
  const id = defaultProjectOrNull(db);
  if (!id) throw new ConflictError('there is no active project: restore one in Settings → Projects');
  return id;
}

/** The default project, or null when every project is archived. */
export function defaultProjectOrNull(db: Db): string | null {
  const r = db.prepare(`SELECT id FROM projects WHERE status = 'active' AND id != '${FREE_PROJECT}' ORDER BY created_at, rowid LIMIT 1`).get() as { id: string } | undefined;
  return r?.id ?? null;
}

export function projectRow(db: Db, id: string): ProjectRow {
  const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
  if (!r) throw new NotFoundError(`project ${id} not found`);
  return r;
}

/**
 * Mark the running runs matching `where` (over runs r JOIN cards c) stopped with `why`, inside the caller's transaction
 * (#246). Their tool calls are left to the run that ends them (or to the next start's recovery).
 */
function stopRunRows(db: Db, where: string, params: unknown[], why: string): void {
  db.prepare(
    `UPDATE runs SET status = 'stopped', error = ?, ended_at = ? WHERE status = 'running' AND id IN (SELECT r.id FROM runs r JOIN cards c ON c.id = r.card_id WHERE ${where})`,
  ).run(why, new Date().toISOString(), ...params);
}

/** The model a chat runs on (#559): its own (picked above the composer), else its project's default. null = the app's. */
export function cardModel(db: Db, card: { modelId: string | null; projectId: string }): string | null {
  if (card.modelId) return card.modelId;
  const project = (db.prepare('SELECT default_model FROM projects WHERE id = ?').get(card.projectId) as { default_model: string | null } | undefined)?.default_model;
  // Then the app's default model (Settings → Models), as the composer shows it (#562: a project starts with none).
  return project || ((db.prepare("SELECT value FROM settings WHERE key = 'default_model'").pluck().get() as string | undefined) ?? null) || null;
}

/** Refuse writing into an archived project (read-only: nothing is deleted, nothing moves). */
export function assertActive(db: Db, projectId: string, what = 'it'): void {
  const p = projectRow(db, projectId);
  if (p.status === 'archived') throw new ConflictError(`project ${p.name} is archived: ${what} is read-only. Restore the project in Settings → Projects first.`);
}

/** Which project a tool call acts on: always the run's own (#562: no lead crosses projects). */
export function scopeFor(db: Db, _agentId: string, runProject: string, asked: unknown): string {
  if (asked === undefined || asked === null || asked === '') return runProject;
  if (typeof asked !== 'string') throw new InvalidError('project must be a project id or name');
  const target = resolveProject(db, asked);
  if (target === runProject) return target;
  throw new InvalidError(`you work in project ${projectRow(db, runProject).name}: a chat acts only on its own project (${projectRow(db, target).name})`);
}

/** A project by id or name (case-insensitive). */
export function resolveProject(db: Db, ref: string): string {
  const r = db.prepare('SELECT id FROM projects WHERE id = ? OR name = ? COLLATE NOCASE').get(ref.trim(), ref.trim()) as { id: string } | undefined;
  if (!r) throw new NotFoundError(`project ${ref} not found`);
  return r.id;
}

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'project';

/** `gh` for the repo check: args → stdout. Injected in tests. */
export type GhRun = (args: string[]) => Promise<string>;

export function ghRunner(env: () => Promise<NodeJS.ProcessEnv>, gh = 'gh'): GhRun {
  return async (args) => {
    const e = await env();
    return new Promise((resolve, reject) => {
      execFile(gh, args, { env: e, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error('gh not found on PATH (install the GitHub CLI and run gh auth login)'));
          const msg = String(stderr).trim().split('\n').find((l) => l.trim()) ?? err.message;
          return reject(new Error(`gh: ${msg}`));
        }
        resolve(String(stdout));
      });
    });
  };
}

/**
 * Clone `repo` (owner/name) into `dir` (a folder that does not exist yet). `onProgress`: git's receiving percentage.
 * Rejects with a message for Master when it fails. Injected in tests (a local bare repo).
 */
export type CloneRun = (repo: string, dir: string, o: { env: NodeJS.ProcessEnv; signal: AbortSignal; onProgress: (pct: number) => void }) => Promise<void>;

/**
 * Run a clone command (git or gh), reading git's progress from stderr (`Receiving objects:  62% (…)`). The error is the
 * last meaningful stderr line.
 */
export function spawnClone(cmd: string, args: string[], o: Parameters<CloneRun>[2]): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { env: { ...o.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'ignore', 'pipe'], signal: o.signal });
    let tail = '';
    child.stderr.on('data', (b: Buffer) => {
      const text = b.toString();
      tail = (tail + text).slice(-4000);
      for (const m of text.matchAll(/Receiving objects:\s+(\d+)%/g)) o.onProgress(Number(m[1]));
    });
    child.on('error', (e: NodeJS.ErrnoException) =>
      fail(e.code === 'ENOENT' ? new Error(`${cmd} not found on PATH${cmd === 'gh' ? ' (install the GitHub CLI and run gh auth login)' : ''}`) : e),
    );
    child.on('close', (code) => {
      if (code === 0) return done();
      const lines = tail.split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !/^(Cloning into|remote: (Counting|Compressing|Enumerating|Total)|Receiving|Resolving)/.test(l));
      fail(new Error(lines.at(-1) ?? `${cmd} exited with code ${code}`));
    });
  });
}

/** The default clone: `gh repo clone`, so Master's gh login reads private repos (git through the login-shell env). */
export const ghClone =
  (gh = 'gh'): CloneRun =>
  (repo, dir, o) =>
    spawnClone(gh, ['repo', 'clone', repo, dir, '--', '--progress'], o);

/** A clone failure as the Settings card says it (mockup « Clone failed »). */
function cloneMessage(repo: string, e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/not found|could not resolve|could not read|repository .* does not exist|authentication|permission/i.test(msg))
    return `Can't reach ${repo}: GitHub has no repo by that name, or your GitHub login (gh) can't read it. (${msg})`;
  return `Cloning ${repo} failed: ${msg}`;
}

/** The free chats' project (#560) is not one Master edits, archives or adds members to: it has no page. */
function notFree(id: string): void {
  if (id === FREE_PROJECT) throw new InvalidError('free chats have no project settings');
}

const nonEmpty = (dir: string) => existsSync(dir) && readdirSync(dir).length > 0;

export interface ProjectsOptions {
  dataDir: string;
  /** How a repo is cloned (default: gh repo clone). */
  clone: CloneRun;
  /** The environment git runs in (#136: the login shell's PATH, Master's gh login). */
  env: () => Promise<NodeJS.ProcessEnv>;
}

export class Projects {
  /** Clones of a project's checkout for its chats (#560), by `project/chat`: one at a time per project. */
  private chatClones = new Map<string, Promise<string>>();
  private chatAborts = new Set<AbortController>();

  constructor(
    private db: Db,
    private bus: Bus,
    private gh: GhRun,
    private o: ProjectsOptions,
  ) {}

  /** Active projects (oldest first), archived ones too with `archived`. */
  list(opts: { archived?: boolean } = {}): Project[] {
    // The free chats' project (#560) is never listed: it has no page, no members and no settings.
    const rows = this.db.prepare(`SELECT * FROM projects WHERE id != '${FREE_PROJECT}' ${opts.archived ? '' : "AND status = 'active'"} ORDER BY created_at, rowid`).all() as ProjectRow[];
    const def = defaultProjectOrNull(this.db);
    return rows.map((r) => this.toProject(r, def));
  }

  get(id: string): Project {
    return this.toProject(projectRow(this.db, resolveProject(this.db, id)), defaultProjectOrNull(this.db));
  }

  defaultId(): string {
    return defaultProjectId(this.db);
  }

  /** Refuse a write into an archived project (read-only). */
  assertActive(projectId: string, what?: string): void {
    assertActive(this.db, projectId, what);
  }

  create(input: CreateProject): Project {
    const c = CreateProject.parse(input);
    const id = this.db
      .transaction(() => {
        if (this.db.prepare('SELECT 1 FROM projects WHERE name = ? COLLATE NOCASE').get(c.name)) throw new ConflictError(`a project named ${c.name} exists already`);
        if (c.repo && this.db.prepare('SELECT 1 FROM projects WHERE repo = ? COLLATE NOCASE').get(c.repo)) throw new ConflictError(`another project already has the repo ${c.repo}`);
        let id = slugOf(c.name);
        for (let n = 2; this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id); n++) id = `${slugOf(c.name)}-${n}`;
        const used = new Set((this.db.prepare('SELECT colour FROM projects').all() as { colour: number }[]).map((r) => r.colour));
        const colour = c.colour ?? PROJECT_HUES.find((h) => !used.has(h)) ?? PROJECT_HUES[used.size % PROJECT_HUES.length]!;
        this.db
          .prepare('INSERT INTO projects (id, name, repo, ci_job, colour, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, c.name, c.repo, c.ciJob, colour, new Date().toISOString());
        return id;
      })
      .immediate();
    this.resume();
    return this.emit(id);
  }

  update(id: string, patch: UpdateProject): Project {
    const p = UpdateProject.parse(patch);
    const before = this.get(id);
    notFree(before.id);
    this.db
      .transaction(() => {
        if (before.status === 'archived') throw new ConflictError(`project ${before.name} is archived: restore it to edit it`);
        if (p.name !== undefined && p.name !== before.name) {
          if (this.db.prepare('SELECT 1 FROM projects WHERE name = ? COLLATE NOCASE AND id != ?').get(p.name, before.id)) throw new ConflictError(`a project named ${p.name} exists already`);
          this.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(p.name, before.id);
        }
        if (p.repo !== undefined && p.repo !== before.repo) {
          // Fixed once set, except while its chats have no checkout of it yet (« Fix the repo name » after a failed clone).
          const used = existsSync(cloneDir(this.o.dataDir, CHAT_AGENT, before.id));
          if (before.repo && used) throw new ConflictError(`the repo of ${before.name} is fixed (${before.repo}): another repo is another project`);
          if (p.repo && this.db.prepare('SELECT 1 FROM projects WHERE repo = ? COLLATE NOCASE AND id != ?').get(p.repo, before.id)) throw new ConflictError(`another project already has the repo ${p.repo}`);
          this.db.prepare('UPDATE projects SET repo = ? WHERE id = ?').run(p.repo, before.id);
        }
        if (p.instructions !== undefined) this.db.prepare('UPDATE projects SET instructions = ? WHERE id = ?').run(p.instructions.trim(), before.id);
        if (p.defaultModel !== undefined) {
          if (p.defaultModel && !this.db.prepare('SELECT 1 FROM models WHERE id = ?').get(p.defaultModel)) throw new NotFoundError(`model ${p.defaultModel} does not exist`);
          this.db.prepare('UPDATE projects SET default_model = ? WHERE id = ?').run(p.defaultModel, before.id);
        }
        if (p.ciJob !== undefined) this.db.prepare('UPDATE projects SET ci_job = ? WHERE id = ?').run(p.ciJob, before.id);
        if (p.colour !== undefined) this.db.prepare('UPDATE projects SET colour = ? WHERE id = ?').run(p.colour, before.id);
        // Internet (#298 §2.4): read at each command and each proxied request, so it applies from the next one on.
        if (p.network !== undefined) this.db.prepare('UPDATE projects SET network = ? WHERE id = ?').run(p.network, before.id);
        if (p.allowedHosts !== undefined) this.db.prepare('UPDATE projects SET allowed_hosts = ? WHERE id = ?').run(JSON.stringify(p.allowedHosts), before.id);
      })
      .immediate();
    this.resume();
    return this.emit(before.id);
  }

  /**
   * Archive: nothing is deleted. Its workflows are turned off here; the caller stops its runs (every write to its
   * chats is refused).
   */
  archive(id: string): Project {
    const p = this.get(id);
    notFree(p.id);
    if (p.status === 'archived') return p;
    this.db
      .transaction(() => {
        this.db.prepare("UPDATE projects SET status = 'archived', archived_at = ? WHERE id = ?").run(new Date().toISOString(), p.id);
        this.db.prepare('UPDATE workflows SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE project_id = ? AND enabled = 1').run(new Date().toISOString(), p.id);
        // Its running runs stop in the same transaction (#246); the caller aborts the live ones after.
        stopRunRows(this.db, 'c.project_id = ?', [p.id], `project ${p.name} archived`);
        if (!this.db.prepare(`SELECT 1 FROM projects WHERE status = 'active' AND id != '${FREE_PROJECT}'`).get()) throw new ConflictError(`${p.name} is the last active project: create or restore another one first`);
      })
      .immediate();
    return this.emit(p.id);
  }

  /** Back to active; its workflows stay off (turn them on again one by one). */
  restore(id: string): Project {
    const p = this.get(id);
    this.db.prepare("UPDATE projects SET status = 'active', archived_at = NULL WHERE id = ?").run(p.id);
    this.resume();
    return this.emit(p.id);
  }

  /* ── Shared folder (#559) ───────────────────────────────────────────── */

  /** The shared folder of a project without a repo; refused with a repo (each chat gets its own worktree there). */
  sharedDir(id: string): string {
    const p = this.get(id);
    if (!p.filesDir) throw new ConflictError(`${p.name} has a repo: each chat works in its own worktree, there is no shared folder`);
    mkdirSync(p.filesDir, { recursive: true });
    return p.filesDir;
  }

  /** The shared folder's files (dot files and folders skipped), newest first, at most `max`. */
  files(id: string, max = 500): ProjectFile[] {
    const root = this.sharedDir(id);
    const out: ProjectFile[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) {
          const st = statSync(full);
          out.push({ path: relative(root, full).split(sep).join('/'), size: st.size, modifiedAt: st.mtime.toISOString() });
        }
      }
    };
    walk(root);
    return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, max);
  }

  /** Remove one file of the shared folder (Master's own action on the page). */
  removeFile(id: string, path: string): void {
    const root = this.sharedDir(id);
    const full = resolve(root, path);
    if (full === root || !within(full, root)) throw new InvalidError(`${path} is not in the project's folder`);
    if (!existsSync(full) || !statSync(full).isFile()) throw new NotFoundError(`no file ${path}`);
    rmSync(full);
    this.bus.emit({ type: 'project.updated', project: this.get(id) });
  }

  /* ── Workspaces (#214) ───────────────────────────────────────────────── */

  /** The chats' workspace in a project (throws when it is not ready). */
  workspace(agentId: string, projectId: string): string {
    return workspaceOf(this.db, this.o.dataDir, agentId, projectId);
  }

  /** The folder behind `/api/files/<root>/…`. */
  filesDir(root: string): { agentId: string; dir: string } {
    return filesDir(this.db, this.o.dataDir, root);
  }

  /**
   * Start the clones still to do: pending ones, and those a stopped or killed engine left 'cloning' (their partial
   * folder is thrown away and the clone starts again: never half-ready). Archived projects wait for their restore.
   */
  resume(): void {
    // The shared folder of each project without a repo (#559), made at creation and again at start if it went missing.
    for (const r of this.db.prepare(`SELECT id FROM projects WHERE repo IS NULL AND status = 'active' AND id != '${FREE_PROJECT}'`).all() as { id: string }[])
      mkdirSync(projectFilesDir(this.o.dataDir, r.id), { recursive: true });
  }

  /**
   * Delete a workspace kept from a named agent (#562) from disk: Master's explicit action (never automatic). An old
   * agent's own workdir is never deleted from here.
   */
  deleteKept(projectId: string, agentId: string): Project {
    const p = this.get(projectId);
    const k = this.db.prepare('SELECT * FROM kept_workspaces WHERE project_id = ? AND agent_id = ?').get(p.id, agentId) as KeptRow | undefined;
    if (!k) throw new NotFoundError(`no kept workspace of ${agentId} in ${p.name}`);
    if (k.home) throw new ConflictError(`${k.path} was ${agentId}'s own workspace: Atlas never deletes it`);
    if (k.path !== cloneDir(this.o.dataDir, agentId, p.id)) throw new ConflictError(`${k.path} is not a workspace Atlas cloned: delete it yourself`);
    rmSync(k.path, { recursive: true, force: true });
    this.db.prepare('DELETE FROM kept_workspaces WHERE project_id = ? AND agent_id = ?').run(p.id, agentId);
    return this.emit(p.id);
  }

  /** Stop the clones in progress (engine stop): they stay 'cloning' and start again at the next start. */
  async stop(): Promise<void> {
    for (const c of this.chatAborts) c.abort(new Error('engine stopping'));
    await Promise.all([...this.chatClones.values()].map((d) => d.catch(() => undefined)));
  }

  /**
   * The checkout the chats of a repo project make their worktrees from (#560): one clone per
   * project in data/projects/<project>/chat, made on the first chat's need (a partial clone is thrown away and made
   * again). Resolves to its folder; rejects with a message for Master.
   */
  chatCheckout(projectId: string): Promise<string> {
    const p = projectRow(this.db, projectId);
    if (!p.repo) throw new ConflictError(`${p.name} has no repo: its chats use its shared folder`);
    const dir = cloneDir(this.o.dataDir, CHAT_AGENT, p.id);
    if (existsSync(join(dir, '.git'))) return Promise.resolve(dir);
    const key = `${p.id}/${CHAT_AGENT}`;
    const going = this.chatClones.get(key);
    if (going) return going;
    const repo = p.repo;
    const partial = `${dir}.cloning`;
    const ctrl = new AbortController();
    this.chatAborts.add(ctrl);
    const done = (async () => {
      rmSync(partial, { recursive: true, force: true });
      if (nonEmpty(dir)) throw new Error(`the folder ${dir} exists already and is not a git checkout: move it away, then try again`);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dirname(dir), { recursive: true });
      try {
        await this.o.clone(repo, partial, { env: await this.o.env(), signal: ctrl.signal, onProgress: () => {} });
      } catch (e) {
        rmSync(partial, { recursive: true, force: true });
        throw new Error(cloneMessage(repo, e));
      }
      renameSync(partial, dir);
      return dir;
    })().finally(() => {
      this.chatClones.delete(key);
      this.chatAborts.delete(ctrl);
    });
    this.chatClones.set(key, done);
    return done;
  }

  /** The New project form's check: does Master's gh login see the repo, its default branch, its instructions. */
  async checkRepo(repo: string): Promise<RepoCheck> {
    const name = RepoNameOrThrow(repo);
    let info: { private?: boolean; default_branch?: string };
    try {
      info = JSON.parse(await this.gh(['api', `repos/${name}`])) as typeof info;
    } catch (e) {
      return { repo: name, found: false, private: null, defaultBranch: null, instructions: [], error: e instanceof Error ? e.message : String(e) };
    }
    const branch = info.default_branch ?? null;
    let instructions: string[] = [];
    try {
      const root = JSON.parse(await this.gh(['api', `repos/${name}/contents/${branch ? `?ref=${encodeURIComponent(branch)}` : ''}`])) as { name: string; type: string }[];
      instructions = root.filter((f) => f.type === 'file' && (f.name === 'CLAUDE.md' || f.name === 'AGENTS.md')).map((f) => f.name);
    } catch (e) {
      // An empty repo has no contents (404): no instructions to show. Anything else is an error.
      if (!/404|empty/i.test(e instanceof Error ? e.message : String(e))) throw e;
    }
    return { repo: name, found: true, private: info.private ?? null, defaultBranch: branch, instructions, error: null };
  }

  private toProject(r: ProjectRow, def: string | null): Project {
    const kept = (this.db.prepare('SELECT * FROM kept_workspaces WHERE project_id = ? ORDER BY kept_at').all(r.id) as KeptRow[]).map(
      (k): KeptWorkspace => ({ agentId: k.agent_id, path: k.path, home: k.home === 1, keptAt: k.kept_at }),
    );
    return { id: r.id, name: r.name, repo: r.repo, ciJob: r.ci_job, network: r.network, allowedHosts: JSON.parse(r.allowed_hosts) as string[], colour: r.colour, status: r.status, createdAt: r.created_at, archivedAt: r.archived_at, kept, isDefault: r.id === def,
      instructions: r.instructions, defaultModel: r.default_model, filesDir: r.repo ? null : projectFilesDir(this.o.dataDir, r.id),
      secrets: (this.db.prepare('SELECT secret FROM secret_projects WHERE project_id = ? ORDER BY secret').all(r.id) as { secret: string }[]).map((x) => x.secret) };
  }

  private emit(id: string): Project {
    const project = this.get(id);
    this.bus.emit({ type: 'project.updated', project });
    return project;
  }
}

/** The branch checked out in a folder, read from .git/HEAD: no git process. null when no clone, detached or a worktree. */
export function branchOf(dir: string | null): string | null {
  if (!dir) return null;
  const head = join(dir, '.git', 'HEAD');
  if (!existsSync(head)) return null;
  const m = /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(head, 'utf8'));
  return m ? m[1]!.trim() : null;
}

function RepoNameOrThrow(repo: string): string {
  const r = repo.trim();
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(r)) throw new InvalidError('a GitHub repo is owner/name');
  return r;
}
