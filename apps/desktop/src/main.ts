import { app, BrowserWindow, dialog, globalShortcut, ipcMain, nativeTheme, Notification, safeStorage, shell, systemPreferences, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { spawn as spawnPty } from 'node-pty';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startEngine, type Engine, type SecretStore, type UpdateHost, type VoiceHost } from '@atlas/engine';
import { OrbOverlay } from './orb/overlay.ts';
import { DesktopVoice, voiceLog } from './voice.ts';
import { nativeHoldKey } from './optionkey.ts';
import { AtlasTray } from './tray/tray.ts';
import { ElectronBrowser } from './browser.ts';
import { dockBadge, type TrayAction, type TrayInput } from './tray/model.ts';
import { closeForQuit, openDecision, type WindowState } from './window.ts';
import { DesktopNotifier, noticeOf } from './notifier.ts';
import { appNavigation, TERMINAL_CHANNELS, type TerminalOpen } from '@atlas/shared';
import { fromAtlasPage, shellEnv, Terminals } from './terminal.ts';

/**
 * Atlas desktop. Default: runs the engine in this process (design §2) with data in the app's user-data folder, and
 * loads the UI from it. Dev (`npm run desktop`): ATLAS_UI_URL points at Vite and the engine runs separately.
 */
const DEV_UI = process.env.ATLAS_UI_URL;

// The npm package is @atlas/desktop; data belongs in « Atlas » (macOS: ~/Library/Application Support/Atlas,
// Windows: %APPDATA%\Atlas). Must run before anything reads userData.
app.setName('Atlas');
app.setPath('userData', join(app.getPath('appData'), 'Atlas'));

/** Model keys encrypted with the OS keychain (Electron safeStorage), in userData/secrets.json (CLAUDE.md rule 5). */
class KeychainStore implements SecretStore {
  readonly label = process.platform === 'darwin' ? 'macOS Keychain' : process.platform === 'win32' ? 'Windows DPAPI' : 'system keyring';
  private file = join(app.getPath('userData'), 'secrets.json');
  private data: Record<string, string> = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string>) : {};

  names = () => Object.keys(this.data);
  get = (name: string) => (this.data[name] ? safeStorage.decryptString(Buffer.from(this.data[name], 'base64')) : undefined);
  set = (name: string, value: string) => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('the OS keychain is not available: cannot store keys safely');
    this.data[name] = safeStorage.encryptString(value).toString('base64');
    this.save();
  };
  delete = (name: string) => {
    delete this.data[name];
    this.save();
  };
  private save() {
    writeFileSync(this.file + '.tmp', JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
  }
}

/**
 * Voice mode (Settings → Voice), Mac only: models in userData/voice-models, the microphone through macOS's permission
 * prompt (Info.plist NSMicrophoneUsageDescription, set in package.json → build.mac.extendInfo).
 */
const voiceHost = (): VoiceHost | undefined =>
  process.platform !== 'darwin'
    ? undefined
    : {
        modelsDir: join(app.getPath('userData'), 'voice-models'),
        micAccess: () => systemPreferences.getMediaAccessStatus('microphone'),
        requestMicAccess: () => systemPreferences.askForMediaAccess('microphone'),
      };

/**
 * App updates (#123, docs/updater.md): the packaged Mac app in /Applications installs a release on Master's click
 * (the engine downloads and verifies it; a detached helper swaps the bundle after this app quits). Elsewhere: why not.
 */
const INSTALLED = '/Applications/Atlas.app';
function updateHost(): { host: UpdateHost | null; cannotInstall?: string } {
  if (process.platform !== 'darwin') return { host: null, cannotInstall: 'Updates install by themselves on a Mac only: download the new installer from GitHub.' };
  if (!app.isPackaged) return { host: null, cannotInstall: 'This is a development build: updates install in the packaged app only.' };
  const bundle = dirname(dirname(dirname(app.getPath('exe'))));
  if (bundle !== INSTALLED) return { host: null, cannotInstall: `Atlas runs from ${bundle}: updates install in ${INSTALLED} only.` };
  return { host: { appPath: bundle, arch: process.arch === 'arm64' ? 'arm64' : 'x64', quit: () => app.quit() } };
}

