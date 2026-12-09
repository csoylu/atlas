import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { openDb, type Db } from './store/db.ts';
import { Bus } from './events.ts';
import { Kanban } from './kanban.ts';
import { Agents } from './agents.ts';
import { Models, realProviders, type ProviderFactory } from './models.ts';
import { Runner, SHUTDOWN_LIMIT_MS, stuckText, type RunnerOptions } from './runner.ts';
import { SideEffects } from './sideEffects.ts';
import { Rewinds } from './rewind.ts';
import { Slash } from './slash.ts';
import { FileLog } from './fileLog.ts';
import { Snapshots } from './snapshots.ts';
import { Dispatcher } from './dispatcher.ts';
import { Settings } from './settings.ts';
import { ChatReads } from './chatReads.ts';
import { Documents } from './documents.ts';
import { WorkspaceFiles } from './workspaceFiles.ts';
import { Memories } from './memory.ts';
import { MemoryCleanup } from './cleanup.ts';
import { MemoryReview } from './memoryReview.ts';
import { envWithSecrets, Secrets, type SecretStore } from './secrets.ts';
import { HookTokens } from './webhooks.ts';
import { createApi, type NotifierHost } from './api.ts';
import { ghBinary, ghClient } from '../../../scripts/pr/validate.mjs';
import { Workflows } from './workflows.ts';
import { Auth, isLoopbackHost } from './auth.ts';
import { screenshotAnswer, takeScreenshot } from './screenshot.ts';
import type { PageShot } from './comments.ts';
import { Local, type Run } from './local.ts';
import { Accounts } from './accounts.ts';
import { ChatGpt, type ChatGptOptions } from './chatgpt.ts';
import { ClaudePlan, type ClaudePlanOptions } from './claude-plan.ts';
import { Usage } from './usage.ts';
import { PlanAccounts } from './plan-accounts.ts';
import { Notifications } from './notifications.ts';
import { Voice, type VoiceHost } from './voice.ts';
import { VoiceChat } from './voiceChat.ts';
import { QUIT_DONE, Updater, type UpdateHost } from './updater.ts';
import { ShellEnv, type ShellPathOptions } from './shellEnv.ts';
import type { CheckoutOptions } from './workflowCommand.ts';
import { Prs, ghReader, type GhRead } from './prs.ts';
import { Projects, ghClone, ghRunner, type CloneRun, type GhRun } from './projects.ts';
import { Stalls } from './stalls.ts';
import { Sandbox, type SandboxOptions } from './sandbox.ts';
import { Network, type NetworkOptions } from './network.ts';
import { Favicons, type FaviconOptions } from './favicons.ts';
import { ReviewFlow, openReviewRun } from './reviewFlow.ts';
import { TriageFlow } from './triageFlow.ts';
import { Browser, type BrowserHost } from './browser.ts';
import { Children } from './children.ts';

