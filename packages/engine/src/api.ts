import express, { type ErrorRequestHandler, type Request } from 'express';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import { WebSocketServer } from 'ws';
import type { ChatReads } from './chatReads.ts';
import { z, ZodError } from 'zod';
import { AddCardImages, CreateCard, SaveWsFile, CreateModel, CreateSecret, SaveCardSecret, SecretsPassword, UnlockSecrets, UpdateSecret, fileInfo, fileLine, isTimeZone, opensInTab, parseFileLine, PostMessage, RewindRequest, SlashCommand, TriggerPreview, UpdateModel, UpdateVoice } from '@atlas/shared';
import type { Agents } from './agents.ts';
import type { Models } from './models.ts';
import type { Runner } from './runner.ts';
import type { Rewinds } from './rewind.ts';
import type { Slash } from './slash.ts';
import type { Dispatcher } from './dispatcher.ts';
import type { Settings } from './settings.ts';
import { parseMemoryRef, type Memories } from './memory.ts';
import type { MemoryCleanup } from './cleanup.ts';
import { localTimeZone, upcoming, type Workflows } from './workflows.ts';
import { readHookBody } from './webhooks.ts';
import type { Secrets } from './secrets.ts';
import { SecretsPasswordError } from './secretFile.ts';
import type { Documents } from './documents.ts';
import type { WorkspaceFiles } from './workspaceFiles.ts';
import type { Children } from './children.ts';
import type { Projects } from './projects.ts';
import type { ReviewFlow } from './reviewFlow.ts';
import type { Prs } from './prs.ts';
import type { TriageFlow } from './triageFlow.ts';
import { ClientEvent, NewChat, PaneSees, servedFile, textPage, withPaneHelper } from '@atlas/shared';
import type { NotifierStatus, SandboxStatus } from '@atlas/shared';
import { PanePresence, paneNote } from './pane.ts';
import { commentBlocks, type PageShot } from './comments.ts';
import { byNumber, commentGroups, quoteBlocks } from './quotes.ts';
import { inside } from './tools.ts';
import { realpathSync, statSync } from 'node:fs';
import { ConflictError, InvalidError, NotFoundError, type Kanban } from './kanban.ts';
import type { Bus } from './events.ts';
import type { Local } from './local.ts';
import type { Accounts } from './accounts.ts';
import type { ChatGpt } from './chatgpt.ts';
import type { ClaudePlan } from './claude-plan.ts';
import type { PlanAccounts } from './plan-accounts.ts';
import type { Notifications } from './notifications.ts';
import type { Usage } from './usage.ts';
import type { Voice } from './voice.ts';
import type { Updater } from './updater.ts';
import type { ShellEnv } from './shellEnv.ts';
import type { Sandbox } from './sandbox.ts';
import type { Network } from './network.ts';
import { FaviconRefused, type Favicons } from './favicons.ts';
import type { Browser } from './browser.ts';
import { BrowserInspect, BrowserNav, BrowserFlash, BrowserOpen, BrowserPill, BrowserView } from '@atlas/shared';
import { DEFAULT_CONTEXT_WINDOW, MEMORY_BUDGET, MEMORY_BUDGET_GLOBAL, type About, type MemoryBudget, type Timeline } from '@atlas/shared';