let engine: Engine | undefined;
let quitting = false;
/** A quit is waiting for the main window to close; cleared when the page refuses to unload (unsaved edits, #340). */
let quitPending = false;
/** The Atlas window (the voice orb is a second, always-present window: never count it as « the » window). */
let mainWindow: BrowserWindow | null = null;
/** Voice mode on a Mac: the voice loop (voice.ts) drives the orb (setState, transcript, speak). */
let orb: OrbOverlay | undefined;
let talk: DesktopVoice | undefined;
/** The menu bar / tray orb (card #54): with the in-process engine only (not in dev, where the engine runs apart). */
let tray: AtlasTray | undefined;
/** The shared browser's views (#298 S6), laid over the Atlas window: with the in-process engine only. */
let browser: ElectronBrowser | undefined;

/**
 * System notifications (#350) from this process, not the page: they show with the window closed too. A Mac posts them
 * with osascript (the app is unsigned, so Electron's own never show), elsewhere Electron's Notification.
 */
const notifier = new DesktopNotifier({
  platform: process.platform,
  exec: (file, args, opts, done) => void execFile(file, args, { ...opts, encoding: 'utf8' }, done),
  electron: (n, on) => {
    if (!Notification.isSupported()) return on.failed('this system does not support notifications');
    const shown = new Notification({ title: n.title, body: n.body });
    shown.on('failed', (_e, error) => on.failed(error));
    shown.on('click', () => on.click());
    shown.show();
  },
  log: (line) => {
    console.error(`Atlas notifications: ${line}`);
    voiceLog(join(app.getPath('userData'), 'data', 'logs', 'notify.log'), line);
  },
  open: (hash) => showAtlas('notification', hash),
});

function followNotifications(e: Engine) {
  e.bus.on((ev) => {
    if (ev.type !== 'notification.created' && ev.type !== 'chat.replied') return;
    const notice = noticeOf(ev, {
      notifyReplies: e.settings.get().notifyReplies,
      projectName: (id) => e.projects.list({ archived: true }).find((p) => p.id === id)?.name ?? id,
    });
    if (notice) notifier.show(notice);
  });
}

/**
 * Master's terminal (#506): one shell per chat, in this process, for the Atlas page only (never an agent: the engine
 * has no road to it). Shells end when the app quits; a tab still open then gets a new shell at the next start.
 */
const terminals = new Terminals({
  spawn: (file, args, opts) => spawnPty(file, args, opts),
  shell: process.env.SHELL || '/bin/zsh',
  env: shellEnv(process.env),
  bootAt: new Date().toISOString(),
  emit: (e) => {
    const wc = mainWindow?.webContents;
    if (wc && !wc.isDestroyed()) wc.send(TERMINAL_CHANNELS.event, e);
  },
});
let appUrl = '';

function followTerminals() {
  // Only the Atlas window's own page, in its top frame (not a frame inside it, nor a browser view).
  const ok = (e: IpcMainEvent | IpcMainInvokeEvent) => {
    const f = e.senderFrame;
    const fine = !!f && !!mainWindow && e.sender === mainWindow.webContents && fromAtlasPage({ url: f.url, top: f === e.sender.mainFrame }, appUrl);
    if (!fine) console.error(`Atlas terminal: refused a message from ${f?.url.slice(0, 200) ?? 'a gone frame'}`);
    return fine;
  };
  const C = TERMINAL_CHANNELS;
  const refuse = () => {
    throw new Error('the terminal answers the Atlas window only');
  };
  ipcMain.handle(C.open, (e, o: TerminalOpen) => (ok(e) ? terminals.open(o) : refuse()));
  ipcMain.handle(C.restart, (e, o: TerminalOpen) => (ok(e) ? terminals.restart(o) : refuse()));
  ipcMain.on(C.write, (e, chatId: string, data: string) => ok(e) && terminals.write(String(chatId), String(data)));
  ipcMain.on(C.resize, (e, chatId: string, cols: number, rows: number) => ok(e) && terminals.resize(String(chatId), Number(cols), Number(rows)));
  ipcMain.on(C.ack, (e, chatId: string) => ok(e) && terminals.ack(String(chatId)));
  ipcMain.on(C.close, (e, chatId: string) => ok(e) && terminals.close(String(chatId)));
}

function createWindow(url: string) {
  appUrl = url;
  const win = (mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    // The frame colour of the theme the page will most likely pick (it follows the OS unless chosen in the app).
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#000000' : '#f2f4f6',
    title: 'Atlas',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 12 },
    autoHideMenuBar: true,
    // The preload gives the page Master's terminal (#506), nothing else.
    webPreferences: { contextIsolation: true, sandbox: true, preload: join(import.meta.dirname, 'preload.cjs') },
  }));
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  // Links and url-node « open in new tab » go to the system browser, never a second Electron window.
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    void shell.openExternal(target);
    return { action: 'deny' };
  });
  // Nothing replaces the app in its window (#339): a link that would navigate it (a served file, any page) goes to the
  // system browser instead; other schemes are refused. In-page (#/route) changes don't come here.
  win.webContents.on('will-navigate', (e) => {
    const where = appNavigation(e.url, url);
    if (where === 'stay') return;
    e.preventDefault();
    if (where === 'external') void shell.openExternal(e.url);
    else console.error(`Atlas window: refused to navigate to ${e.url.slice(0, 200)}`);
  });
  void win.loadURL(url);
  browser?.reattach();
}