export interface EngineOptions {
  /** SQLite file, or ':memory:'. */
  dbFile: string;
  /** Where agent workspaces live by default. */
  dataDir: string;
  port: number;
  host?: string;
  /** Built UI to serve (server/desktop mode). */
  uiDir?: string;
  /** Tests inject a fake provider here. */
  providers?: ProviderFactory;
  env?: NodeJS.ProcessEnv;
  /** Run lease length (tests shorten it). */
  leaseMs?: number;
  /** How long after an abort a run whose call ignores it still holds its card (rule W2, #496; tests shorten it). */
  letGoMs?: number;
  /** How long each step of stop() may wait before the quit goes on without it (#375; default 10 s, tests shorten it). */
  stopLimitMs?: number;
  /** Safety ceiling: turns per run before it stops (tests lower it; default MAX_TURNS, loopGuard.ts). */
  maxTurns?: number;
  /** Sub-agent chats running at once per project (#542; default MAX_RUNNING_CHILDREN). Tests lower it. */
  maxRunningChildren?: number;
  /** Background memory review after runs (v3); default on. Tests with a scripted provider turn it off. */
  memoryReview?: boolean;
  /** The stall checker's clock (#237 tests). */
  stallsNow?: () => number;
  /** Start the dispatcher (default true). Runner-only tests turn it off. */
  dispatch?: boolean;
  /**
   * Desktop: keys kept in the OS keychain, editable from Settings. Server (main.ts): secrets.enc, locked until its
   * password is given (secretFile.ts); plan sign-ins stay desktop-only there.
   */
  secrets?: SecretStore;
  /** Local model server options (tests pass binary: null and a fake fetch; manageLocal: false skips the watcher). */
  local?: { url?: string; binary?: string | null; fetch?: typeof fetch; brew?: string | null; run?: Run };
  manageLocal?: boolean;
  /** ChatGPT sign-in endpoints and callback port (tests point them at a fake OpenAI). */
  chatgpt?: ChatGptOptions;
  claude?: ClaudePlanOptions;
  /**
   * Server mode (design §12): the login password (env ATLAS_PASSWORD). Without it the engine has no login and only
   * answers on a loopback host; it refuses to listen elsewhere.
   */
  password?: string | null;
  /** App version shown in Settings → About & data (the desktop app passes its own; dev and server: package version). */
  version?: string;
  /** Desktop app on a Mac: voice mode (Settings → Voice). Absent in server mode and dev: the page is hidden. */
  voice?: VoiceHost;
  /**
   * PATH of agent shells (#136): 'login' reads the user's login shell once at start (desktop app, local dev);
   * 'engine' keeps the engine's own (server mode; default, so tests never run a login shell). Tests pass options
   * (a fake login shell).
   */
  shellPath?: 'login' | 'engine' | ShellPathOptions;
  /** Pull requests of tasks In review (#189): how they are read (default: gh api) and how often (false: never by itself). */
  prs?: { read?: GhRead; intervalMs?: number | false; validate?: RunnerOptions['prTool'] };
  /**
   * Projects (#213): how the repo check runs gh (default: gh with the engine's login-shell env); how a member's
   * workspace is cloned (#214, default: gh repo clone, same env).
   */
  projects?: { gh?: GhRun; clone?: CloneRun };
  /** « Run a command » steps (#273) in tests: the first clone of a repo (default gh repo clone), and a shorter minute for limits. */
  workflowCommand?: { clone?: CheckoutOptions['clone']; minuteMs?: number };
  /**
   * App updates from GitHub releases (#123). The packaged Mac app passes a host (it can install); without it the
   * engine can't install and doesn't check by itself (dev, server). Tests point api/fetch at a fake release server.
   */
  /**
   * The agent command sandbox (#298): always on (S5, fail closed); main.ts and the desktop app never pass this. Tests
   * only: `enabled: false` (the test kit, e2e and ui-check harnesses, which run inside an agent's sandbox where a nested
   * one cannot start), another home, platform, sandbox-exec, bwrap or /proc/sys.
   */
  sandbox?: Partial<Pick<SandboxOptions, 'enabled' | 'home' | 'platform' | 'sandboxExec' | 'bwrap' | 'procSys' | 'socat'>>;
  /** The allow-list proxy (#298 S3). Tests: a resolver, local upstreams, the Linux unix socket. */
  network?: NetworkOptions;
  /** Site icons of web results (#361). Tests: a resolver and a local fake site. */
  favicons?: FaviconOptions;
  /** Pictures of an area of a page commented on (#304), taken in headless Chrome; false: none (tests), the text says so. */
  pageShots?: false | PageShot;
  /**
   * The shared browser (#298 §3): the desktop app passes its Electron views (apps/desktop/src/browser.ts). Without it
   * (dev, server, tests) the pane is unavailable and the UI opens links in a new tab.
   */
  browser?: BrowserHost;
  /**
   * System notifications (#350): the desktop app posts them from its main process (apps/desktop/src/notifier.ts) and
   * reports here how and the last failure, for Settings → Notifications. Absent (dev, server): the page's web Notification.
   */
  notifier?: NotifierHost;
  updates?: { host: UpdateHost | null; cannotInstall?: string; api?: string; fetch?: typeof fetch; intervalMs?: number | false; openCommand?: string; pid?: number; sampleCommand?: string; helperTicks?: { quit: number; exit: number } };
}

export interface Engine {
  db: Db;
  bus: Bus;
  kanban: Kanban;
  agents: Agents;
  runner: Runner;
  rewinds: Rewinds;
  slash: Slash;
  dispatcher: Dispatcher;
  settings: Settings;
  documents: Documents;
  memories: Memories;
  cleanup: MemoryCleanup;
  review: MemoryReview;
  models: Models;
  workflows: Workflows;
  local: Local;
  accounts: Accounts;
  chatgpt: ChatGpt;
  claude: ClaudePlan;
  plans: PlanAccounts;
  notifications: Notifications;
  reads: ChatReads;
  usage: Usage;
  voice: Voice | null;
  /** The « Voice » chat the desktop voice loop talks through (desktop on a Mac only). */
  voiceChat: VoiceChat | null;
  updater: Updater;
  prs: Prs;
  stalls: Stalls;
  reviewFlow: ReviewFlow;
  triageFlow: TriageFlow;
  secrets: Secrets;
  projects: Projects;
  children: Children;
  sandbox: Sandbox;
  network: Network;
  browser: Browser;
  url: string;
  stop(): Promise<void>;
}