/** Who the UI acts as. One user (design §1). */
const USER = 'user';
/** Served files up to this size are checked for secret values (#226); bigger ones are sent as they are. */
/** A path under `root` as the agent writes it (forward slashes on every OS). */
const posixRel = (root: string, p: string) => relative(root, p).split(sep).join('/');
export const MAX_SERVED_REDACT = 10 * 1024 * 1024;
/** A file the pane shows as text (#368): text/* but html, and the usual text formats served as application/*. */
export const isTextType = (type: string) => (/^text\//.test(type) && !type.startsWith('text/html')) || /^application\/(json|javascript|xml|x-sh|toml|yaml|x-yaml)\b/.test(type);

import { Auth, SESSION_COOKIE } from './auth.ts';
import { Uploads } from './uploads.ts';
import { TaskImages } from './taskImages.ts';

/** The desktop app's system notifications (#350): how they are shown and the last failure (Settings → Notifications). */
export interface NotifierHost {
  status(): NotifierStatus;
}

export function createApi(deps: {
  kanban: Kanban;
  agents: Agents;
  models: Models;
  runner: Runner;
  rewinds: Rewinds;
  slash: Slash;
  dispatcher: Dispatcher;
  settings: Settings;
  documents: Documents;
  files: WorkspaceFiles;
  memories: Memories;
  cleanup: MemoryCleanup;
  workflows: Workflows;
  local: Local;
  accounts: Accounts;
  chatgpt: ChatGpt;
  claude: ClaudePlan;
  plans: PlanAccounts;
  notifications: Notifications;
  /** Unread replies in chats (#338). */
  reads: ChatReads;
  usage: Usage;
  /** Desktop only; null elsewhere (the /api/voice routes answer 404). */
  voice: Voice | null;
  updater: Updater;
  /** Agent shells' PATH (#136), shown in Settings → About; omitted = not reported. */
  shellEnv?: ShellEnv;
  /** The agent command sandbox (#298): GET /api/sandbox. */
  sandbox?: Sandbox;
  /** Internet levels and refusals (#298 S3). */
  network: Network;
  /** Site icons of web results (#361). */
  favicons: Favicons;
  /** The shared browser (#298 §3, S6): tabs per chat, the pane's view, Master's Stop. */
  browser: Browser;
  bus: Bus;
  dataDir: string;
  version: string;
  uiDir?: string;
  secrets: Secrets;
  env: NodeJS.ProcessEnv;
  /** Login and cross-site checks (auth.ts). */
  auth: Auth;
  projects: Projects;
  /** The chat tree (#542). */
  children: Children;
  /** Linked PRs (#189); Accept on a sub-agent chat's result card merges through it (#544). */
  prs: Prs;
  /** The default Review workflow of each project (#263). */
  reviewFlow: ReviewFlow;
  triageFlow: TriageFlow;
  /** Pictures of commented page areas (#304); null: none. */
  pageShot?: PageShot | null;
  /** The desktop app's notifier (#350); absent: the page shows notifications. */
  notifier?: NotifierHost;
}): Server {
  const { kanban, agents, models, runner, rewinds, slash, dispatcher, settings, documents, memories, cleanup, workflows, local, accounts, chatgpt, claude, plans, notifications, reads, usage, bus, auth, projects, reviewFlow, triageFlow } = deps;
  const app = express();
  const uploads = new Uploads(deps.dataDir);
  const taskImages = new TaskImages(deps.dataDir, uploads);
  const panes = new PanePresence();
  try {
    uploads.prune();
  } catch (e) {
    console.error('pruning staged uploads failed', e);
  }
  try {
    taskImages.sweep(kanban.list({ includeArchived: true }).flatMap((c) => [...c.images, ...c.files].map((im) => im.path)));
  } catch (e) {
    console.error('sweeping task images failed', e);
  }
  // Behind Caddy on the same machine: trust its X-Forwarded-Proto so session cookies get the Secure flag over HTTPS.
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  // Refuse cross-site browser requests before anything else (auth.ts: localhost is reachable from any web page).
  app.use((req, res, next) => {
    const why = auth.crossSite(req);
    if (why) return void res.status(403).json({ error: why });
    next();
  });
  // ── Webhook calls (#260): public, the secret token in the path is the credential ──────────────────────────────
  // Before the JSON parser: the body is read here (JSON only, WEBHOOK_MAX_BYTES at most), and only once the token is
  // known: a wrong one gets 404 with the body unread, and nothing is kept or logged. Only POST /hook/<token> is
  // reachable this way; every other route keeps the login (server mode) and the localhost rule (desktop).
  app.all('/hook/:token', (req, res, next) => {
    const id = req.method === 'POST' ? workflows.hookWorkflow(req.params.token) : null;
    if (!id) {
      req.resume();
      return void res.status(404).json({ error: 'not found' });
    }
    readHookBody(req)
      .then((read) => {
        const r = workflows.hookCall(id, read);
        res.status(r.status).json(r.body);
      })
      .catch((e: unknown) => next(e));
  });

  app.use(express.json({ limit: '2mb' }));

  // ── Health is always public ──────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // ── Login (public) ───────────────────────────────────────────────────
  app.post('/api/auth/check', (req, res) => {
    res.json({ authenticated: auth.authenticated(req), enabled: auth.enabled });
  });
  app.post('/api/auth/login', (req, res) => {
    const r = auth.login((req.body as { password?: unknown } | undefined)?.password, req.ip ?? 'unknown');
    if (!r.ok) return void res.status(r.status).json({ error: r.error });
    const { token, maxAgeMs } = auth.issue();
    res.cookie(SESSION_COOKIE, token, auth.cookieOptions(req, maxAgeMs));
    res.json({ ok: true });
  });
  app.post('/api/auth/logout', (req, res) => {
    res.clearCookie(SESSION_COOKIE, { ...auth.cookieOptions(req, 0), maxAge: undefined });
    res.json({ ok: true });
  });

  // Everything else under /api needs a session in server mode. The built UI itself is public (it shows the login).
  app.use('/api', (req, res, next) => {
    if (!auth.authenticated(req)) return void res.status(401).json({ error: 'log in first' });
    next();
  });

  // ── Protected API routes ────────────────────────────────────────────

  // ── About (Settings → About & data) ──────────────────────────────────
  app.get('/api/about', (_req, res) => {
    const about: About = { version: deps.version, dataDir: deps.dataDir, server: auth.enabled, voice: !!deps.voice, shellPath: deps.shellEnv?.status() ?? null, notifier: deps.notifier?.status() ?? { by: 'page', error: null } };
    res.json(about);
  });

  // ── Agent command sandbox (#298 §1.6): kind, on, probe verdict ──
  app.get('/api/sandbox', (_req, res) => {
    const off: SandboxStatus = { enabled: false, kind: null, ok: false, reason: 'off' };
    res.json(deps.sandbox?.status() ?? off);
  });

  // ── The shared browser (#298 §3, S6): one tab per chat or task ('master': Master's own pane) ──
  app.get('/api/browser', (_req, res) => {
    res.json(deps.browser.status());
  });
  app.get('/api/browser/tabs', (_req, res) => {
    res.json(deps.browser.list());
  });
  app.get('/api/browser/tabs/:chatId', (req, res) => {
    res.json(deps.browser.get(req.params.chatId));
  });
  /** A link Master clicked (or an address typed in the pane): Master gets the input. */
  app.post('/api/browser/tabs/:chatId/open', (req, res) => {
    const b = BrowserOpen.parse(req.body);
    res.json(deps.browser.open(req.params.chatId, b.url, 'master', b.via));
  });
  // The pane's « + › Open a page » (#306): the tab with an empty address bar; an existing one is shown.
  app.post('/api/browser/tabs/:chatId/create', (req, res) => {
    res.json(deps.browser.create(req.params.chatId));
  });
  app.post('/api/browser/tabs/:chatId/focus', (req, res) => {
    deps.browser.focus(req.params.chatId);
    res.json(deps.browser.get(req.params.chatId));
  });
  // Comment mode on the page (#306): a picture of it as shown, and what is at a point or in an area.
  app.get('/api/browser/tabs/:chatId/shot', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await deps.browser.shot(req.params.chatId));
  });
  app.post('/api/browser/tabs/:chatId/inspect', async (req, res) => {
    res.json(await deps.browser.inspect(req.params.chatId, BrowserInspect.parse(req.body)));
  });
  app.post('/api/browser/tabs/:chatId/nav', (req, res) => {
    res.json(deps.browser.nav(req.params.chatId, BrowserNav.parse(req.body).action));
  });
  /** Master's Stop (#525): the agent's browser call is cancelled and the browser is off for the rest of its run. */
  app.post('/api/browser/tabs/:chatId/stop', (req, res) => {
    res.json(deps.browser.stop(req.params.chatId));
  });
  app.delete('/api/browser/tabs/:chatId', (req, res) => {
    deps.browser.close(req.params.chatId);
    res.status(204).end();
  });
  /** The quote pill over the page (#368): where, in the app's colours, or hidden (null). */
  app.put('/api/browser/tabs/:chatId/pill', (req, res) => {
    deps.browser.pill(req.params.chatId, BrowserPill.parse(req.body?.pill ?? null));
    res.status(204).end();
  });
  /** A quote's jump back (#368): light the passage on the page; { found } says whether it is still there. */
  app.post('/api/browser/tabs/:chatId/flash', async (req, res) => {
    const b = BrowserFlash.parse(req.body);
    res.json({ found: await deps.browser.flash(req.params.chatId, b.passage, b.selector) });
  });
  /** The tab on screen and where its view goes (the pane's page area), or none. */
  app.put('/api/browser/view', (req, res) => {
    const v = BrowserView.parse(req.body);
    deps.browser.show(v.chatId, v.bounds);
    res.status(204).end();
  });

  // ── App updates (#123): status, « Check now », Update (Master's click) ──
  app.get('/api/update', (_req, res) => {
    res.json(deps.updater.status());
  });
  app.post('/api/update/check', async (_req, res) => {
    res.json(await deps.updater.check());
  });
  app.post('/api/update/install', async (_req, res) => {
    res.json(await deps.updater.install());
  });


  /**
   * Lists take `?project=<id or name>` (#213): that project only. Without it, every active project; `?archived=1`
   * shows archived projects' too.
   */
  const projectQuery = (req: Request): { project?: string; archived: boolean } => {
    const q = req.query as Record<string, unknown>;
    return { project: typeof q.project === 'string' && q.project ? projects.get(q.project).id : undefined, archived: q.archived === '1' || q.archived === 'true' };
  };
  app.get('/api/cards', (req, res) => {
    const { project, archived } = projectQuery(req);
    res.json(kanban.list({ project, archivedProjects: archived }));
  });
  // `uploads`: staged files (POST /api/uploads) attached to the new task, placed and listed in its row (#119, #348).
  app.post('/api/cards', async (req, res) => {
    refuseRunning(req.body);
    const input = CreateCard.parse(req.body);
    res.status(201).json(await taskImages.attach(input.uploads, ({ images, files }) => kanban.create(input, USER, null, images, files)));
  });
  /** Add staged files to a task (#119, #348): ATTACH_MAX in all, IMAGE_MAX_PER_TASK pictures (checked by attach). */
  app.post('/api/cards/:id/images', async (req, res) => {
    const { uploads: ids } = AddCardImages.parse(req.body);
    const card = kanban.get(req.params.id);
    if (card.board === 'direct') throw new InvalidError('a direct chat has no description: send the file as a message');
    // Read the lists again inside the write: another add may have landed while the files were copied (setImages checks).
    res.status(201).json(
      await taskImages.attach(
        ids,
        ({ images, files }) => {
          const now = kanban.get(card.id);
          return kanban.setImages(card.id, [...now.images, ...images], USER, [...now.files, ...files]);
        },
        { images: card.images.length, all: card.images.length + card.files.length },
      ),
    );
  });
  /** Remove one of a task's pictures or files (?path=): the row first, then its file. */
  app.delete('/api/cards/:id/images', (req, res) => {
    const path = String(req.query.path ?? '');
    const card = kanban.get(req.params.id);
    const gone = [...card.images.filter((im) => im.path === path), ...card.files.filter((f) => f.path === path)];
    if (!gone.length) throw new NotFoundError(`no file ${path} on this task`);
    const updated = kanban.setImages(card.id, card.images.filter((im) => im.path !== path), USER, card.files.filter((f) => f.path !== path));
    taskImages.drop(gone);
    res.json(updated);
  });
  app.get('/api/cards/:id', (req, res) => {
    res.json(kanban.get(req.params.id));
  });
  app.patch('/api/cards/:id', (req, res) => {
    refuseRunning(req.body);
    res.json(kanban.update(req.params.id, req.body, USER)); // the dispatcher reacts to the change
  });
  app.delete('/api/cards/:id', (req, res) => {
    const { images, files } = kanban.get(req.params.id);
    kanban.remove(req.params.id);
    taskImages.drop([...images, ...files]);
    res.status(204).end();
  });
  app.get('/api/cards/:id/messages', (req, res) => {
    res.json(kanban.messages(req.params.id));
  });
  app.post('/api/cards/:id/messages', async (req, res) => {
    const { text, uploads: ids, comments, quotes, pane: sent } = PostMessage.parse(req.body);
    const card = kanban.get(req.params.id);
    projects.assertActive(card.projectId, 'its tasks and chats'); // archived (#213): read-only
    if (ids.length && !card.assignee) throw new InvalidError('assign an agent before sending files: they go into its workspace');
    if (comments.length && !card.assignee) throw new InvalidError('assign an agent before sending comments: their pictures go into its workspace');
    // The agent's workspace in the chat's project (#214): pasted images and comment pictures go there.
    // A chat without a named agent (#560): its own folder, once made (files wait for it; a plain message doesn't).
    const own = deps.children.space(card.id);
    if (own && own.state !== 'ready' && (ids.length || comments.length)) throw new ConflictError("this chat's workspace is not made yet: send files once it is");
    const workdir = own ? (own.workspace ?? '') : card.assignee ? projects.workspace(card.assignee, card.projectId) : '';
    // Comments on the pane's open tab (#304): one text block each (kind, path, version, anchor, quote) + a picture of an area.
    const commented = comments.length
      ? await commentBlocks(comments, {
          workdir,
          shoot: deps.pageShot ?? null,
          browserPage: deps.browser.status().available ? (url) => deps.browser.pageFor(card.id, url) : null,
          redact: (t) => deps.secrets.redact(t).text,
          filesDir: (root) => projects.filesDir(root).dir,
          doc: (docId, version) => {
            const latest = documents.get(docId).version;
            // The version the user was looking at, or the latest if it is no longer kept.
            const kept = documents.versions(docId).some((v) => v.version === version);
            const c = documents.content(docId, kept ? version : undefined);
            return { doc: c.doc, version: c.version, content: c.content, latest: Math.max(latest, c.doc.version) };
          },
        })
      : [];
    // Quotes of this chat's messages (#367): one text block each. Quotes and comments go before the text, in their
    // shared numbering.
    const quoted = quotes.length
      ? quoteBlocks(quotes, { messages: kanban.messages(card.id), userName: settings.user().name, card, redact: (t) => deps.secrets.redact(t).text })
      : [];
    const notes = byNumber([...commentGroups(commented), ...quoted.map((b, i) => ({ n: quotes[i]!.n, blocks: [b] }))]);
    // The card's state before this message: « Rewind to here » goes back to it (rewind.ts).
    const snapshot = rewinds.beforeUserMessage(req.params.id);
    // « What the agent sees » (#305): the open pane tab, one line, said when it changed. A voice message sends none:
    // the chat's pane as its UI last reported it.
    const pane = sent === undefined ? panes.get(card.id) : sent;
    const seen = paneNote(kanban.messages(card.id), pane, runner.summaryOf(card.id)?.uptoSeq ?? null);
    // Pasted/dropped files: copied into the agent's workspace, then the message row written with their blocks (uploads.ts).
    // A picture goes to the model; any other file is one line, its path, size and kind (#348).
    const message = await uploads.send(ids, workdir, ({ images, files }) =>
      kanban.appendMessage(req.params.id, 'user', USER, [
        ...notes,
        ...(text ? [{ type: 'text' as const, text }] : []),
        ...images.flatMap((im) => [im, { type: 'text' as const, text: `[attached: ${relative(workdir, im.path)}]` }]),
        ...files.map((f) => ({ type: 'text' as const, text: fileLine(posixRel(workdir, f.path), f.bytes) })),
        ...(seen ? [{ type: 'text' as const, text: seen }] : []),
      ], null, pane),
    );
    rewinds.record(req.params.id, message.seq, snapshot);
    dispatcher.onUserMessage(req.params.id); // unblocks, resumes review, or gets a chat reply
    runner.nameChat(req.params.id); // direct chats: the user's 3rd message has the model title the chat
    res.status(201).json(message);
  });
  /** What the chat's pane shows now (#305), reported by its UI: a voice message (no composer) sends that. */
  app.put('/api/cards/:id/pane', (req, res) => {
    kanban.get(req.params.id);
    panes.set(req.params.id, PaneSees.nullable().parse(req.body?.pane ?? null));
    res.status(204).end();
  });
  /**
   * Stage a pasted/dropped/picked file (raw body, streamed to disk, the file name in ?name=): checked now, sent with the
   * next message. Over FILE_MAX_BYTES: refused, by its Content-Length before any byte is read.
   */
  const stage = async (req: express.Request, res: express.Response) => {
    const name = String(req.query.name ?? 'file');
    const length = Number(req.headers['content-length']);
    res.status(201).json(await uploads.stage(name, req, Number.isFinite(length) ? length : undefined));
  };
  app.post('/api/cards/:id/uploads', async (req, res) => {
    kanban.get(req.params.id);
    await stage(req, res);
  });
  // No task yet (the New task dialog, #119): staged the same way, attached by POST /api/cards with `uploads`.
  app.post('/api/uploads', stage);
  /**
   * A file of this conversation that isn't a picture (#348), for a click on its chip in a task: one of the task's files
   * (absolute path) or a file a message names (its `[file attached: …]` line, a path in the assignee's workspace).
   * ?download=1, or a file a browser can't show: downloaded.
   */
  app.get('/api/cards/:id/file', (req, res, next) => {
    const path = String(req.query.path ?? '');
    const card = kanban.get(req.params.id);
    let abs: string | null = card.files.some((f) => f.path === path) ? path : null;
    if (!abs && card.assignee && !isAbsolute(path)) {
      const named = kanban.messages(card.id).some((m) => m.author === USER && m.content.some((b) => b.type === 'text' && parseFileLine(b.text)?.path === path));
      const root = projects.workspace(card.assignee, card.projectId);
      if (named) abs = inside(root, path);
    }
    if (!abs) throw new NotFoundError(`no file ${path} in this conversation`);
    sendAttachment(res, next, abs, req.query.download === '1');
  });
  /** A file of the chat's workspace in a browser tab or downloaded (#348): Files' « can't be shown » card. */
  app.get('/api/chats/:id/files/raw', (req, res, next) => {
    const { root } = deps.files.where(req.params.id);
    const { abs } = deps.files.resolve(root, String(req.query.path ?? ''));
    sendAttachment(res, next, abs, req.query.download === '1');
  });
  /**
   * Send a user's file: in the tab when a browser shows it (pdf, audio, video, pictures, plain text, never as a page),
   * else as a download. Text has its secret values hidden, as every served file (#226).
   */
  const sendAttachment = (res: express.Response, next: express.NextFunction, abs: string, download: boolean) => {
    const name = basename(abs);
    let size: number;
    try {
      size = statSync(abs).size;
    } catch {
      return void res.status(404).json({ error: `the file ${name} no longer exists` });
    }
    const { mediaType } = fileInfo(name);
    const inline = !download && opensInTab(name);
    const media = /^(image|audio|video)\//.test(mediaType) && mediaType !== 'image/svg+xml';
    const pdf = mediaType === 'application/pdf';
    // A browser's own PDF and media viewers don't run inside a sandboxed document; everything else is sandboxed.
    if (!media && !pdf) res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.type(inline && /^text\/|json$/.test(mediaType) ? 'text/plain; charset=utf-8' : media || pdf ? mediaType : 'application/octet-stream');
    if (!media && !pdf && size <= MAX_SERVED_REDACT) {
      const red = deps.secrets.redactBytes(readFileSync(abs));
      if (red.hidden) return void res.send(red.buf);
    }
    res.sendFile(abs, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) next(err);
    });
  };
  /** A staged file removed before it was sent (×, or the dialog cancelled): its file is deleted now. */
  app.delete('/api/uploads/:id', (req, res) => {
    uploads.discard(req.params.id);
    res.status(204).end();
  });
  /** A picture of this conversation (a thumbnail in the chat): only a path one of its messages references. */
  app.get('/api/cards/:id/image', (req, res, next) => {
    const path = String(req.query.path ?? '');
    const known =
      kanban.get(req.params.id).images.some((im) => im.path === path) ||
      kanban
      .messages(req.params.id)
      .some((m) => m.content.some((b) => (b.type === 'image' && b.path === path) || (b.type === 'tool_result' && b.images?.some((i) => i.path === path))));
    if (!known) throw new NotFoundError(`no image ${path} in this conversation`);
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(path, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: `the file ${path} no longer exists` });
      else if (err) next(err);
    });
  });
  /** The workflows acting on a task now, with their current step (#258). */
  app.get('/api/cards/:id/workflows', (req, res) => {
    res.json(workflows.onTask(kanban.resolve(req.params.id)));
  });
  app.get('/api/cards/:id/runs', (req, res) => {
    kanban.get(req.params.id);
    res.json(runner.runs(req.params.id));
  });
  app.get('/api/cards/:id/tool-calls', (req, res) => {
    kanban.get(req.params.id);
    res.json(runner.toolCalls(req.params.id));
  });
  /** What the chat shows between messages (#66): unfinished runs, rewinds in effect, where the context summary ends. */
  app.get('/api/cards/:id/timeline', (req, res) => {
    const id = req.params.id;
    const timeline: Timeline = { runs: runner.endedRuns(id), rewinds: rewinds.events(id), summary: runner.summaryOf(id), clears: slash.events(id), exchanges: kanban.exchanges(id) };
    res.json(timeline);
  });
  /**
   * « Validate by hand » (#263): Master validates and merges the task's PR at the head shown (`sha`), with the gate of
   * `scripts/pr/validate.mjs --as master --merge`. Only Master: no agent tool calls this route (pinned by a test).
   */
  app.post('/api/cards/:id/validate', async (req, res) => {
    const sha = typeof req.body?.sha === 'string' ? req.body.sha : '';
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new InvalidError('sha: the head commit of the PR you checked');
    const id = kanban.resolve(req.params.id);
    projects.assertActive(kanban.get(id).projectId, 'its tasks');
    res.json({ result: await reviewFlow.validateByHand(id, sha), card: kanban.get(id) });
  });
  /**
   * Accept on a sub-agent chat's result card (#544, Master only: no agent tool reaches it): merge its PR `number` at
   * `sha`, the head Master saw, only once CI is green and qa/validated passed on it (Prs.accept).
   */
  app.post('/api/cards/:id/accept', async (req, res) => {
    const sha = typeof req.body?.sha === 'string' ? req.body.sha : '';
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new InvalidError('sha: the head commit of the PR you looked at');
    const number = req.body?.number;
    if (!Number.isInteger(number) || number < 1) throw new InvalidError('number: the pull request to merge');
    const id = kanban.resolve(req.params.id);
    projects.assertActive(kanban.get(id).projectId, 'its chats');
    res.json(await deps.prs.accept(id, number as number, sha));
  });
  /**
   * « Send back… » on a PR waiting for Master's Accept (#549, Master only: no agent tool reaches it): its merge step ends
   * « refused » with `text`, which the workflow's « Back to the builder » sends to the task or the chat.
   */
  app.post('/api/cards/:id/send-back', (req, res) => {
    const number = req.body?.number;
    if (!Number.isInteger(number) || number < 1) throw new InvalidError('number: the pull request to send back');
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const id = kanban.resolve(req.params.id);
    projects.assertActive(kanban.get(id).projectId, 'its tasks');
    deps.workflows.sendBack(id, number as number, text);
    res.json(kanban.get(id));
  });
  app.post('/api/cards/:id/retry', async (req, res) => {
    projects.assertActive(kanban.get(req.params.id).projectId, 'its tasks');
    await dispatcher.retry(req.params.id);
    res.json(kanban.get(req.params.id));
  });
  /** Stop (and Esc during a run, #374): the run ends, what it wrote stays, files stay as they are; a running command is killed. */
  app.get('/api/cards/:id/children', (req, res) => {
    res.json(deps.children.list(req.params.id));
  });
  app.post('/api/cards/:id/stop', (req, res) => {
    // A chat's stop stops its whole tree (#542): its descendants' runs end in one transaction.
    const below = deps.children.descendants(req.params.id).length ? deps.children.stopTree(req.params.id, { self: 'stopped by you' }) : [];
    res.json({ stopped: runner.stop(req.params.id) || below.length > 0 });
  });
  /** Rewind (rewind.ts): « Rewind to here » on the user message `seq`, the only way to rewind. */
  app.get('/api/cards/:id/rewind', async (req, res) => {
    const seq = Number(req.query.seq);
    if (!Number.isInteger(seq) || seq < 1) throw new InvalidError('seq: the number of a message');
    res.json(await rewinds.preview(req.params.id, seq));
  });
  app.post('/api/cards/:id/rewind', async (req, res) => {
    const { seq } = RewindRequest.parse(req.body ?? {});
    res.json(await rewinds.rewind(req.params.id, seq));
  });
  /** Composer slash commands (#99, slash.ts): /clear and /compact [focus]; a running agent is stopped first. */
  app.post('/api/cards/:id/command', async (req, res) => {
    res.json(await slash.run(req.params.id, SlashCommand.parse(req.body ?? {})));
  });
  app.post('/api/clears/:id/undo', (req, res) => {
    res.json(slash.undo(req.params.id));
  });
  app.post('/api/rewinds/:id/undo', async (req, res) => {
    const r = await rewinds.undo(req.params.id);
    // The undone rewind (made during a run) had cut the agent off mid-turn: it picks up where it stopped, as if the user had written.
    if (r.resume) dispatcher.onUserMessage(r.cardId);
    res.json(r);
  });

  /** Direct chats (Kanban.newChat), latest first; the card id is used with the card message/stop/retry/delete routes. */
  app.get('/api/chats', (req, res) => {
    const { project, archived } = projectQuery(req);
    res.json(kanban.directs({ project, archivedProjects: archived }));
  });
  /**
   * « New chat » (#560, Atlas v2): a chat without a named agent, in a project or free (project null). Its first message is
   * its instruction; its folder is made in the background before its first run.
   */
  app.post('/api/chats', (req, res) => {
    const body = NewChat.parse(req.body ?? {});
    res.status(201).json(kanban.newAgentlessChat(body.project));
  });
  /** « Mark as read » (#338): read up to the chat's last message, in every window. */
  app.post('/api/chats/:id/read', (req, res) => {
    reads.read(req.params.id);
    res.json({ ok: true });
  });
  /** « Mark all as read » (#338). */
  app.post('/api/chats/read', (_req, res) => {
    reads.readAll();
    res.json({ ok: true });
  });
  app.post('/api/agents/:id/chats', (req, res) => {
    if (!agents.list().some((a) => a.id === req.params.id)) throw new NotFoundError(`agent ${req.params.id} not found`);
    res.status(201).json(kanban.newChat(req.params.id));
  });
  /** The agent's main chat (v3) in a project (`?project=`, #214; default project without), created on first use. */
  app.post('/api/agents/:id/main-chat', (req, res) => {
    res.json(kanban.mainChat(req.params.id, typeof req.query.project === 'string' ? req.query.project : undefined));
  });
  /** A fresh main chat; the previous one stays in History (the composer's /clear clears the context instead, #99). */
  app.post('/api/agents/:id/main-chat/new', (req, res) => {
    res.status(201).json(kanban.newMainChat(req.params.id, typeof req.query.project === 'string' ? req.query.project : undefined));
  });
  app.get('/api/agents', (_req, res) => {
    res.json(agents.list());
  });
  app.post('/api/agents', (req, res) => {
    res.status(201).json(agents.create(req.body));
  });
  app.patch('/api/agents/:id', (req, res) => {
    res.json(agents.update(req.params.id, req.body));
    dispatcher.tick(); // a new model or slot count may unblock cards
  });
  app.delete('/api/agents/:id', (req, res) => {
    agents.remove(req.params.id);
    res.status(204).end();
  });
  // ── Memory v2 (design §8): Settings → Memory, the daily digest ────────
  app.get('/api/memories', (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    res.json(memories.list({ scope: q.scope, project: q.project || undefined, kind: q.kind as never, status: q.status as never, q: q.q || undefined }));
  });
  app.post('/api/memories', (req, res) => {
    res.status(201).json(memories.add(req.body, USER));
  });
  /** Changes since `since` (ISO time; default the last 24 h), newest first. */
  app.get('/api/memories/changes', (req, res) => {
    const since = typeof req.query.since === 'string' ? req.query.since : new Date(Date.now() - 24 * 3600_000).toISOString();
    if (Number.isNaN(Date.parse(since))) throw new InvalidError('since: an ISO time');
    res.json(memories.changes(new Date(since).toISOString()));
  });
  app.post('/api/memories/changes/:id/undo', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new InvalidError('change id: a number');
    res.json(memories.undo(id, USER));
  });
  app.get('/api/memories/:id', (req, res) => {
    res.json(memories.get(parseMemoryRef(req.params.id)));
  });
  /**
   * Edit, pin, archive ({status: 'archived'}), restore ({status: 'active'}) or move (#215): {scope: 'global'} makes it
   * one of the user's own (every project), {scope: 'shared' | 'agent:<id>', projectId} puts it in a project.
   */
  app.patch('/api/memories/:id', (req, res) => {
    res.json(memories.update(parseMemoryRef(req.params.id), req.body, USER));
  });
  // ── Weekly memory cleanup (#83): its proposals, approved or rejected one by one ────────
  app.get('/api/memory-proposals', (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    if (q.status && !['pending', 'approved', 'rejected'].includes(q.status)) throw new InvalidError('status: pending, approved or rejected');
    res.json(cleanup.list({ cardId: q.cardId || undefined, status: (q.status || undefined) as never }));
  });
  const proposalId = (raw: string) => {
    const id = Number(/^p?(\d+)$/i.exec(raw)?.[1] ?? NaN);
    if (!Number.isInteger(id)) throw new InvalidError('proposal id: a number');
    return id;
  };
  app.post('/api/memory-proposals/:id/approve', (req, res) => {
    res.json(cleanup.approve(proposalId(req.params.id), USER));
  });
  app.post('/api/memory-proposals/:id/reject', (req, res) => {
    res.json(cleanup.reject(proposalId(req.params.id)));
  });
  /** An agent's always-on memory in a project (?project=, default the default project) against the budget (#215). */
  app.get('/api/agents/:id/memory-budget', (req, res) => {
    agents.get(req.params.id);
    const projectId = typeof req.query.project === 'string' && req.query.project ? projects.get(req.query.project).id : projects.defaultId();
    const body: MemoryBudget = {
      used: memories.used({ agentId: req.params.id, projectId }),
      limit: MEMORY_BUDGET,
      global: memories.usedGlobal(),
      globalLimit: MEMORY_BUDGET_GLOBAL,
      projectId,
    };
    res.json(body);
  });
  app.get('/api/models', (_req, res) => {
    res.json(models.list());
  });
  app.post('/api/models', (req, res) => {
    res.status(201).json(models.create(CreateModel.parse(req.body)));
  });
  app.patch('/api/models/:id', (req, res) => {
    res.json(models.update(req.params.id, UpdateModel.parse(req.body)));
  });
  app.delete('/api/models/:id', (req, res) => {
    models.remove(req.params.id);
    res.status(204).end();
  });
  app.post('/api/models/:id/test', async (req, res) => {
    const result = await models.test(req.params.id);
    dispatcher.tick(); // a model that answers again unblocks its cards
    res.json(result);
  });
  // ── Documents and side panels (design §16) ───────────────────────────
  app.get('/api/documents', (req, res) => {
    // Without a card: the Library, every artifact re-synced (files changed outside Atlas).
    const { project, archived } = projectQuery(req);
    res.json(typeof req.query.card === 'string' ? documents.list({ cardId: req.query.card }) : documents.library({ project, archived }));
  });
  /** Library search: titles and content, every folder (a content match has a snippet). */
  app.get('/api/documents/search', (req, res) => {
    res.json(documents.search(typeof req.query.q === 'string' ? req.query.q : '', 50, projectQuery(req).project));
  });
  app.post('/api/documents/:id/move', (req, res) => {
    const folderId = (req.body as { folderId?: unknown }).folderId;
    if (folderId !== null && typeof folderId !== 'string') throw new InvalidError('folderId must be a folder id or null (Unfiled)');
    res.json(documents.move(req.params.id, folderId));
  });
  app.get('/api/folders', (req, res) => {
    res.json(documents.folders(projectQuery(req).project));
  });
  /** `projectId`: omitted = the default project. */
  app.post('/api/folders', (req, res) => {
    const b = req.body as { name?: unknown; projectId?: unknown };
    res.status(201).json(documents.createFolder(String(b.name ?? ''), typeof b.projectId === 'string' ? projects.get(b.projectId).id : undefined));
  });
  app.patch('/api/folders/:id', (req, res) => {
    res.json(documents.renameFolder(req.params.id, String((req.body as { name?: unknown }).name ?? '')));
  });
  app.delete('/api/folders/:id', (req, res) => {
    documents.deleteFolder(req.params.id);
    res.status(204).end();
  });
  app.post('/api/documents/:id/pin', (req, res) => {
    const pinned = (req.body as { pinned?: unknown }).pinned;
    if (typeof pinned !== 'boolean') throw new InvalidError('pinned must be true or false');
    res.json(documents.pin(req.params.id, pinned));
  });
  app.get('/api/documents/:id', (req, res) => {
    const v = req.query.version;
    res.json(documents.content(req.params.id, typeof v === 'string' ? Number(v) : undefined));
  });
  /** Delete an artifact for good (#242): file, row, every version, panel tabs. */
  app.delete('/api/documents/:id', (req, res) => {
    const r = documents.remove(req.params.id);
    res.json({ id: r.doc.id, versions: r.versions, file: r.file });
  });
  app.get('/api/documents/:id/versions', (req, res) => {
    res.json(documents.versions(req.params.id));
  });
  app.post('/api/documents/:id/restore/:version', (req, res) => {
    res.json(documents.restore(req.params.id, Number(req.params.version), USER));
  });
  app.get('/api/chats/:id/panel', (req, res) => {
    res.json(documents.tabs(req.params.id));
  });
  app.post('/api/chats/:id/panel/open', (req, res) => {
    const b = req.body as { docId?: unknown; section?: unknown; after?: unknown };
    res.json(documents.open(req.params.id, String(b.docId ?? ''), USER, typeof b.section === 'string' ? b.section : null, b.after === true));
  });
  // Tasks and the Library as tabs of the chat's pane (#505). `after`: right after the active tab (a link inside a tab).
  app.post('/api/chats/:id/panel/task/open', (req, res) => {
    const b = req.body as { cardId?: unknown; after?: unknown };
    res.json(documents.openTask(req.params.id, String(b.cardId ?? ''), USER, b.after === true));
  });
  app.post('/api/chats/:id/panel/task/close', (req, res) => {
    res.json(documents.closeTask(req.params.id, String((req.body as { cardId?: unknown }).cardId ?? '')));
  });
  app.post('/api/chats/:id/panel/task/focus', (req, res) => {
    res.json(documents.focusTask(req.params.id, String((req.body as { cardId?: unknown }).cardId ?? '')));
  });
  app.post('/api/chats/:id/panel/library/open', (req, res) => {
    res.json(documents.openLibrary(req.params.id, USER));
  });
  app.post('/api/chats/:id/panel/library/close', (req, res) => {
    res.json(documents.closeLibrary(req.params.id));
  });
  // Master's terminal tab (#506): the tab only. The shell itself never passes through the engine (desktop IPC).
  app.post('/api/chats/:id/panel/terminal/open', (req, res) => {
    res.json(documents.openTerminal(req.params.id, USER));
  });
  app.post('/api/chats/:id/panel/terminal/close', (req, res) => {
    res.json(documents.closeTerminal(req.params.id));
  });
  app.post('/api/chats/:id/panel/close', (req, res) => {
    const b = req.body as { docId?: unknown };
    res.json(documents.close(req.params.id, typeof b.docId === 'string' ? b.docId : null));
  });
  app.post('/api/chats/:id/panel/focus', (req, res) => {
    res.json(documents.focus(req.params.id, String((req.body as { docId?: unknown }).docId ?? '')));
  });
  app.post('/api/chats/:id/panel/seen', (req, res) => {
    res.json(documents.seen(req.params.id, String((req.body as { docId?: unknown }).docId ?? '')));
  });

  // Files of the chat's agent workspace (#303, the pane's Files tab): same boundary as the agent file tools, text
  // redacted (#226), a save refused (not written) when the file changed since the editor loaded it.
  const q = (req: Request, name: string) => (typeof req.query[name] === 'string' ? (req.query[name] as string) : '');
  app.get('/api/chats/:id/files/list', async (req, res) => {
    res.json(await deps.files.list(req.params.id, q(req, 'dir')));
  });
  app.get('/api/chats/:id/files/read', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(deps.files.read(req.params.id, q(req, 'path')));
  });
  app.get('/api/chats/:id/files/stat', (req, res) => {
    res.json(deps.files.stat(req.params.id, q(req, 'path')));
  });
  app.get('/api/chats/:id/files/image', (req, res, next) => {
    const { abs, mime } = deps.files.image(req.params.id, q(req, 'path'));
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Cache-Control', 'no-store');
    res.type(mime);
    res.sendFile(abs, { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) next(err);
    });
  });
  app.get('/api/chats/:id/files/find', async (req, res) => {
    res.json(await deps.files.find(req.params.id, q(req, 'q')));
  });
  app.post('/api/chats/:id/files/links', (req, res) => {
    const paths = (req.body as { paths?: unknown }).paths;
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string')) throw new InvalidError('paths: a list of strings');
    res.json(deps.files.links(req.params.id, paths));
  });
  app.post('/api/chats/:id/files/save', (req, res) => {
    res.json(deps.files.write(req.params.id, SaveWsFile.parse(req.body)));
  });
  app.post('/api/chats/:id/panel/file/open', (req, res) => {
    const b = req.body as { path?: unknown; line?: unknown; after?: unknown };
    const { root } = deps.files.where(req.params.id);
    const { rel } = deps.files.resolve(root, String(b.path ?? ''));
    const line = typeof b.line === 'number' && Number.isInteger(b.line) && b.line > 0 ? b.line : null;
    res.json(documents.openFile(req.params.id, rel, USER, line, b.after === true));
  });
  // A link in the chat to a file Atlas serves (#339, `/api/files/<root>/<path>`): its artifact, else the file in Files
  // when it is in the chat's workspace. Anything else is 404: the UI opens it outside the window.
  app.post('/api/chats/:id/panel/link', (req, res) => {
    const { url, after: afterRaw } = req.body as { url?: unknown; after?: unknown };
    const after = afterRaw === true;
    // Only its path matters: the UI's origin is whatever host Master reached the engine by.
    const base = 'http://atlas.invalid';
    const served = typeof url === 'string' && URL.canParse(url, base) ? servedFile(new URL(url, base).pathname, base) : null;
    if (!served) throw new InvalidError('give the address of a file Atlas serves: /api/files/<agent>/<path>');
    const doc = documents.byServed(served.root, served.path);
    if (doc) return void res.json(documents.open(req.params.id, doc.id, USER, null, after));
    const { root } = deps.files.where(req.params.id);
    let dir: string;
    try {
      dir = realpathSync(projects.filesDir(served.root).dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      throw new NotFoundError(`no workspace ${served.root}`);
    }
    if (dir !== root) throw new NotFoundError(`${served.root}/${served.path} is not in this chat's workspace`);
    const { abs, rel } = deps.files.resolve(root, served.path);
    if (!statSync(abs).isFile()) throw new NotFoundError(`${served.path} is not a file`);
    res.json(documents.openFile(req.params.id, rel, USER, null, after));
  });
  app.post('/api/chats/:id/panel/file/close', (req, res) => {
    res.json(documents.closeFile(req.params.id, String((req.body as { path?: unknown }).path ?? '')));
  });
  app.post('/api/chats/:id/panel/file/focus', (req, res) => {
    res.json(documents.focusFile(req.params.id, String((req.body as { path?: unknown }).path ?? '')));
  });

  // Files in an agent's workspace, for url nodes (built apps, pages, images). Served with a CSP sandbox so a page
  // never runs with the app's origin, even if opened directly in a tab. `:agent` is the agent's id for its home
  // workspace (links made before projects), `<agent>@<project>` for its workspace in another project (#214).
  app.get('/api/files/:agent/{*path}', (req, res, next) => {
    const where = projects.filesDir(req.params.agent);
    const agent = agents.get(where.agentId);
    const root = where.dir;
    const rel = ((req.params as { path?: string[] }).path ?? []).join('/');
    let file = inside(root, rel || '.');
    let size: number;
    try {
      if (statSync(file).isDirectory()) file = inside(root, (rel ? rel + '/' : '') + 'index.html');
      size = statSync(file).size;
    } catch {
      return void res.status(404).json({ error: `no file ${rel} in ${agent.id}'s workspace` });
    }
    res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-popups allow-modals');
    // Secret values never leave in a served file (#226): a text file (anything but images, audio, video and fonts; svg
    // is text) is read and its known values sent as [secret NAME]. The file on disk is not rewritten. Dotfiles stay denied.
    res.type(extname(file) || 'application/octet-stream');
    const type = String(res.get('Content-Type') ?? '');
    const media = /^(image|audio|video|font)\//.test(type) && !type.startsWith('image/svg');
    const dotfile = relative(root, file).split(/[\\/]/).some((p) => p.startsWith('.'));
    // A page in the pane (#304): the comment-mode helper added, so a click or a drag on it can be commented.
    const pane = req.query.pane === '1' && type.startsWith('text/html') && !dotfile && size <= MAX_SERVED_REDACT;
    if (pane) {
      res.setHeader('Cache-Control', 'no-store');
      return void res.send(withPaneHelper(deps.secrets.redactBytes(readFileSync(file)).buf.toString('utf8')));
    }
    // A text file in the pane (#368): shown as one pre with the helper, so a passage can be selected and quoted.
    if (req.query.pane === '1' && isTextType(type) && !dotfile && size <= MAX_SERVED_REDACT) {
      res.setHeader('Cache-Control', 'no-store');
      res.type('html');
      return void res.send(textPage(deps.secrets.redactBytes(readFileSync(file)).buf.toString('utf8')));
    }
    if (!media && !dotfile && size <= MAX_SERVED_REDACT) {
      const red = deps.secrets.redactBytes(readFileSync(file));
      if (red.hidden) {
        res.setHeader('Cache-Control', 'no-store');
        return void res.send(red.buf);
      }
    }
    res.sendFile(file, { dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) next(err);
    });
  });

  // A site's icon for web results in the chat (#361), fetched from the site by the engine (favicons.ts). A miss is 404:
  // the UI keeps the letter. SVG icons are served under a CSP that runs nothing.
  app.get('/api/favicon', async (req, res) => {
    const domain = typeof req.query.domain === 'string' ? req.query.domain : '';
    let icon;
    try {
      icon = await deps.favicons.get(domain);
    } catch (e) {
      if (e instanceof FaviconRefused) return void res.status(400).json({ error: e.message });
      throw e;
    }
    if (!icon) return void res.status(404).set('Cache-Control', 'max-age=3600').json({ error: `no icon for ${domain}` });
    res.set({ 'Content-Type': icon.contentType, 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
    res.send(icon.bytes);
  });

  // Secrets (#206): model keys and agent secrets. Names and metadata only; values go in, never out.
  /** ?project=global: the global ones; ?project=<id>: that project's (#215). */
  app.get('/api/secrets', (req, res) => {
    res.json(deps.secrets.list(typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined));
  });
  // The server's secrets.enc (#208): status for the sidebar badge, unlock, lock now, first or new password.
  // The password is used once to derive the key and is never stored, logged or sent back.
  app.get('/api/secrets/status', (_req, res) => {
    res.json(deps.secrets.status());
  });
  app.post('/api/secrets/unlock', async (req, res) => {
    res.json(await deps.secrets.unlock(UnlockSecrets.parse(req.body).password, 'ui'));
    dispatcher.tick();
  });
  app.post('/api/secrets/lock', (_req, res) => {
    res.json(deps.secrets.lockNow());
  });
  app.post('/api/secrets/password', async (req, res) => {
    res.json(await deps.secrets.setPassword(SecretsPassword.parse(req.body)));
    dispatcher.tick();
  });
  app.post('/api/secrets', (req, res) => {
    res.status(201).json(deps.secrets.create(CreateSecret.parse(req.body), { by: 'user' }));
  });
  app.patch('/api/secrets/:name', (req, res) => {
    res.json(deps.secrets.update(req.params.name, UpdateSecret.parse(req.body), { by: 'user' }));
    dispatcher.tick(); // a grant may let a task waiting on this secret go back to work (#207)
  });
  // A new value: an agent secret's rotation, or a model key (created here when new, like before #206).
  app.put('/api/secrets/:name', (req, res) => {
    const name = req.params.name;
    if (!deps.secrets.store) throw new ConflictError(`this engine reads keys from its environment: set ${name} there and restart it`);
    const value = String((req.body as { value?: unknown }).value ?? '').trim();
    deps.secrets.setValue(name, value, { by: 'user' });
    deps.env[name] = value;
    if (name.startsWith('ATLAS_CLAUDE_')) claude.notify();
    res.status(204).end();
    dispatcher.tick();
  });
  // The box in the chat (#297): the value of the secret a blocked task waits for. 204: the value never comes back.
  app.post('/api/cards/:id/secret', (req, res) => {
    const { value } = SaveCardSecret.parse(req.body ?? {});
    deps.secrets.fillFor(req.params.id, value);
    res.status(204).end();
    dispatcher.tick();
  });
  app.delete('/api/secrets/:name', (req, res) => {
    if (!deps.secrets.store) throw new ConflictError('this engine reads keys from its environment');
    deps.secrets.delete(req.params.name);
    delete deps.env[req.params.name];
    if (req.params.name.startsWith('ATLAS_CLAUDE_')) claude.notify();
    res.status(204).end();
  });

  app.get('/api/settings', (_req, res) => {
    res.json(settings.get());
  });
  app.patch('/api/settings', (req, res) => {
    const next = settings.update(req.body);
    bus.emit({ type: 'settings.updated', settings: next });
    res.json(next);
    projects.resume(); // a new lead joins the project: its workspace there, if it needs a clone
    dispatcher.tick();
  });

  // ── Token usage (usage.ts) ────────────────────────────────────────────
  app.get('/api/usage', (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    res.json(usage.summary(days));
  });
  /** A card's or chat's usage, with the context window of the model that answered last. */
  app.get('/api/cards/:id/usage', (req, res) => {
    const u = usage.conversation(kanban.get(req.params.id).conversationId);
    const m = u.lastModelId ? models.list().find((x) => x.id === u.lastModelId) : undefined;
    const { lastAccountId, ...rest } = u;
    const acc = lastAccountId ? plans.find(lastAccountId) : null;
    res.json({ ...rest, contextWindow: m?.contextWindow ?? null, plan: acc ? { provider: acc.provider, label: acc.label, quota: acc.quota } : null });
  });

  // ── Plan subscriptions (plan-accounts.ts): several Claude / ChatGPT sign-ins, in failover order ──
  const planOf = (provider: string) => (provider === 'chatgpt' ? chatgpt : claude);
  app.post('/api/plan-accounts', (req, res) => {
    const r = plans.create(req.body);
    res.status(201).json(planOf(r.provider).status());
  });
  app.patch('/api/plan-accounts/:id', (req, res) => {
    const r = plans.update(req.params.id, req.body);
    res.json(planOf(r.provider).status());
  });
  app.put('/api/plan-accounts/order', (req, res) => {
    const b = req.body as { provider?: string; ids?: string[] };
    const provider = b.provider === 'chatgpt' ? 'chatgpt' : 'claude_plan';
    plans.reorder(provider, b.ids ?? []);
    res.json(planOf(provider).status());
  });
  app.delete('/api/plan-accounts/:id', async (req, res) => {
    const r = plans.row(req.params.id);
    res.json(await planOf(r.provider).remove(r.id));
  });
  app.get('/api/notifications', (_req, res) => {
    res.json(notifications.list());
  });
  // ── Inbox (design §16): needs you + updates; read, archive, archive all read ──
  app.get('/api/inbox', (_req, res) => {
    res.json(notifications.inbox());
  });
  const notificationId = (raw: string) => {
    const id = Number(raw);
    if (!Number.isInteger(id) || id < 1) throw new InvalidError('id: the number of a notification');
    return id;
  };
  app.post('/api/notifications/archive-read', (_req, res) => {
    res.json({ archived: notifications.archiveRead() });
  });
  app.post('/api/notifications/:id/read', (req, res) => {
    notifications.read(notificationId(req.params.id));
    res.status(204).end();
  });
  app.post('/api/notifications/:id/archive', (req, res) => {
    notifications.archive(notificationId(req.params.id));
    res.status(204).end();
  });

  // ── ChatGPT plan (chatgpt.ts): the status and actions, never a token ──
  app.get('/api/chatgpt', (_req, res) => {
    res.json(chatgpt.status());
  });
  app.post('/api/chatgpt/login', async (req, res) => {
    res.json(await chatgpt.login(req.body?.accountId));
  });
  app.post('/api/chatgpt/cancel', (_req, res) => {
    chatgpt.cancel();
    res.json(chatgpt.status());
  });
  app.post('/api/chatgpt/logout', async (req, res) => {
    res.json(await chatgpt.logout(req.body?.accountId));
  });
  app.patch('/api/chatgpt', (req, res) => {
    res.json(chatgpt.update(req.body));
  });
  // ── Claude plan (claude-plan.ts): status, settings check and actions, never a token ──
  app.get('/api/claude', (_req, res) => {
    res.json(claude.status());
  });
  app.post('/api/claude/login', async (req, res) => {
    res.json(await claude.login(req.body?.accountId));
  });
  app.post('/api/claude/complete', async (req, res) => {
    res.json(await claude.completeLogin(req.body?.code));
  });
  app.post('/api/claude/cancel', (_req, res) => {
    claude.cancel();
    res.json(claude.status());
  });
  app.post('/api/claude/logout', async (req, res) => {
    res.json(await claude.logout(req.body?.accountId));
  });
  app.patch('/api/claude', (req, res) => {
    res.json(claude.update(req.body));
  });
  app.get('/api/claude/models', async (_req, res) => {
    res.json(await claude.models());
  });
  app.get('/api/chatgpt/models', async (_req, res) => {
    res.json(await chatgpt.models());
  });

  // ── Anthropic accounts (accounts.ts): keys go in, never out ──────────
  app.get('/api/accounts', (_req, res) => {
    res.json(accounts.list());
  });
  app.post('/api/accounts', (req, res) => {
    res.status(201).json(accounts.create(req.body));
    dispatcher.tick();
  });
  app.patch('/api/accounts/:id', (req, res) => {
    res.json(accounts.update(req.params.id, req.body));
    dispatcher.tick();
  });
  app.put('/api/accounts/order', (req, res) => {
    res.json(accounts.reorder((req.body as { ids?: string[] }).ids ?? []));
  });
  app.delete('/api/accounts/:id', (req, res) => {
    accounts.remove(req.params.id);
    res.status(204).end();
  });
  app.post('/api/accounts/:id/test', async (req, res) => {
    res.json(await accounts.test(req.params.id));
  });

  // ── Voice mode (voice.ts, desktop only) ───────────────────────────────
  const voice = () => {
    if (!deps.voice) throw new NotFoundError('voice mode is only available in the desktop app');
    return deps.voice;
  };
  app.get('/api/voice', (_req, res) => {
    res.json(voice().status());
  });
  app.patch('/api/voice', async (req, res) => {
    res.json(await voice().update(req.body));
  });
  /** Retry a failed model download. */
  app.post('/api/voice/download', (_req, res) => {
    void voice().ensureModels();
    res.json(voice().status());
  });
  app.post('/api/voice/test', async (req, res) => {
    const v = voice();
    const name = UpdateVoice.shape.voice.unwrap().parse((req.body as { voice?: unknown }).voice ?? v.status().voice);
    res.type('audio/wav').send(await v.test(name, settings.user().name));
  });

  // ── Local model server (local.ts) ────────────────────────────────────
  app.get('/api/local', async (req, res) => {
    await local.probe();
    if (req.query.check) await local.checkLatest(); // the page opening: is a newer Ollama available? (#326)
    res.json(local.status());
  });
  app.patch('/api/local', (req, res) => {
    res.json(local.update(req.body));
  });
  app.post('/api/local/start', async (_req, res) => {
    await local.start();
    res.json(local.status());
  });
  app.post('/api/local/stop', async (_req, res) => {
    await local.stop();
    res.json(local.status());
  });
  app.post('/api/local/install', async (_req, res) => {
    await local.install();
    res.json(local.status());
  });
  app.post('/api/local/update', async (_req, res) => {
    await local.upgrade();
    res.json(local.status());
  });
  app.get('/api/local/models', async (_req, res) => {
    res.json({ models: await local.list(), pulls: local.pulls_() });
  });
  app.post('/api/local/pull', async (req, res) => {
    res.json(await local.pull(String((req.body as { name?: unknown }).name ?? '')));
  });
  app.delete('/api/local/pull', (req, res) => {
    local.cancelPull(String(req.query.name ?? ''));
    res.status(204).end();
  });
  app.delete('/api/local/models', async (req, res) => {
    await local.remove(String(req.query.name ?? ''));
    res.status(204).end();
  });
  app.post('/api/local/load', async (req, res) => {
    const b = req.body as { name?: unknown; keep?: unknown };
    await local.load(String(b.name ?? ''), b.keep !== false);
    res.status(204).end();
  });
  /** Make an installed local model usable by agents: an Atlas model pointing at the server's OpenAI endpoint. */
  app.post('/api/local/use', (req, res) => {
    const name = String((req.body as { name?: unknown }).name ?? '');
    if (!name) throw new InvalidError('name required');
    const existing = models.list().find((m) => m.name === name && local.serves(m.baseUrl));
    if (existing) return void res.json(existing);
    const base = (name.split('/').pop() ?? name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-$/g, '').slice(0, 26).replace(/-$/, '') || 'local';
    let id = base;
    for (let i = 2; models.list().some((m) => m.id === id); i++) id = `${base}-${i}`;
    res.json(
      models.create({
        id,
        provider: 'openai_compat',
        name,
        baseUrl: local.url + '/v1',
        credentialEnv: null,
        maxTokens: 16000,
        contextWindow: local.contextLength || DEFAULT_CONTEXT_WINDOW.openai_compat,
      } as Parameters<typeof models.create>[0]),
    );
  });

  // ── Projects (#213, design §17) ─────────────────────────────────────────
  app.get('/api/projects', (req, res) => {
    res.json(projects.list({ archived: projectQuery(req).archived }));
  });
  /** The New project form: is the repo readable with Master's gh login, its default branch, its CLAUDE.md / AGENTS.md. */
  app.get('/api/projects/repo-check', async (req, res) => {
    res.json(await projects.checkRepo(String(req.query.repo ?? '')));
  });
  app.get('/api/projects/:id', (req, res) => {
    res.json(projects.get(req.params.id));
  });
  app.post('/api/projects', (req, res) => {
    res.status(201).json(projects.create(req.body));
  });
  /** Name, lead, members, colour; a repo only while it has none. */
  app.patch('/api/projects/:id', (req, res) => {
    res.json(projects.update(req.params.id, req.body));
  });
  /** A workspace's own internet setting (#298 §2.4): {network, allowedHosts}, each null = the project's. */
  app.patch('/api/projects/:id/members/:agent', (req, res) => {
    res.json(projects.updateMember(req.params.id, req.params.agent, req.body));
  });
  /** Hosts the allow-list refused in this project, per workspace, newest first (#298 §2.1). */
  app.get('/api/projects/:id/refusals', (req, res) => {
    const p = projects.get(req.params.id);
    res.json(deps.network.refusals(p.id));
  });
  /** Background commands still running on an older internet level, per workspace (#308, « Change pending »). */
  app.get('/api/projects/:id/pending', (req, res) => {
    const p = projects.get(req.params.id);
    res.json(deps.network.pending(p.id));
  });
  /** « Clear browser data » (#298 §2.5): the workspace's browser profile (cookies, logins, storage, cache). */
  app.post('/api/projects/:id/members/:agent/browser-data/clear', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p.members.some((m) => m.agentId === req.params.agent)) throw new NotFoundError(`@${req.params.agent} is not a member of project ${p.name}`);
    await deps.browser.clearData(p.id, req.params.agent);
    res.status(204).end();
  });
  /** Archive (nothing deleted): its workflows go off, its runs stop, its tasks and chats become read-only. */
  app.post('/api/projects/:id/archive', (req, res) => {
    const p = projects.get(req.params.id);
    const on = workflows.list({ project: p.id, archived: true }).filter((w) => w.projectId === p.id && w.enabled);
    const archived = projects.archive(p.id); // turns its workflows off in the same transaction
    for (const w of on) bus.emit({ type: 'workflow.updated', workflow: workflows.get(w.id) });
    for (const c of [...kanban.list({ project: p.id, includeArchived: true }), ...kanban.directs({ project: p.id })]) runner.stop(c.id, `project ${p.name} archived`);
    res.json(archived);
  });
  /** « Try again » on a member's failed clone (#214). */
  app.post('/api/projects/:id/members/:agent/retry', (req, res) => {
    res.json(projects.retry(req.params.id, req.params.agent));
  });
  /** Delete a removed member's kept workspace from disk: only on Master's explicit action (#214). */
  app.delete('/api/projects/:id/kept/:agent', (req, res) => {
    res.json(projects.deleteKept(req.params.id, req.params.agent));
  });
  /** « Grant a secret… » on the project's page (#559): every run in the project gets it. */
  app.post('/api/projects/:id/secrets/:name', (req, res) => {
    const p = projects.get(req.params.id);
    deps.secrets.grantProject(req.params.name, p.id, { by: 'user' });
    const project = projects.get(p.id);
    bus.emit({ type: 'project.updated', project });
    res.json(project);
  });
  app.delete('/api/projects/:id/secrets/:name', (req, res) => {
    const p = projects.get(req.params.id);
    deps.secrets.revokeProject(req.params.name, p.id, { by: 'user' });
    const project = projects.get(p.id);
    bus.emit({ type: 'project.updated', project });
    res.json(project);
  });
  /** The shared folder of a project without a repo (#559): its files; staged uploads (POST /api/uploads) go in by name. */
  app.get('/api/projects/:id/files', (req, res) => {
    res.json(projects.files(req.params.id));
  });
  app.post('/api/projects/:id/files', async (req, res) => {
    const ids = z.object({ uploads: z.array(z.string()).min(1).max(20) }).parse(req.body).uploads;
    const p = projects.get(req.params.id);
    projects.assertActive(p.id, 'its folder');
    const dir = projects.sharedDir(p.id);
    await uploads.place(ids, dir, () => null, { maxImages: 20, max: 20, per: 'upload', plain: true });
    bus.emit({ type: 'project.updated', project: projects.get(p.id) });
    res.status(201).json(projects.files(p.id));
  });
  app.delete('/api/projects/:id/files', (req, res) => {
    const path = String(req.query.path ?? '');
    projects.removeFile(req.params.id, path);
    res.json(projects.files(req.params.id));
  });
  app.post('/api/projects/:id/restore', (req, res) => {
    res.json(projects.restore(req.params.id));
    dispatcher.tick();
  });

  // ── Workflows (#170, design §9) ─────────────────────────────────────────
  app.get('/api/workflows', (req, res) => {
    const { project, archived } = projectQuery(req);
    res.json(workflows.list({ project, archived }));
  });
  /** Next firings of a draft time trigger, for the editor's preview. A bad cron or zone comes back as 400 with the reason. */
  app.post('/api/workflows/preview', (req, res) => {
    const p = TriggerPreview.parse(req.body);
    const timezone = p.timezone || localTimeZone();
    if (!isTimeZone(timezone)) throw new InvalidError(`unknown time zone ${timezone}`);
    if (p.repeat === 'cron' && !p.cron) throw new InvalidError('give the cron expression');
    if (p.repeat === 'at' && !p.at) throw new InvalidError('give the date and time');
    res.json({ timezone, next: upcoming({ kind: p.repeat, cron: p.cron, at: p.at, timezone }, new Date(), 3) });
  });
  app.get('/api/workflows/:id', (req, res) => {
    res.json(workflows.get(req.params.id));
  });
  app.post('/api/workflows', (req, res) => {
    res.status(201).json(workflows.create(req.body, 'user'));
  });
  /** Save the graph; `revision` must be the one loaded, else 409 (saved since). */
  app.put('/api/workflows/:id/graph', (req, res) => {
    res.json(workflows.saveGraph(req.params.id, req.body));
  });
  /** Rename, on/off. */
  /**
   * Master approves every « Run a command » step of that revision (#273): exactly the command, secrets and limit shown.
   * A stale revision is refused (409). Only Master: no agent tool calls these two routes.
   */
  app.post('/api/workflows/:id/approve', (req, res) => {
    res.json(workflows.approve(req.params.id, req.body ?? {}));
  });
  app.post('/api/workflows/:id/reject', (req, res) => {
    res.json(workflows.reject(req.params.id));
  });
  /** « Reset to default » of a project's Review (#263) or Triage (#423) workflow: its steps, links and layout come back. */
  app.post('/api/workflows/:id/reset', (req, res) => {
    res.json(workflows.resetReview(req.params.id));
  });
  /** « Turn it on » (#263): the project's Review workflow on again, or made again from the default if deleted. */
  app.post('/api/projects/:id/review-workflow', (req, res) => {
    res.json(reviewFlow.turnOn(projects.get(req.params.id).id));
  });
  /** « Turn it on » (#423): the project's Triage workflow on again, or made again from the default if deleted. */
  app.post('/api/projects/:id/triage-workflow', (req, res) => {
    res.json(triageFlow.turnOn(projects.get(req.params.id).id));
  });
  app.patch('/api/workflows/:id', (req, res) => {
    res.json(workflows.update(req.params.id, req.body));
  });
  app.delete('/api/workflows/:id', (req, res) => {
    workflows.remove(req.params.id);
    res.status(204).end();
  });
  /** Run now (also when off). A run still going makes it a skipped run, returned as such. */
  app.post('/api/workflows/:id/run', (req, res) => {
    res.json(workflows.runNow(req.params.id, req.body ?? {}));
  });
  /** The fields a step can use as {{field}} (#258); `?node=` narrows to what can come before that step. */
  app.get('/api/workflows/:id/fields', (req, res) => {
    res.json(workflows.fields(req.params.id, typeof req.query.node === 'string' && req.query.node ? req.query.node : undefined));
  });
  app.get('/api/workflows/:id/runs', (req, res) => {
    res.json(workflows.runs(req.params.id));
  });
  /** One run with its steps. */
  app.get('/api/workflow-runs/:id', (req, res) => {
    res.json(workflows.run(req.params.id));
  });
  /** What a run knows: its task, PR, project, event and the ended steps' exit, summary and task (#258). */
  app.get('/api/workflow-runs/:id/context', (req, res) => {
    res.json(workflows.context(req.params.id));
  });
  /** A step that couldn't run (#261): try it again now, or take its negative exit (« refused », « failed »…). */
  app.post('/api/workflow-runs/:id/retry', (req, res) => {
    res.json(workflows.retryNow(req.params.id));
  });
  app.post('/api/workflow-runs/:id/follow', (req, res) => {
    res.json(workflows.followNegative(req.params.id, 'user'));
  });
  /** A condition's tests on a past run, before saving (#261): body { run, config }. */
  // The webhook trigger's secret URL (#260): Master's UI only (an agent's tools never read it).
  app.get('/api/workflows/:id/hook', (req, res) => {
    res.set('Cache-Control', 'no-store').json(workflows.hookInfo(req.params.id, { server: auth.enabled }));
  });
  app.post('/api/workflows/:id/hook/seen', (req, res) => {
    workflows.hookSeen(req.params.id);
    res.json({ ok: true });
  });
  app.post('/api/workflows/:id/hook/regenerate', (req, res) => {
    workflows.hookRegenerate(req.params.id);
    res.set('Cache-Control', 'no-store').json(workflows.hookInfo(req.params.id, { server: auth.enabled }));
  });
  app.post('/api/workflows/:id/try-condition', (req, res) => {
    res.json(workflows.tryCondition(req.params.id, req.body));
  });
  /** Master's Approve or Reject of a run's approval step (#561), from the Inbox. Only Master: no agent tool calls it. */
  app.post('/api/workflow-runs/:id/answer', (req, res) => {
    res.json(workflows.answer(req.params.id, req.body ?? {}));
  });
  /** A failed run leaves the Inbox (#561). */
  app.post('/api/workflow-runs/:id/dismiss', (req, res) => {
    workflows.dismiss(req.params.id);
    res.json({ ok: true });
  });
  app.post('/api/workflow-runs/:id/stop', (req, res) => {
    res.json(workflows.stopRun(req.params.id, 'user'));
  });

  if (deps.uiDir && existsSync(deps.uiDir)) {
    const uiDir = deps.uiDir;
    app.use(express.static(uiDir));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(join(uiDir, 'index.html'));
    });
  }

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof ZodError) res.status(400).json({ error: 'invalid request', issues: err.issues });
    else if (err instanceof NotFoundError) res.status(404).json({ error: err.message });
    else if (err instanceof SecretsPasswordError) res.status(403).json({ error: err.message });
    else if (err instanceof ConflictError) res.status(409).json({ error: err.message });
    else if (err instanceof InvalidError) res.status(400).json({ error: err.message });
    else if ((err as { type?: string }).type === 'entity.too.large')
      res.status(413).json({ error: `the request is over ${((err as { limit: number }).limit / 1024 / 1024).toFixed(1)} MB` });
    else {
      console.error(err);
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };
  app.use(onError);

  const server = createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/api/events',
    // Same rules as HTTP: no cross-site page, and a session in server mode.
    verifyClient: (info: { req: IncomingMessage }) => !auth.crossSite(info.req) && auth.authenticated(info.req),
  });
  bus.on((e) => {
    const data = JSON.stringify(e);
    for (const client of wss.clients) if (client.readyState === client.OPEN) client.send(data);
  });
  // Each window says which chat it has on screen and focused (#338): read on arrival, never turned unread by a reply.
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const m = ClientEvent.safeParse(parseJson(String(raw)));
      if (!m.success) return void console.error(`events socket: ignored a message that is not a ClientEvent: ${String(raw).slice(0, 200)}`);
      try {
        reads.view(ws, m.data.chatId);
      } catch (e) {
        console.error('events socket: viewing failed', e);
      }
    });
    ws.on('close', () => reads.view(ws, null));
  });
  // http.Server.close() waits for upgraded WebSocket sockets, so end them explicitly or shutdown hangs.
  const close = server.close.bind(server);
  server.close = (cb?: (err?: Error) => void) => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    return close(cb);
  };
  return server;
}
/** JSON from a socket; undefined when it is not JSON (then refused by the schema). */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** « running » means a run holds the card: only the dispatcher sets it, when a run starts (design §7). By hand it would strand the card. */
function refuseRunning(body: unknown): void {
  if ((body as { status?: unknown } | null)?.status === 'running')
    throw new InvalidError('a task cannot be set to Running by hand: Running is set by the dispatcher when a run starts (move it to Ready instead)');
}