async function start() {
  followTerminals();
  if (DEV_UI) return createWindow(DEV_UI);
  const dataDir = join(app.getPath('userData'), 'data');
  mkdirSync(dataDir, { recursive: true });
  // The built UI ships as an extra resource in the packaged app; in a local build it sits in packages/ui/dist.
  const uiDir = app.isPackaged ? join(process.resourcesPath, 'ui') : join(app.getAppPath(), '../../packages/ui/dist');
  engine = await startEngine({ dbFile: join(dataDir, 'atlas.db'), dataDir, port: 0, uiDir, secrets: new KeychainStore(), version: app.getVersion(), voice: voiceHost(), updates: updateHost(), shellPath: 'login', browser: (browser = new ElectronBrowser(() => mainWindow)), notifier });
  followNotifications(engine);
  createWindow(engine.url);
  if (engine.voice) followVoice(engine, engine.voice);
  startTray(engine);
}

function windowState(win: BrowserWindow | null): WindowState {
  if (!win || win.isDestroyed()) return 'none';
  if (win.isMinimized()) return 'minimized';
  return win.isVisible() ? 'visible' : 'hidden';
}

/**
 * Atlas in front, on `hash` if given (#/inbox/<card>: that card's question or review; #/board?card=<id>: its ticket).
 * Every door goes through here (#340): the Dock icon, the tray, a second launch. The rule is `openDecision` (window.ts).
 */