export async function startEngine(opts: EngineOptions): Promise<Engine> {
  const host = opts.host ?? '127.0.0.1';
  const auth = new Auth(opts.password || null);
  if (!auth.enabled && !isLoopbackHost(host.includes(':') ? `[${host}]` : host))
    throw new Error(`refusing to listen on ${host} without a password: set ATLAS_PASSWORD, or listen on 127.0.0.1 behind a proxy`);
  const db = openDb(opts.dbFile);
  const bus = new Bus();
  const kanban = new Kanban(db, bus);
  const agents = new Agents(db);
  // The environment the engine started with, kept apart: process.env is scrubbed below (#322).
  const startEnv = { ...(opts.env ?? process.env) };
  const env = envWithSecrets(startEnv, opts.secrets);
  const models = new Models(db, opts.providers ?? realProviders, env);
  const local = new Local(db, bus, { dataDir: opts.dataDir, url: opts.local?.url ?? env.ATLAS_OLLAMA_URL, binary: opts.local?.binary, fetch: opts.local?.fetch, brew: opts.local?.brew, run: opts.local?.run });
  models.setLocal(local);
  const accounts = new Accounts(db, env, opts.secrets);
  models.setAccounts(accounts);
  const notifications = new Notifications(db, bus, kanban);
  const reads = new ChatReads(db, bus, kanban);
  // Plan sign-ins (ChatGPT, Claude) need the keychain: a server's password store doesn't take them (#208).
  const planStore = opts.secrets?.lock ? undefined : opts.secrets;
  const plans = new PlanAccounts(db, bus, planStore, notifications, opts.claude?.now ?? opts.chatgpt?.now);
  const chatgpt = new ChatGpt(bus, planStore, plans, opts.chatgpt);
  models.setChatGpt(chatgpt);
  const claude = new ClaudePlan(bus, planStore, env, plans, opts.claude);
  models.setClaude(claude);
  const usage = new Usage(db, bus);
  const memories = new Memories(db, bus);
  // Merge steps (#261) use the user's own gh login, with the login shell's PATH (shellEnv is made below, read when a step runs).
  // Webhook tokens (#260) live in the secret store; the port, once listening, makes the desktop URL.
  let listening: number | null = null;
  // Agent commands' sandbox (#298): probed once the engine listens (its port is denied to them), before any run starts.
  // Internet levels (#298 S3): the allow-list proxy starts with the sandbox (it is what applies the levels).
  const network = new Network(db, opts.network);
  const sandbox = new Sandbox({ enabled: true, network, engineLogin: () => auth.enabled, ...opts.sandbox, dataDir: opts.dataDir, enginePort: () => listening });
  const browser = new Browser(db, bus, kanban, network, opts.browser ?? null);
  const hookTokens = new HookTokens(db, opts.secrets);
  hookTokens.sweep();
  // The GitHub client of merge steps and « Validate by hand » (#263): the user's gh login, the login shell's PATH.
  const ghFor = opts.prs?.validate?.gh ? () => opts.prs!.validate!.gh! : async () => ghClient({ bin: ghBinary(), env: await shellEnv.engineEnv() });
  const workflows = new Workflows(db, bus, kanban, undefined, {
    hooks: hookTokens,
    port: () => listening,
    gh: ghFor,
    // Command steps (#273): the engine's login-shell env is the base, scrubbed by Secrets.envForStep.
    command: { dataDir: opts.dataDir, secrets: () => secrets, env: () => shellEnv.engineEnv(), clone: opts.workflowCommand?.clone, minuteMs: opts.workflowCommand?.minuteMs, sandbox },
  });
  const cleanup = new MemoryCleanup(db, bus, memories);
  const settings = new Settings(db);
  const secrets = new Secrets(db, bus, opts.secrets, env, startEnv, kanban);
  // Every process the engine starts inherits process.env, readable by other processes of the user while it runs
  // (#322): no model key, plan token or engine password in it. The engine reads them from `env` and `startEnv`.
  if (!opts.env) secrets.scrubEngineEnv(process.env);
  secrets.sync();
  models.setLockedNames(() => secrets.lockedNames());
  secrets.resume(); // a value added just before a crash: its waiting task goes back to work (#207)
  const shellEnv = new ShellEnv(typeof opts.shellPath === 'object' ? opts.shellPath : { mode: opts.shellPath ?? 'engine' });
  const projects = new Projects(db, bus, opts.projects?.gh ?? ghRunner(() => shellEnv.engineEnv()), kanban, {
    dataDir: opts.dataDir,
    clone: opts.projects?.clone ?? ghClone(),
    env: () => shellEnv.engineEnv(),
  });
  // #245: clones made inside an agent's own workdir move out of it, before any run, rewind or clone touches them.
  const relocated = projects.relocateClones();
  if (relocated) console.log(`moved ${relocated} project workspace(s) to data/projects/`);
  const voice = opts.voice ? new Voice(db, bus, opts.voice) : null;
  let url = '';
  const voiceChat = opts.voice ? new VoiceChat(db, bus, kanban, agents, () => url) : null;
  const documents = new Documents(db, bus, kanban, opts.dataDir, secrets);
  const files = new WorkspaceFiles(db, opts.dataDir, kanban, secrets);
  // The chat's browser is a tab of its pane (#306).
  documents.browserTab = (chatId) => browser.paneTab(chatId);
  browser.onPane = (chatId, focus) => documents.browserChanged(chatId, focus);
  // Secret values out of stored artifact versions (#226): those stored before the value was known, at each start and
  // after each value change. A failure is logged and the pass runs again at the next start.
  const redactStored = () => {
    const n = documents.redactStored();
    if (n) console.log(`hid secret values in ${n} stored artifact row(s)`);
  };
  try {
    redactStored();
  } catch (e) {
    console.error('redacting stored artifact versions failed (retried at the next start)', e);
  }
  secrets.onValues(redactStored);
  // Artifacts made in another project's chat before #501 go to that project (its Library and its workspace).
  const refiled = documents.refileChatArtifacts();
  if (refiled) console.log(`moved ${refiled} artifact(s) made in another project's chat to that project`);
  const fileLog = new FileLog(db, new Snapshots(join(opts.dataDir, 'checkpoints')));
  const review = new MemoryReview(db, kanban, memories, models, agents, settings, usage);
  if (opts.memoryReview === false) review.after = () => {};
  const effects = new SideEffects(db, kanban, memories, workflows);
  const runner = new Runner(db, bus, kanban, agents, models, memories, workflows, { fileLog, effects, sandbox, dataDir: opts.dataDir, leaseMs: opts.leaseMs, letGoMs: opts.letGoMs, maxTurns: opts.maxTurns, usage, user: () => settings.user(), documents, cleanup, review, isVoiceChat: voiceChat ? (id) => voiceChat.isVoiceChat(id) : undefined, engine: () => ({ url, cookie: () => (auth.enabled ? auth.issue().token : null), answer: (method, path) => screenshotAnswer(kanban, method, path) }), shellEnv, secrets, prTool: opts.prs?.validate, browser, reads });
  // Agent steps in the task thread (#273): the agent starts on the run's task, the prompt posted as its kick (#221).
  // #549: a review chat's step runs as a chat run; « Back to the builder » and the merge note wake the builder chat (pump).
  workflows.threads = {
    wake: (cardId, agentId, prompt, kind = 'work') => runner.wake(cardId, { agentId, kind, kick: prompt, kickAlways: true }),
    stop: (cardId, why) => void runner.stop(cardId, why),
    pump: () => children.pump(),
    space: (chatId) => children.prepareSpace(chatId),
  };
  const rewinds = new Rewinds(db, bus, kanban, agents, runner, opts.dataDir, fileLog, effects);
  const dispatcher = new Dispatcher(bus, kanban, agents, models, settings, runner);
  // The chat tree (#542): agent_run, message_parent, child results, the project limit and tree stops.
  const children = new Children(db, bus, kanban, runner, {
    dataDir: opts.dataDir,
    env: () => shellEnv.engineEnv(),
    chatCheckout: (projectId) => projects.chatCheckout(projectId),
    ...(opts.maxRunningChildren ? { maxRunning: opts.maxRunningChildren } : {}),
  });
  runner.tree = children;
  dispatcher.tree = children;
  kanban.onAgentlessChat = (id) => children.prepareSpace(id);
  kanban.onChatArchive = (id) => void children.stopTree(id, { why: 'stopped: its parent chat was archived', self: 'chat archived' });
  const slash = new Slash(db, bus, kanban, runner);
  const prs = new Prs(db, bus, kanban, runner, {
    read: opts.prs?.read ?? ghReader(() => shellEnv.engineEnv()),
    intervalMs: opts.prs?.intervalMs,
    gh: ghFor,
  });
  // The review is each project's Review workflow (#263): prs.ts reads GitHub, reviewFlow.ts seeds and watches it.
  const reviewFlow = new ReviewFlow(db, bus, kanban, workflows, { gh: ghFor });
  reviewFlow.poll = () => void prs.poll();
  prs.reviewNow = (id) => workflows.reviewNow(id);
  prs.acceptWait = (id, n) => !!workflows.acceptWait(id, n);
  notifications.acceptWaits = () => workflows.acceptWaits();
  notifications.workflowNeeds = () => workflows.needs();
  prs.accepted = (id, n, summary) => workflows.accepted(id, n, summary);
  dispatcher.reviewReason = (c) => prs.reason(c);
  dispatcher.recheck = (id) => reviewFlow.retry(id);
  // Triage is each project's Triage workflow (#423): triageFlow.ts seeds it and shows « nothing triages it ».
  const triageFlow = new TriageFlow(db, bus, kanban, workflows);
  dispatcher.triageReason = (c) => triageFlow.reason(c);
  dispatcher.retriage = (id) => triageFlow.retry(id);
  // Stuck tasks (#237): looked at on the dispatcher's tick.
  const stalls = new Stalls(db, bus, kanban, runner, opts.stallsNow);
  stalls.startProblem = (c) => dispatcher.startProblem(c);
  stalls.notStarting = (c) => dispatcher.notStarting(c);
  stalls.reviewRun = (c) => !!openReviewRun(db, c.id);
  stalls.deliver = (id) => dispatcher.onAgentMessage(id);
  dispatcher.stalls = stalls;
  const updater = new Updater(db, bus, {
    version: opts.version ?? 'dev',
    dataDir: opts.dataDir,
    host: opts.updates?.host ?? null,
    cannotInstall: opts.updates?.cannotInstall ?? 'Updates install by themselves in the Mac app only (this is a development build or a server).',
    backup: (file) => db.backup(file),
    api: opts.updates?.api,
    fetch: opts.updates?.fetch,
    intervalMs: opts.updates ? opts.updates.intervalMs : false,
    openCommand: opts.updates?.openCommand,
    pid: opts.updates?.pid,
    sampleCommand: opts.updates?.sampleCommand,
    helperTicks: opts.updates?.helperTicks,
  });
  // A comment on an area of a page (#304): that part of the page, shot like the screenshot tool does (read-only).
  const pageShot: PageShot | null =
    opts.pageShots === false
      ? null
      : (opts.pageShots ??
        (async (o) => {
          const shot = await takeScreenshot(
            { target: o.page, width: Math.max(320, Math.round(o.width)), height: 900, full_page: false, region: o.region },
            { engine: { url, agentId: 'atlas', cookie: () => (auth.enabled ? auth.issue().token : null) }, workdir: o.workdir, signal: AbortSignal.timeout(30_000) },
          );
          return join(o.workdir, shot.file);
        }));
  const server = createApi({
    favicons: new Favicons(db, opts.favicons),
    pageShot,
    kanban,
    agents,
    models,
    runner,
    rewinds,
    slash,
    dispatcher,
    settings,
    documents,
    files,
    memories,
    cleanup,
    workflows,
    local,
    accounts,
    chatgpt,
    claude,
    plans,
    notifications,
    reads,
    usage,
    voice,
    updater,
    shellEnv,
    bus,
    dataDir: opts.dataDir,
    version: opts.version ?? 'dev',
    uiDir: opts.uiDir,
    secrets,
    env,
    auth,
    projects,
    children,
    prs,
    reviewFlow,
    triageFlow,
    sandbox,
    network,
    browser,
    notifier: opts.notifier,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => resolve());
  });
  listening = (server.address() as AddressInfo).port;
  // The proxy applies the internet levels to sandboxed commands and to the browser's agent tabs.
  if (sandbox.enabled || opts.browser) await network.start();
  await sandbox.probe();
  // Finish a rewind a stopped engine left half done, before any run resumes and touches the files (rule 2).
  await rewinds.recover().catch((e: unknown) => console.error('rewind recovery failed', e));
  runner.start();
  // What the chat tree owes after a restart (a child's prompt, a result note) starts, within the project's limit.
  children.start();
  // A removed member's runs in that project stop (#214); clones a stopped engine left half done start again.
  projects.onRelease = (ids, why) => {
    for (const id of ids) runner.stop(id, why);
  };
  projects.resume();
  // Watch/autostart the local server; off by default for in-memory (test) engines so they never touch a real Ollama.
  if (opts.manageLocal ?? (opts.dispatch !== false && opts.dbFile !== ':memory:')) void local.startWatching();
  if (opts.dispatch !== false) {
    dispatcher.start();
    // Built-in workflows come with the trigger clock (tests without a dispatcher start from an empty list).
    cleanup.ensureSchedule(workflows, agents);
    workflows.start();
    reviewFlow.start();
    triageFlow.start();
    prs.start();
  }
  voice?.start();
  updater.start();
  const { port } = server.address() as AddressInfo;
  url = `http://127.0.0.1:${port}`;
  listening = port;
  return {
    db,
    secrets,
    projects,
    children,
    sandbox,
    network,
    browser,
    bus,
    kanban,
    agents,
    runner,
    rewinds,
    slash,
    dispatcher,
    settings,
    documents,
    memories,
    cleanup,
    review,
    models,
    workflows,
    local,
    accounts,
    chatgpt,
    claude,
    plans,
    notifications,
    reads,
    usage,
    voice,
    voiceChat,
    updater,
    prs,
    reviewFlow,
    triageFlow,
    stalls,
    url,
    stop: async () => {
      // After Update, each step goes to update/quit.log: the helper names the one that hangs (#324).
      const step = (what: string) => updater.quitStep(what);
      // No step holds the quit for ever (#375): after the limit it is named and the quit goes on. That is safe: what a
      // step left is resumed or redone at the next start (leased runs, design §6; rule 2).
      const limit = opts.stopLimitMs ?? SHUTDOWN_LIMIT_MS;
      const bounded = async (what: string, p: Promise<unknown>) => {
        let timer: NodeJS.Timeout | undefined;
        const ended = await Promise.race([p.then(() => true), new Promise<false>((ok) => (timer = setTimeout(() => ok(false), limit)))]);
        clearTimeout(timer);
        if (ended) return;
        const line = `${what}: still not done after ${limit / 1000} s, the quit goes on without it`;
        console.error(line);
        step(line);
      };
      step('stopping the engine: timers, workflows');
      prs.stop();
      reviewFlow.stop();
      triageFlow.stop();
      updater.stop();
      workflows.stop();
      await bounded('waiting for the workflow commands', workflows.commandsIdle());
      voice?.stop();
      dispatcher.stop();
      children.stop();
      step('waiting for the pull request checks');
      await bounded('waiting for the pull request checks', prs.idle());
      step('stopping project clones');
      await bounded('stopping project clones', projects.stop());
      step('stopping agent runs and their commands');
      const stuck = await runner.shutdown(limit);
      if (stuck.length) {
        const line = `agent runs still running after ${limit / 1000} s (left to resume at the next start): ${stuck.map(stuckText).join('; ')}`;
        console.error(line);
        step(line);
      }
      review.after = () => {};
      step('waiting for the background memory review');
      await bounded('waiting for the background memory review', review.idle); // it writes to the db: let it finish before closing
      step('stopping rewinds');
      await bounded('stopping rewinds', rewinds.shutdown());
      step('stopping the local model server');
      await bounded('stopping the local model server', local.shutdown());
      chatgpt.stop();
      claude.stop();
      step('stopping the network proxy');
      await bounded('stopping the network proxy', network.stop());
      step('closing the HTTP server');
      await bounded(
        'closing the HTTP server',
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((err) => (err ? reject(err) : resolve()));
        }),
      );
      step('closing the database');
      db.close();
      step(QUIT_DONE);
    },
  };
}

export { Kanban } from './kanban.ts';
export { openDb } from './store/db.ts';
export type { SecretStore } from './secrets.ts';
export type { VoiceHost } from './voice.ts';
export type { NotifierHost } from './api.ts';
export type { UpdateHost } from './updater.ts';
export type { BrowserHost, BrowserDialog, HostEvent as BrowserHostEvent, HostTab as BrowserHostTab } from './browser.ts';
export type { VoiceChat } from './voiceChat.ts';
export type { OrbPosition } from './settings.ts';