function showAtlas(door: string, hash?: string) {
  const base = engine?.url ?? DEV_UI;
  const d = openDecision({ window: windowState(mainWindow), quit: { pending: quitPending, stopping: quitting }, ready: !!base });
  voiceLog(voiceLogFile(), `window ${door}: ${d.action === 'none' ? `nothing (${d.why})` : d.action}`);
  if (d.action === 'none') return;
  if (d.action === 'create') createWindow(hash ? `${base}/${hash}` : base!);
  else {
    if (d.restore) mainWindow!.restore();
    if (hash) void mainWindow!.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`);
  }
  mainWindow?.show();
  mainWindow?.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
}

function startTray(e: Engine) {
  const fail = (what: string) => (err: unknown) => dialog.showErrorBox(what, err instanceof Error ? err.message : String(err)); // rule 3
  const input = (): TrayInput => ({
    platform: process.platform,
    voice: e.voice?.status() ?? null,
    loopRunning: talk?.running ?? false,
    orb: orb?.current ?? 'idle',
    needs: e.notifications.inbox().needsYou,
    running: e.kanban.list().filter((c) => c.status === 'running'),
    now: new Date(),
  });
  const act = (a: TrayAction) => {
    try {
      switch (a.type) {
        case 'open':
          return showAtlas('tray');
        case 'go':
          return showAtlas('tray', a.hash);
        case 'talk':
          if (!talk) throw new Error('voice mode is not running: turn it on (and wait until it says Ready) first');
          return talk.talk();
        case 'voice':
          return void e.voice?.update({ enabled: a.on }).catch(fail('Voice mode could not change'));
        case 'pause':
          return void e.voice?.update({ pause: { until: a.until } }).catch(fail('Listening could not be paused'));
        case 'resume':
          return void e.voice?.update({ pause: null }).catch(fail('Listening could not resume'));
        case 'stop':
          e.runner.stop(a.cardId);
          return;
        case 'quit':
          return app.quit();
      }
    } catch (err) {
      fail('Atlas')(err);
    }
  };
  tray = new AtlasTray({ input, act, log: (line) => voiceLog(voiceLogFile(), `tray ${line}`) });
  // The Dock icon stays still (#310); its badge is the window title's count (#338): chats with an unread reply plus the
  // Inbox count, cleared at zero or when Settings → Appearance turns it off.
  // Bursts of events (a run streaming card updates) read the Inbox once, like the tray (150 ms).
  let dockTimer: ReturnType<typeof setTimeout> | null = null;
  const setDock = () =>
    app.dock?.setBadge(dockBadge({ on: e.settings.get().countBadge, unreadChats: e.reads.unreadCount(), inbox: e.notifications.inbox().badge }));
  const syncDock = () => {
    dockTimer ??= setTimeout(() => {
      dockTimer = null;
      setDock();
    }, 150);
  };
  setDock();
  e.bus.on((ev) => {
    if (ev.type === 'card.updated' || ev.type === 'card.deleted' || ev.type === 'inbox.changed' || ev.type === 'notification.created' || ev.type === 'voice.updated') tray?.changed();
    if (ev.type === 'card.updated' || ev.type === 'card.deleted' || ev.type === 'inbox.changed' || ev.type === 'notification.created' || ev.type === 'settings.updated') syncDock();
  });
}

/**
 * The voice orb overlay: the ember shows bottom-right while voice mode is on (Settings → Voice), hidden otherwise.
 * Its window is created the first time voice mode is on (none otherwise). Its position is remembered in settings.
 * While shown, its page streams the microphone to the voice loop (voice.ts), which runs once voice mode is ready.
 */
const voiceLogFile = () => join(app.getPath('userData'), 'data', 'logs', 'voice.log');

function followVoice(e: Engine, voice: NonNullable<Engine['voice']>) {
  let creating: Promise<OrbOverlay> | null = null;
  let shown = false;
  const sync = () => {
    talk?.sync();
    // paused (menu bar orb → Pause listening): hidden, so the microphone is closed too
    const on = voice.status().enabled && !voice.status().paused;
    if (on === shown) return;
    shown = on;
    creating ??= OrbOverlay.create({
      store: e.settings,
      dir: join(import.meta.dirname, 'orb'),
      onAudio: (samples) => talk?.feed(samples),
      onEscape: () => talk?.escape(),
      onDismiss: () => talk?.dismissed(),
      onError: (message) => talk?.error(new Error(`orb: ${message}`)),
      onTrace: (line) => voiceLog(voiceLogFile(), `orb ${line}`), // from the window's creation on
      onState: () => tray?.now(),
    }).then((o) => {
      orb = o;
      // push-to-talk (card #57): Electron's global shortcuts; register() is false when another app holds the keys
      const shortcuts = { register: (acc: string, cb: () => void) => globalShortcut.register(acc, cb), unregister: (acc: string) => globalShortcut.unregister(acc) };
      // hold ⌥ (card #75): a native event tap, Mac only
      const holdKey = process.platform === 'darwin' ? nativeHoldKey((line) => voiceLog(voiceLogFile(), line)) : null;
      talk = new DesktopVoice(e, o, voiceLogFile(), () => tray?.changed(), shortcuts, holdKey);
      talk.sync();
      return o;
    });
    creating
      .then((o) => (shown ? o.show() : o.hide()))
      // fail loudly (CLAUDE.md rule 3)
      .catch((err: unknown) => dialog.showErrorBox('The voice orb could not start', err instanceof Error ? (err.stack ?? err.message) : String(err)));
  };
  e.bus.on((ev) => {
    if (ev.type === 'voice.updated') sync();
  });
  sync();
}

// One app per data folder: two engines on one database would fight over runs.
if (!app.requestSingleInstanceLock()) app.quit();
else {
  // Atlas launched again (Finder, Spotlight): this one comes to the front, its window made again if closed (#340).
  app.on('second-instance', () => showAtlas('second launch'));
  app.whenReady().then(start).catch((e: unknown) => {
    // Fail loudly (CLAUDE.md rule 3): a dialog, not a blank window.
    dialog.showErrorBox('Atlas could not start', e instanceof Error ? (e.stack ?? e.message) : String(e));
    app.exit(1);
  });
  // A click on the Dock icon: the tray's « Open Atlas » rule, nothing while quitting (#324, #340).
  app.on('activate', () => showAtlas('dock'));
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  // Graceful shutdown: running agents end 'interrupted' and resume at next launch (design §6).
  // The window closes first, then the engine stops.
  app.on('will-quit', () => terminals.closeAll());
  app.on('before-quit', (e) => {
    if (!engine || quitting) return;
    e.preventDefault();
    const stopAll = () => {
      if (quitting || !quitPending) return;
      quitting = true;
      talk?.stop();
      engine!.stop().finally(() => app.quit());
    };
    if (quitPending) return; // already closing the window for a quit
    quitPending = true;
    const win = mainWindow;
    if (!win || win.isDestroyed()) return stopAll();
    closeForQuit(win, {
      closed: stopAll,
      cancelled: () => {
        quitPending = false;
        voiceLog(voiceLogFile(), 'quit cancelled: the page refused to close (unsaved edits)');
      },
    });
  });
}
