import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { cardRef, KIND_WORD, tabKey, type Card, type CommentTarget, type Doc, type FileTab, type PaneKind, type PanelTab, type TaskPaneTab } from '@atlas/shared';
import { api } from './api.ts';
import type { MessageStream } from './useMessages.ts';
import { activeTab, artifactChoices, byline, libraryRows, panelMode, taskChoices, type PanelMode } from './docPanel.ts';
import { ArtifactViewer, KindIcon } from './Viewer.tsx';
import { Icon } from './ScreenHeader.tsx';
import { PopButton, PopItem } from './HeadMenu.tsx';
import { libraryHref } from './library.ts';
import { closeFileTab, FileIcon, FileKindIcon, FilesPane } from './FilesPane.tsx';
import { fileDrafts, useDrafts } from './fileDrafts.ts';
import { fileTitle, splitPath } from './files.ts';
import type { PanelResize } from './PanelResizer.tsx';
import { CommentBox, CommentHint, CommentIcon, type PaneComment } from './CommentLayer.tsx';
import { boxOf, commentKey, draftKey, hintFor, isComment, isTyping, type Box, type Comments, type PanePick, type QuoteSource } from './comments.ts';
import type { BrowserSelection } from '@atlas/shared';
import { BrowserPane, useBrowserStatus, useDriving } from './BrowserPane.tsx';
import { QuoteLayer } from './QuoteLayer.tsx';
import { paneResolve, paneSource, type PaneQuoteTab } from './paneQuote.ts';
import { flashPassage, paneFlash, sameTab, usePaneFlash } from './quoteFlash.ts';
import { browserTitle } from './browserTab.ts';
import { EmptyState } from './Kit.tsx';
import { TerminalPane, terminalBridge } from './TerminalPane.tsx';
import { StatusIcon, STATUS_LABEL } from './StatusIcon.tsx';
import { AgentFace } from './AgentFace.tsx';
import { folderName, useFolders } from './artifacts.ts';
import { TYPE_LABEL } from './library.ts';

/** A chat's open tabs, live (agents open and close them with panel_open / panel_close). */
export function usePanelTabs(chatId: string, stream: MessageStream, onError: (e: unknown) => void): PanelTab[] {
  const [tabs, setTabs] = useState<PanelTab[]>([]);
  useEffect(() => {
    api.panel(chatId).then(setTabs, onError);
    const offPanel = stream.listen('panel:' + chatId, (e) => e.type === 'panel' && setTabs(e.tabs));
    // The browser's live state (#306: loading, title, the agent's last action) comes on its own key.
    const offBrowser = stream.listen('browser:' + chatId, (e) => {
      if (e.type === 'browser') setTabs((ts) => ts.map((t) => (t.kind === 'browser' ? { ...t, tab: e.tab } : t)));
      else if (e.type === 'browserClosed') setTabs((ts) => ts.filter((t) => t.kind !== 'browser'));
    });
    const offDocs = stream.listen('docs', (e) => {
      if (e.type === 'doc')
        setTabs((ts) => (ts.some((t) => t.kind === 'artifact' && t.doc.id === e.doc.id) ? ts.map((t) => (t.kind === 'artifact' && t.doc.id === e.doc.id ? { ...t, doc: e.doc } : t)) : ts));
    });
    return () => {
      offPanel();
      offBrowser();
      offDocs();
    };
  }, [chatId, stream, onError]);
  return tabs;
}

/** Side by side, overlay or full screen, following the window width. */
export function usePanelMode(): PanelMode {
  const [mode, setMode] = useState(() => panelMode(window.innerWidth));
  useEffect(() => {
    const on = () => setMode(panelMode(window.innerWidth));
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return mode;
}

/**
 * The panel beside a direct chat (#120, mockup #106 v2; the workbench #302, #303): tabs of every kind in ONE head row
 * (tabs, +, version, Full size, ⋯, ×), then the open tab: an artifact in the shared viewer, or a file of the chat's
 * agent workspace (FilesPane: tree, editor). On a phone (full) it is the whole screen with « ‹ Back ». A chat card
 * asks for its own version with `want`.
 */
export function DocPanel(props: {
  chatId: string;
  /** The chat's project: the + menu lists its artifacts. */
  projectId: string;
  /** The chat's agent: Files shows its workspace in the chat's project. */
  agentId: string | null;
  tabs: PanelTab[];
  mode: PanelMode;
  /** Drag handle and width (#211); none on a phone. */
  resize?: PanelResize;
  userName: string | null;
  want: { docId: string; version: number; key: string } | null;
  stream: MessageStream;
  /** The chat's waiting comments (#304): comment mode adds to them, the composer sends them. */
  comments: Comments;
  /** Every card (live): a task tab shows its task as it is now; the Task picker lists them (#505). */
  cards: Card[];
  /** The whole task in a task tab (#505): ChatView's CardView, its header as row 2. */
  renderTask(card: Card): ReactNode;
  onHide(): void;
  /** × closed the panel (#505): an empty panel goes too. */
  onClosed(): void;
  /** The open artifact and the version on screen (#305: sent with Master's message). */
  onShown?(doc: Doc, version: number): void;
  /** The open file's lines on screen (#305, file kind). */
  onFileLines?(path: string, from: number, to: number): void;
  onError(e: unknown): void;
}) {
  const { chatId, tabs, onError, comments } = props;
  const [full, setFull] = useState(false);
  useDrafts();
  const tab = activeTab(tabs);
  const doc = tab?.kind === 'artifact' ? tab.doc : undefined;
  const browserStatus = useBrowserStatus();
  // A quote's jump back to this pane (#368): the tab it names lights the passage once it shows.
  const flashWant = usePaneFlash(() => true);
  const browserTab = tabs.find((t) => t.kind === 'browser')?.tab;
  const driving = useDriving(browserTab);
  // Master's click refused while the agent acts (#298 §3.1): the pane's strip says so for a moment.
  const [blockedAt, setBlockedAt] = useState(0);
  useEffect(() => props.stream.listen('browser:' + chatId, (e) => e.type === 'browser' && e.blocked && setBlockedAt(Date.now())), [props.stream, chatId]);
  // The pane's width: under 520 px the browser's bar uses short labels (mockup).
  const [narrow, setNarrow] = useState(false);
  // Comment mode (#304): on for the open tab; a pick opens the box, Add puts the comment in the composer.
  const [commenting, setCommenting] = useState(false);
  const [pending, setPending] = useState<{ pick: PanePick; version: number } | null>(null);
  const aside = useRef<HTMLElement>(null);
  // The file kind's slot in the head row (#346): FilesPane puts its save state and tree toggle there.
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
  // The open file, when it is text (comments are on its lines); images and binaries take none yet.
  const fileText = tab?.kind === 'file' && !!tab.path && fileDrafts.get(chatId, tab.path)?.file.kind === 'text';
  // A page takes comments when it shows (not an empty tab, an error or a blocked host).
  const pageOn = tab?.kind === 'browser' && !!tab.tab.url && !tab.tab.error && !tab.tab.crashed && !!browserStatus?.available;
  const docId = doc?.id ?? (fileText || pageOn ? tabKey(tab!) + (tab?.kind === 'browser' ? tab.tab.url : '') : undefined);
  useEffect(() => {
    const el = aside.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setNarrow(el.getBoundingClientRect().width < 520));
    ro.observe(el);
    return () => ro.disconnect();
  });
  useEffect(() => {
    setCommenting(false);
    setPending(null);
  }, [docId]);
  const stop = () => {
    setPending(null);
    setCommenting(false);
  };
  // C turns comment mode on and off (not while typing), Esc leaves it (#504, commentKey); first, before the chat's own
  // Esc (rewind). Esc while a comment is written is its box's (it drops the comment).
  useEffect(() => {
    if (!docId) return;
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || e.repeat) return;
      const act = commentKey(e.key, { commenting, pending: !!pending });
      if (act === 'off' && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setCommenting(false);
      } else if ((act === 'on' || act === 'off') && e.key !== 'Escape' && !isTyping(e.target) && !document.querySelector('[role=dialog][aria-modal=true]')) {
        e.preventDefault();
        setCommenting(act === 'on');
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [docId, commenting, pending]);
  // Quotes (#368): a text selection in the tab, outside comment mode, gets #367's pill. A frame (an html page, a
  // url's text) reports its own selection and Q; the rest is read here (paneQuote.ts).
  const [frameSel, setFrameSel] = useState<{ source: QuoteSource; rect: Box } | null>(null);
  const [frameQ, setFrameQ] = useState(0);
  useEffect(() => setFrameSel(null), [docId, commenting]);
  // The browser's selection (read by the desktop, #368) comes on the browser's key; its pill is drawn there too.
  const [browserSel, setBrowserSel] = useState<BrowserSelection | null>(null);
  const [quoting, setQuoting] = useState(false);
  useEffect(
    () =>
      props.stream.listen('browser:' + chatId, (e) => {
        if (e.type !== 'browserSel') return;
        if (e.quote) return setFrameQ((n) => n + 1);
        // In this window's px: the view sits in .wb-view, at the page's scale.
        const v = aside.current?.querySelector('.wb-view')?.getBoundingClientRect();
        setBrowserSel(e.sel && v ? { ...e.sel, rect: { ...e.sel.rect, x: e.sel.rect.x + v.left, y: e.sel.rect.y + v.top } } : null);
      }),
    [props.stream, chatId],
  );
  // A click in the app drops a frame's or the page's pill (the selection there is the frame's own).
  const hasOut = !!frameSel || !!browserSel;
  useEffect(() => {
    if (!hasOut) return;
    const down = (e: MouseEvent) => {
      if ((e.target as Element | null)?.closest?.('.qt-pop, .qt-box')) return;
      setFrameSel(null);
      setBrowserSel(null);
    };
    document.addEventListener('mousedown', down, true);
    return () => document.removeEventListener('mousedown', down, true);
  }, [hasOut]);
  // Its pill: drawn by the desktop over the page (an Atlas element would sit under the native view), in the app's
  // colours, where #367's pill goes (above the start of the selection).
  const pillShown = useRef(false);
  const pillAt = browserSel && tab?.kind === 'browser' && !commenting && !quoting ? browserSel.rect : null;
  const pillKey = pillAt ? `${pillAt.x},${pillAt.y}` : '';
  useEffect(() => {
    if (!pillAt) {
      if (pillShown.current) void api.browserPill(chatId, null).catch(onError);
      pillShown.current = false;
      return;
    }
    pillShown.current = true;
    const css = getComputedStyle(document.documentElement);
    const v = (n: string) => css.getPropertyValue(n).trim();
    void api
      .browserPill(chatId, {
        x: Math.max(8, pillAt.x),
        y: Math.max(8, pillAt.y - 42),
        colors: { bg: v('--raised'), border: v('--line-2'), text: v('--text'), accent: v('--accent'), chip: v('--chip'), faint: v('--faint') },
        sans: v('--font'),
        mono: v('--mono'),
      })
      .catch(onError);
  }, [pillKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const unseen = tab?.kind === 'artifact' && !!doc && tab.seenVersion < doc.version;
  const report = props.onShown;
  const shown = useCallback((v: number) => void (doc && report?.(doc, v)), [doc, report]);
  // Pages, diagrams and links have no section marks: showing the new version is seeing it.
  useEffect(() => {
    if (!doc || !unseen || doc.kind === 'markdown') return;
    const t = setTimeout(() => void api.panelSeen(chatId, doc.id).catch(onError), 1500);
    return () => clearTimeout(t);
  }, [chatId, doc, unseen, onError]);
  // The in-page views (markdown, source, the Files editor) are lit here; frames light it themselves (helper).
  const flashKey = flashWant ? flashWant.t : 0;
  useEffect(() => {
    const w = flashWant;
    if (!w || (tab?.kind === 'artifact' && (tab.doc.kind === 'html' || tab.doc.kind === 'url')) || tab?.kind === 'browser') return;
    let tries = 0;
    let frame = 0;
    const look = () => {
      const el = aside.current?.querySelector('[data-qpane]');
      const ok = el && (tab?.kind !== 'artifact' || w.target.kind !== 'doc' || tab.doc.id === w.target.docId);
      if (ok && flashPassage(el.querySelector('.cm-content') ?? el, w.passage)) return void paneFlash.done(w, true);
      if (++tries < 120) frame = requestAnimationFrame(look);
      else paneFlash.done(w, false);
    };
    frame = requestAnimationFrame(look);
    return () => cancelAnimationFrame(frame);
  }, [flashKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // The page in the browser tab: the desktop finds and lights it (#368), once the tab shows that address.
  const pageUrl = tab?.kind === 'browser' ? tab.tab.url : null;
  useEffect(() => {
    const w = flashWant;
    if (!w || w.target.kind !== 'browser' || tab?.kind !== 'browser' || !pageUrl || pageUrl !== w.target.url) return;
    api.browserFlash(chatId, w.passage, w.selector).then(
      (r) => paneFlash.done(w, r.found),
      (e: unknown) => {
        paneFlash.done(w, false);
        onError(e);
      },
    );
  }, [flashKey, pageUrl]); // eslint-disable-line react-hooks/exhaustive-deps
  const phone = props.mode === 'full';
  // The terminal tab closed (its ×, Close the panel, another window): its shell ends now (#506).
  const termAt = tabs.find((t) => t.kind === 'terminal')?.openedAt ?? null;
  const lastTerm = useRef(termAt);
  useEffect(() => {
    if (lastTerm.current && lastTerm.current !== termAt) terminalBridge()?.close(chatId);
    lastTerm.current = termAt;
  }, [termAt, chatId]);
  const mode = phone || full ? 'full' : props.mode;
  const style = props.resize && mode !== 'full' ? { width: props.resize.width } : undefined;
  const liveCard = (t: TaskPaneTab) => props.cards.find((c) => c.id === t.card.id) ?? t.card;
  const items: PaneTabItem[] = tabs.map((t) => paneItem(t, t === tab));
  function paneItem(t: PanelTab, on: boolean): PaneTabItem {
    const base = { key: tabKey(t), kind: t.kind, on, dot: false, unsaved: false };
    if (t.kind === 'browser')
      return {
        ...base,
        icon: <Icon.globe />,
        title: browserTitle(t.tab),
        tip: `${t.tab.agentId ? t.tab.agentId + '’s browser' : 'Your browser'}${t.tab.url ? ' · ' + t.tab.url : ''}`,
        live: driving ? `${t.tab.agentId ?? 'The agent'} is using the browser` : undefined,
        onSelect: () => void api.browserFocus(chatId).catch(onError),
        onClose: () => void api.browserClose(chatId).catch(onError),
      };
    if (t.kind === 'artifact')
      return {
        ...base,
        icon: <KindIcon kind={t.doc.kind} />,
        title: t.doc.title,
        tip: t.doc.path,
        dot: t.seenVersion < t.doc.version,
        onSelect: () => void api.panelFocus(chatId, t.doc.id).catch(onError),
        onClose: () => void api.panelClose(chatId, t.doc.id).catch(onError),
      };
    if (t.kind === 'task') {
      const c = liveCard(t);
      return {
        ...base,
        icon: <StatusIcon status={c.status} title="" />,
        id: cardRef(c),
        title: c.title,
        tip: `${cardRef(c)} ${c.title} · ${STATUS_LABEL[c.status]}`,
        onSelect: () => void api.panelFocusTask(chatId, c.id).catch(onError),
        onClose: () => void api.panelCloseTask(chatId, c.id).catch(onError),
      };
    }
    if (t.kind === 'terminal')
      return {
        ...base,
        icon: <Icon.term />,
        title: 'Terminal',
        tip: props.agentId ? `Your shell in ${props.agentId}’s workspace` : 'Your shell',
        onSelect: () => void api.panelOpenTerminal(chatId).catch(onError),
        onClose: () => void api.panelCloseTerminal(chatId).catch(onError),
      };
    if (t.kind === 'library')
      return {
        ...base,
        icon: <Icon.library />,
        title: 'Library',
        tip: 'The Library: every artifact of this project',
        onSelect: () => void api.panelOpenLibrary(chatId).catch(onError),
        onClose: () => void api.panelCloseLibrary(chatId).catch(onError),
      };
    return {
      ...base,
      icon: t.path ? <FileKindIcon path={t.path} /> : <Icon.folder />,
      title: fileTitle(t.path),
      tip: t.path || `${props.agentId}’s workspace`,
      unsaved: fileDrafts.dirty(chatId, t.path),
      onSelect: () => void api.panelFocusFile(chatId, t.path).catch(onError),
      onClose: () => closeFileTab(chatId, t.path, onError),
    };
  }
  // What the launcher, the empty panel and the phone's « Open » can open (#505), in the mockup's order.
  const launch: Launch = {
    browser: browserStatus?.available
      ? () => void (tabs.some((t) => t.kind === 'browser') ? api.browserFocus(chatId) : api.browserCreate(chatId)).catch(onError)
      : undefined,
    files: props.agentId ? () => void (tabs.some((t) => t.kind === 'file' && t.path === '') ? api.panelFocusFile(chatId, '') : api.panelOpenFile(chatId, '')).catch(onError) : undefined,
    library: () => void api.panelOpenLibrary(chatId).catch(onError),
    // Master's own shell (#506): opened, or switched to (one per chat). Desktop app only, not on a phone's layout.
    terminal: terminalBridge() && !phone ? () => void api.panelOpenTerminal(chatId).catch(onError) : undefined,
    task: (id) => void api.panelOpenTask(chatId, id).catch(onError),
  };
  const [pickKey, setPickKey] = useState({ task: 0, add: 0 });
  const addMenu = (
    <AddMenu chatId={chatId} projectId={props.projectId} agentId={props.agentId} open={tabs} browser={!!browserStatus?.available} openKey={pickKey.add} onError={onError} />
  );
  const launcher = (
    <div className="sd-launch" role="group" aria-label="Open in the panel">
      {launch.browser && (
        <button type="button" className={'sd-btn icon-only' + (tab?.kind === 'browser' ? ' on' : '')} title="Browser" aria-label="Browser" onClick={launch.browser}>
          <Icon.globe />
        </button>
      )}
      {launch.files && (
        <button type="button" className={'sd-btn icon-only' + (tab?.kind === 'file' && tab.path === '' ? ' on' : '')} title="Files" aria-label="Files" onClick={launch.files}>
          <Icon.folder />
        </button>
      )}
      <button type="button" className={'sd-btn icon-only' + (tab?.kind === 'library' ? ' on' : '')} title="Library" aria-label="Library" onClick={launch.library}>
        <Icon.library />
      </button>
      {launch.terminal && (
        <button type="button" className={'sd-btn icon-only' + (tab?.kind === 'terminal' ? ' on' : '')} title="Terminal (desktop app)" aria-label="Terminal (desktop app)" onClick={launch.terminal}>
          <Icon.term />
        </button>
      )}
      <PopButton className="sd-btn icon-only" title="A task…" ariaLabel="A task…" width={380} openKey={pickKey.task} label={<Icon.board />}>
        {(close) => <TaskPick cards={props.cards} projectId={props.projectId} open={tabs} onPick={(id) => (close(), launch.task(id))} />}
      </PopButton>
      {addMenu}
    </div>
  );
  const lead = (phone || props.mode === 'overlay') && (
    <button type="button" className="sd-btn sd-back" title="Back to the chat" onClick={props.onHide}>
      ‹ Back
    </button>
  );
  // Row 1 (#505): the pane's own (tabs, launcher, Full size, ×). On a phone: ‹ Back and the tab menu.
  const end = !phone && (
    <>
      <span className="sd-sep" aria-hidden="true" />
      <button
        type="button"
        className={'sd-btn icon-only' + (full ? ' on' : '')}
        title={full ? 'Back to the side panel' : 'Full size'}
        aria-label={full ? 'Back to the side panel' : 'Full size'}
        aria-pressed={full}
        onClick={() => setFull(!full)}
      >
        {full ? <Icon.shrink /> : <Icon.expand />}
      </button>
      <button
        type="button"
        className="sd-btn icon-only"
        title="Close the panel"
        aria-label="Close the panel"
        onClick={() => closePanel(chatId, tabs, driving, props.onHide, props.onClosed, onError)}
      >
        <Icon.x />
      </button>
    </>
  );
  const row1 = phone ? (
    tab ? (
      <TabPicker items={items} launch={launch} cards={props.cards} projectId={props.projectId} chatId={chatId} agentId={props.agentId} open={tabs} onError={onError} />
    ) : (
      <>
        <span className="sd-none">Nothing open</span>
        {launcher}
      </>
    )
  ) : (
    <>
      {tab ? <PaneTabs items={items} /> : <span className="sd-none">Nothing open</span>}
      {launcher}
      {end}
    </>
  );
  const head = (
    <div className="sd-head">
      {lead}
      {row1}
    </div>
  );
  if (!tab)
    return (
      <aside ref={aside} className={'side-doc ' + mode + (phone ? ' phone' : '')} aria-label="Panel" style={style}>
        {mode !== 'full' && props.resize?.handle}
        <div className="viewer panel">
          {head}
          <EmptyPanel
            phone={phone}
            agentId={props.agentId}
            launch={launch}
            onTask={() => setPickKey((k) => ({ ...k, task: k.task + 1 }))}
            onAdd={() => setPickKey((k) => ({ ...k, add: k.add + 1 }))}
          />
        </div>
      </aside>
    );
  // What a comment is on: the artifact at its version, or the file (#303: its lines).
  const target: CommentTarget | null = doc
    ? { kind: 'doc', docId: doc.id, version: doc.version }
    : fileText && tab.kind === 'file'
      ? { kind: 'file', path: tab.path }
      : pageOn && tab.kind === 'browser'
        ? { kind: 'browser', url: tab.tab.url!, title: tab.tab.title }
        : null;
  const quoteTab: PaneQuoteTab = {
    target,
    title: doc ? doc.title : tab.kind === 'browser' ? browserTitle(tab.tab) : fileTitle(tab.kind === 'file' ? tab.path : ''),
    tab: doc ? doc.kind : tab.kind === 'browser' ? 'browser' : 'file',
    commenting,
  };
  // The page's selection as a quote of this tab (its rect already in this window's px).
  const pageSel = browserSel && target?.kind === 'browser' && !commenting ? { source: paneSource(quoteTab, target, browserSel.text, browserSel.code, { selector: browserSel.selector }), rect: browserSel.rect } : null;
  const flashing = flashWant && target && sameTab(flashWant.target, target) ? flashWant : null;
  const mine = target ? comments.list.filter(isComment).filter((c) => draftKey(c.target) === draftKey(target)) : [];
  const comment: PaneComment = {
    on: commenting && !pending,
    marks: [...mine.map((c) => ({ n: c.n, mark: c.mark })), ...(pending ? [{ n: comments.list.length + 1, mark: pending.pick.mark }] : [])],
    onPick: (pick, version) => setPending({ pick, version }),
    onKey: (k) => {
      const act = commentKey(k, { commenting, pending: !!pending });
      if (act === 'drop') setPending(null);
      else if (act) setCommenting(act === 'on');
    },
    onSel: (s, version) => {
      const on = target?.kind === 'doc' ? { ...target, version } : target;
      setFrameSel(s && on ? { source: paneSource(quoteTab, on, s.text, s.code, { lines: s.lines, selector: s.selector }), rect: s.rect } : null);
    },
    onQuoteKey: () => setFrameQ((n) => n + 1),
    flash: flashing ? { text: flashing.passage, selector: flashing.selector, t: flashing.t } : null,
    onLit: (found) => flashing && paneFlash.done(flashing, found),
  };
  const tools = target && (
    <button
      type="button"
      className={'sd-btn icon-only' + (commenting ? ' on' : '')}
      title={commenting ? 'Leave comment mode (C or Esc)' : 'Comment (C)'}
      aria-label="Comment"
      aria-pressed={commenting}
      onClick={() => (commenting ? stop() : setCommenting(true))}
    >
      <CommentIcon />
    </button>
  );
  const commentUi = target && (
    <>
      <QuoteLayer
        root={aside}
        resolve={paneResolve(quoteTab)}
        comments={comments}
        chips={false}
        outside={{ sel: pageSel ?? frameSel, q: frameQ, ownPill: !!pageSel }}
        onOpen={setQuoting}
      />
      {commenting && !pending && <CommentHint text={hintFor(doc ? doc.kind : tab.kind === 'browser' ? 'browser' : 'file')} waiting={comments.list.length} onDone={stop} />}
      {pending && (
        <CommentBox
          key={JSON.stringify(pending.pick.rect)}
          n={comments.list.length + 1}
          anchor={pending.pick.anchor}
          rect={pending.pick.rect}
          within={aside.current ? boxOf(aside.current.getBoundingClientRect()) : null}
          sheet={phone}
          onCancel={() => setPending(null)}
          onAdd={(text) => {
            const on: CommentTarget = target.kind === 'doc' ? { ...target, version: pending.version } : target;
            const title = doc ? doc.title : tab.kind === 'browser' ? browserTitle(tab.tab) : fileTitle(tab.kind === 'file' ? tab.path : '');
            const kind = doc ? doc.kind : tab.kind === 'browser' ? 'browser' : 'file';
            comments.add({ target: on, anchor: pending.pick.anchor, text, title, kind, mark: pending.pick.mark, thumb: pending.pick.thumb ?? null });
            window.getSelection()?.removeAllRanges();
            setPending(null);
          }}
        />
      )}
    </>
  );
  const shell = (body: ReactNode, cls = '') => (
    <aside ref={aside} className={'side-doc ' + mode + (phone ? ' phone' : '') + cls} aria-label="Panel" style={style}>
      {mode !== 'full' && props.resize?.handle}
      {body}
      {commentUi}
    </aside>
  );
  if (tab.kind === 'task')
    return shell(
      <div className="viewer panel card-view sd-taskview" aria-label={`Task ${cardRef(liveCard(tab))}`}>
        {head}
        {props.renderTask(liveCard(tab))}
      </div>,
    );
  if (tab.kind === 'library')
    return shell(
      <div className="viewer panel">
        {head}
        <LibraryTab chatId={chatId} projectId={props.projectId} open={tabs} cards={props.cards} stream={props.stream} onError={onError} />
      </div>,
    );
  if (tab.kind === 'terminal')
    return shell(
      <div className="viewer panel">
        {head}
        <TerminalPane chatId={chatId} tab={tab} agentId={props.agentId} onError={onError} />
      </div>,
    );
  if (tab.kind === 'browser')
    return shell(
      <div className="viewer panel">
        {head}
        <BrowserPane
          chatId={chatId}
          tab={tab.tab}
          agentId={props.agentId}
          status={browserStatus}
          phone={phone}
          tight={narrow}
          blockedAt={blockedAt}
          comment={pageOn ? comment : undefined}
          commenting={commenting}
          quoting={quoting}
          more={
            <>
              {tools}
              <PopButton className="sd-btn icon-only" title="More" ariaLabel="More" label={<Icon.dots />}>
                {(close) => (
                  <>
                    <div className="pop-info">
                      <span>{tab.tab.agentId ? `${tab.tab.agentId}’s browser: cookies and logins stay with ${tab.tab.agentId} in this project` : 'Your own browser: no agent drives it'}</span>
                      {tab.tab.url && <span className="pop-path">{tab.tab.url}</span>}
                    </div>
                    {tab.tab.url && (
                      <>
                        <div className="pop-sep" />
                        <PopItem
                          icon={<Icon.code />}
                          onClick={() => {
                            close();
                            void navigator.clipboard.writeText(tab.tab.url!).catch(onError);
                          }}
                        >
                          Copy the address
                        </PopItem>
                        <a className="pop-row" role="menuitem" href={tab.tab.url} target="_blank" rel="noreferrer" data-external="1" onClick={close}>
                          <Icon.ext />
                          <span className="pop-t">Open in system browser</span>
                        </a>
                      </>
                    )}
                  </>
                )}
              </PopButton>
            </>
          }
          onError={onError}
        />
      </div>,
    );
  if (tab.kind === 'file')
    return shell(
      <div className="viewer panel">
        {head}
        <div className="sd-bar">
          <span className={'sd-path' + (tab.path ? ' mono' : '')} title={tab.path || undefined}>
            <span>{tab.path || `${props.agentId}’s workspace`}</span>
          </span>
          <span ref={setSlot} className="sd-slot" />
          {tools}
          <PopButton className="sd-btn icon-only" title="More" ariaLabel="More" label={<Icon.dots />}>
            {(close) => (
              <>
                <div className="pop-info">
                  <span>{byline({ openedBy: tab.openedBy, cardTitle: null }, props.userName)}</span>
                  <span className="pop-path">{tab.path || `${props.agentId}’s workspace`}</span>
                </div>
                {tab.path && (
                  <>
                    <div className="pop-sep" />
                    <PopItem
                      icon={<Icon.code />}
                      onClick={() => {
                        close();
                        void navigator.clipboard.writeText(tab.path).catch(onError);
                      }}
                    >
                      Copy the path
                    </PopItem>
                  </>
                )}
              </>
            )}
          </PopButton>
        </div>
        {props.agentId ? (
          <FilesPane
            chatId={chatId}
            tab={tab}
            tabs={tabs.filter((t): t is FileTab => t.kind === 'file')}
            mode={mode}
            agentId={props.agentId}
            comment={fileText ? comment : undefined}
            commenting={commenting}
            slot={slot}
            onLines={props.onFileLines}
            onError={onError}
          />
        ) : (
          <EmptyState inline className="pop-empty" title="This chat has no agent" />
        )}
      </div>,
    );
  if (!doc) return null;
  return shell(
    <ArtifactViewer
      doc={doc}
      mode="panel"
      strip={row1}
      lead={lead}
      want={props.want && props.want.docId === doc.id ? props.want : null}
      onShown={shown}
      tools={tools}
      by={byline({ openedBy: tab.openedBy, cardTitle: null }, props.userName)}
      menu={(close) => (
        <>
          {doc.cardId && tab.cardTitle && (
            <PopItem
              icon={<Icon.board />}
              onClick={() => {
                close();
                void api.panelOpenTask(chatId, doc.cardId!, true).catch(onError);
              }}
            >
              Open the task “{tab.cardTitle}”
            </PopItem>
          )}
          <a className="pop-row" role="menuitem" href={libraryHref(doc.id)} onClick={close}>
            <Icon.library />
            <span className="pop-t">Open in the Library</span>
          </a>
        </>
      )}
      section={tab.section}
      scrollKey={tab.focusedAt}
      seenVersion={tab.seenVersion}
      stream={props.stream}
      comment={comment}
      onSeen={() => void api.panelSeen(chatId, doc.id).catch(onError)}
      onError={onError}
    />,
  );
}

/** What the pane can open (#505): the launcher's icons, the empty panel's big buttons, the phone's « Open ». */
interface Launch {
  /** Absent: no browser here (not the desktop app). */
  browser?: () => void;
  /** Absent: the chat has no agent, so no workspace. */
  files?: () => void;
  library: () => void;
  /** Absent: no terminal here (only the desktop app has one, and never on a phone's layout). */
  terminal?: () => void;
  task: (cardId: string) => void;
}

/** The empty panel (#505): the launcher as big buttons; the icon row stays at the top. */
function EmptyPanel(props: { phone: boolean; agentId: string | null; launch: Launch; onTask(): void; onAdd(): void }) {
  const { launch, agentId } = props;
  return (
    <div className="sd-empty">
      <b>Open something next to the chat</b>
      <div className={'sd-big' + (props.phone ? ' ph' : '')}>
        <BigButton icon={<Icon.board />} title="A task" sub="Running and recent tasks of this project" onClick={props.onTask} />
        <BigButton icon={<Icon.library />} title="Library" sub="Every artifact of this project" onClick={launch.library} />
        {launch.files && <BigButton icon={<Icon.folder />} title="Files" sub={`${agentId}’s workspace`} onClick={launch.files} />}
        {launch.browser && <BigButton icon={<Icon.globe />} title="Browser" sub={agentId ? `The browser you share with ${agentId}` : 'Your own browser'} onClick={launch.browser} />}
        {launch.terminal && <BigButton icon={<Icon.term />} title="Terminal" sub={`Your own shell in ${agentId ? agentId + '’s workspace' : 'your home folder'} · desktop app`} onClick={launch.terminal} />}
        <BigButton icon={<Icon.plus />} title="An artifact or a file" sub="Find one by name" onClick={props.onAdd} />
      </div>
    </div>
  );
}

function BigButton(props: { icon: ReactNode; title: string; sub?: string; onClick(): void }) {
  return (
    <button type="button" className="sd-bigbtn" onClick={props.onClick}>
      {props.icon}
      <span className="t">{props.title}</span>
      {props.sub && <span className="s">{props.sub}</span>}
    </button>
  );
}

/** « A task… » (#505): the project's running tasks, then the recent ones; a task already in a tab says « open ». */
function TaskPick(props: { cards: Card[]; projectId: string; open: PanelTab[]; onPick(cardId: string): void }) {
  const [q, setQ] = useState('');
  const find = useRef<HTMLInputElement>(null);
  // Not autoFocus: the popover is still hidden while PopButton places it, and a hidden field can't take focus.
  useEffect(() => {
    const f = requestAnimationFrame(() => find.current?.focus());
    return () => cancelAnimationFrame(f);
  }, []);
  const list = taskChoices(props.cards, props.projectId, q);
  const open = new Set(props.open.flatMap((t) => (t.kind === 'task' ? [t.card.id] : [])));
  return (
    <>
      <input
        ref={find}
        className="wb-find"
        type="search"
        value={q}
        placeholder="Find a task"
        aria-label="Find a task"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && list[0] && props.onPick(list[0].id)}
      />
      {!q && list.length > 0 && <div className="pop-group">Running and recent</div>}
      {!list.length && <EmptyState inline className="pop-empty" title={q ? 'No task matches' : 'No task in this project yet'} />}
      {list.map((c) => (
        <button key={c.id} type="button" role="menuitem" className="pop-row" title={`${cardRef(c)} ${c.title} · ${STATUS_LABEL[c.status]}`} onClick={() => props.onPick(c.id)}>
          <StatusIcon status={c.status} title="" />
          <span className="pop-id">{cardRef(c)}</span>
          <span className="pop-t">{c.title}</span>
          {open.has(c.id) ? <span className="pop-sub">open</span> : c.assignee && <AgentFace id={c.assignee} />}
        </button>
      ))}
    </>
  );
}

/**
 * The Library as a tab (#505): row 2 holds its find field and folder filter; the rows are the Library's (type, title,
 * folder, version, author), « open » on an artifact that already has a tab. A row opens its artifact in a new tab
 * right after this one; its #N opens the task the same way.
 */
function LibraryTab(props: { chatId: string; projectId: string; open: PanelTab[]; cards: Card[]; stream: MessageStream; onError(e: unknown): void }) {
  const { chatId, onError } = props;
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const folders = useFolders(props.stream, onError).filter((f) => f.projectId === props.projectId);
  const [q, setQ] = useState('');
  const [folder, setFolder] = useState('all');
  useEffect(() => {
    let live = true;
    const load = () => api.documents().then((d) => live && setDocs(d), onError);
    void load();
    const off = props.stream.listen('docs', (e) => (e.type === 'doc' || e.type === 'docDeleted') && void load());
    return () => {
      live = false;
      off();
    };
  }, [props.stream, onError]);
  const rows = docs ? libraryRows(docs, props.projectId, folder, q) : [];
  const open = new Set(props.open.flatMap((t) => (t.kind === 'artifact' ? [t.doc.id] : [])));
  const folderLabelOf = (id: string) => (id === 'all' ? 'All folders' : id === 'unfiled' ? 'Unfiled' : (folders.find((f) => f.id === id)?.name ?? 'Unfiled'));
  return (
    <>
      <div className="sd-bar">
        <input className="wb-find sd-find" type="search" value={q} placeholder="Find an artifact" aria-label="Find an artifact" onChange={(e) => setQ(e.target.value)} />
        <PopButton
          className="sd-btn sd-fold"
          title="Folder"
          ariaLabel={`Folder: ${folderLabelOf(folder)}`}
          width={220}
          label={
            <>
              {folderLabelOf(folder)}
              <Icon.chevDown />
            </>
          }
        >
          {(close) =>
            ['all', ...folders.map((f) => f.id), 'unfiled'].map((id) => (
              <PopItem key={id} sub={id === folder ? '✓' : undefined} onClick={() => (close(), setFolder(id))}>
                {folderLabelOf(id)}
              </PopItem>
            ))
          }
        </PopButton>
      </div>
      <div className="lib-list sd-lib">
        {!docs && <p className="pop-note">Loading…</p>}
        {docs && !rows.length && <EmptyState inline className="pop-empty" title={q ? 'No artifact matches' : 'No artifact here yet'} />}
        {rows.map((d) => {
          const c = d.cardId ? props.cards.find((x) => x.id === d.cardId) : undefined;
          return (
            <div key={d.id} className="lib-row">
              <button type="button" className="lib-main" title={d.path} onClick={() => void api.panelOpen(chatId, d.id, null, true).catch(onError)}>
                <span className={'ty ' + d.kind}>
                  <KindIcon kind={d.kind} />
                  <span>{TYPE_LABEL[d.kind]}</span>
                </span>
                <span className="lib-t">{d.title}</span>
              </button>
              <span className="lib-m">
                {open.has(d.id) && <span className="lib-open">open</span>}
                {c && (
                  <button type="button" className="lib-num" title={`${c.title} · open the task`} onClick={() => void api.panelOpenTask(chatId, c.id, true).catch(onError)}>
                    {cardRef(c)}
                  </button>
                )}
                <span className="lib-fold" title="Folder">
                  {folderName(folders, d.folderId)}
                </span>
                <span className="lib-ver" title={`Version ${d.version}`}>
                  v{d.version}
                </span>
                <AgentFace id={d.agentId} title={'@' + d.agentId} />
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}

/**
 * × of the panel: every tab closes; unsaved files ask first. The browser closes too, unless the agent is driving it
 * (#306): then the pane only hides, and its button carries a dot while the agent works.
 */
function closePanel(chatId: string, tabs: PanelTab[], driving: boolean, hide: () => void, closed: () => void, onError: (e: unknown) => void) {
  const dirty = tabs.filter((t): t is FileTab => t.kind === 'file' && fileDrafts.dirty(chatId, t.path));
  if (dirty.length && !confirm(`${dirty.map((t) => fileTitle(t.path)).join(', ')} ${dirty.length === 1 ? 'has' : 'have'} unsaved changes. Close the panel and lose them?`)) return;
  for (const t of tabs) if (t.kind === 'file') fileDrafts.drop(chatId, t.path);
  closed();
  if (tabs.some((t) => t.kind !== 'browser')) void api.panelClose(chatId, null).catch(onError);
  if (!tabs.some((t) => t.kind === 'browser')) return;
  if (driving) hide();
  else void api.browserClose(chatId).catch(onError);
}

/** One tab of the workbench (#302), whatever its kind: artifacts today; files and pages come with 2/5 and 5/5. */
export interface PaneTabItem {
  key: string;
  kind: PaneKind;
  icon: ReactNode;
  /** A task's « #N » (#505): before the title, never cut. */
  id?: string;
  title: string;
  /** A file's folder (#346): shown faint after the name on the active tab, cut from the left. */
  dir?: string;
  /** Tooltip: the artifact's path (a file's path, a page's address). */
  tip: string;
  on: boolean;
  /** « Changed since you looked ». */
  dot: boolean;
  /** A file with unsaved edits (#303): a dot in place of ×; closing asks first. */
  unsaved: boolean;
  /** The browser while the agent drives it (#306): a live dot, this is its tooltip. */
  live?: string;
  onSelect(): void;
  onClose(): void;
}

/** The head row's tabs (#302, mockup « the right pane as a workbench »): one strip, every kind, the active one kept in view. */
function PaneTabs({ items }: { items: PaneTabItem[] }) {
  const strip = useRef<HTMLDivElement>(null);
  // Below the tabs' minimum the strip scrolls (#505): it fades at its end and « N ▾ » lists every tab.
  const [over, setOver] = useState(false);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const look = () => setOver(el.scrollWidth > el.clientWidth + 1);
    look();
    const ro = new ResizeObserver(look);
    ro.observe(el);
    return () => ro.disconnect();
  }, [items.length]);
  const on = items.find((i) => i.on)?.key;
  // A block body: recent Chrome returns a Promise from scrollIntoView, and React would call it as the cleanup.
  useEffect(() => {
    strip.current?.querySelector('.sd-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [on, items.length]);
  // The strip narrows when the file kind's slot fills once the file loads (#346: save state, tree toggle): keep the
  // active tab in view then too.
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const t = el.querySelector('.sd-tab.on')?.getBoundingClientRect();
      if (!t) return;
      const box = el.getBoundingClientRect();
      if (t.right > box.right) el.scrollLeft += Math.min(t.right - box.right, t.left - box.left);
      else if (t.left < box.left) el.scrollLeft -= box.left - t.left;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <>
    <div ref={strip} className="sd-tabs" role="tablist" aria-label="Panel tabs">
      {items.map((t) => (
        <div key={t.key} className={'sd-tab' + (t.on ? ' on' : '')} data-kind={t.kind}>
          <button role="tab" aria-selected={t.on} title={t.tip} onClick={() => !t.on && t.onSelect()}>
            {t.icon}
            {t.id && <span className="sd-tab-id">{t.id}</span>}
            <span className="sd-tab-t">{t.title}</span>
            {t.on && t.dir && (
              <span className="sd-tab-dir">
                <bdi>{t.dir}</bdi>
              </span>
            )}
            {t.dot && <span className="sd-dot" title="Changed since you looked" />}
            {t.live && <span className="live-fly" role="img" title={t.live} aria-label={t.live}><i /><i /><i /><i /></span>}
          </button>
          <button className={'sd-tab-x' + (t.unsaved ? ' unsaved' : '')} aria-label={`Close ${t.title}${t.unsaved ? ' (unsaved changes)' : ''}`} title={t.unsaved ? 'Unsaved changes' : undefined} onClick={t.onClose}>
            {t.unsaved ? <span className="wb-udot" aria-hidden="true" /> : '×'}
          </button>
        </div>
      ))}
    </div>
    {over && (
      <PopButton
        className="sd-all"
        title="Every tab"
        ariaLabel={`${items.length} tabs: every tab`}
        width={340}
        label={
          <>
            {items.length}
            <Icon.chevDown />
          </>
        }
      >
        {(close) => <TabRows items={items} on={items.find((i) => i.on)} close={close} />}
      </PopButton>
    )}
    </>
  );
}

/** The rows of every tab (the phone's tab menu, « N ▾ »): a click switches, × closes. */
function TabRows({ items, on, close }: { items: PaneTabItem[]; on: PaneTabItem | undefined; close(): void }) {
  return items.map((t) => (
    <div key={t.key} className={'wb-pick' + (t === on ? ' on' : '')} data-kind={t.kind}>
      <button
        type="button"
        role="menuitemradio"
        aria-checked={t === on}
        className="wb-pick-t"
        title={t.tip}
        onClick={() => {
          close();
          if (t !== on) t.onSelect();
        }}
      >
        {t.icon}
        <span className="pop-t">{t.id ? `${t.id} ${t.title}` : t.title}</span>
        {t.dot && <span className="sd-dot" title="Changed since you looked" />}
        {t.live && <span className="live-fly" role="img" title={t.live} aria-label={t.live}><i /><i /><i /><i /></span>}
      </button>
      <button type="button" className={'sd-tab-x' + (t.unsaved ? ' unsaved' : '')} aria-label={`Close ${t.title}${t.unsaved ? ' (unsaved changes)' : ''}`} onClick={t.onClose}>
        {t.unsaved ? <span className="wb-udot" aria-hidden="true" /> : '×'}
      </button>
    </div>
  ));
}

/**
 * On a phone (#302): the active tab's title and « · N tabs »; a menu lists every tab, each with its ×, then « Open »
 * (#505): the launcher as buttons. « A task » and « Artifact or file » show their picker in the same menu.
 */
function TabPicker(props: { items: PaneTabItem[]; launch: Launch; cards: Card[]; projectId: string; chatId: string; agentId: string | null; open: PanelTab[]; onError(e: unknown): void }) {
  const { items, launch } = props;
  const [view, setView] = useState<'tabs' | 'task' | 'add'>('tabs');
  const on = items.find((i) => i.on) ?? items.at(-1);
  if (!on) return null;
  const go = (close: () => void, f: () => void) => () => (close(), f());
  return (
    <PopButton
      className="wb-tabsel"
      title="Switch tab"
      ariaLabel={`${on.title}, ${items.length} ${items.length === 1 ? 'tab' : 'tabs'}: switch tab`}
      width={340}
      label={
        <>
          {on.icon}
          <span className="t">{on.id ? `${on.id} ${on.title}` : on.title}</span>
          <span className="n">
            · {items.length} {items.length === 1 ? 'tab' : 'tabs'}
          </span>
          <Icon.chevDown />
        </>
      }
    >
      {(close0) => {
        const close = () => (close0(), setView('tabs'));
        if (view === 'task') return <TaskPick cards={props.cards} projectId={props.projectId} open={props.open} onPick={(id) => (close(), launch.task(id))} />;
        if (view === 'add')
          return (
            <>
              {props.agentId && (
                <>
                  <PopItem icon={<FileIcon.file />} onClick={go(close, () => openFiles(props.chatId, props.open, props.onError))}>
                    A file of {props.agentId}’s workspace
                  </PopItem>
                  <div className="pop-sep" />
                </>
              )}
              <ArtifactPick chatId={props.chatId} projectId={props.projectId} open={props.open} onDone={close} onError={props.onError} />
            </>
          );
        return (
          <>
            <TabRows items={items} on={on} close={close} />
            <div className="pop-sep" />
            <div className="pop-group">Open</div>
            <div className="sd-big ph">
              <BigButton icon={<Icon.board />} title="A task" onClick={() => setView('task')} />
              <BigButton icon={<Icon.library />} title="Library" onClick={go(close, launch.library)} />
              {launch.files && <BigButton icon={<Icon.folder />} title="Files" onClick={go(close, launch.files)} />}
              {launch.browser && <BigButton icon={<Icon.globe />} title="Browser" onClick={go(close, launch.browser)} />}
              <BigButton icon={<Icon.plus />} title="Artifact or file" onClick={() => setView('add')} />
            </div>
          </>
        );
      }}
    </PopButton>
  );
}

/**
 * + in the head row (#302, #303): open something in a new tab. First the agent's files (⌘P), then the project's
 * artifacts (a filter, latest first); a page joins with the workbench's 5/5.
 */
function AddMenu(props: { chatId: string; projectId: string; agentId: string | null; open: PanelTab[]; browser: boolean; openKey?: number; onError(e: unknown): void }) {
  const { chatId, agentId, onError } = props;
  const what = [props.browser && 'a page', agentId && 'a file (⌘P)', 'an artifact'].filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' or $1');
  return (
    <PopButton className="sd-btn icon-only wb-add" title={'Open ' + what} ariaLabel="Open" width={320} openKey={props.openKey} label={<Icon.plus />}>
      {(close) => (
        <>
          {props.browser && (
            <PopItem
              icon={<Icon.globe />}
              sub={props.open.some((t) => t.kind === 'browser') ? 'open' : undefined}
              onClick={() => {
                close();
                // One browser per chat (#298): an open one is shown, else a new one with its address bar focused.
                void (props.open.some((t) => t.kind === 'browser') ? api.browserFocus(chatId) : api.browserCreate(chatId)).catch(onError);
              }}
            >
              A page{agentId ? ` in ${agentId}’s browser` : ''}
            </PopItem>
          )}
          {agentId && (
            <>
              <PopItem
                icon={<FileIcon.file />}
                sub="⌘P"
                onClick={() => {
                  close();
                  openFiles(chatId, props.open, onError);
                }}
              >
                A file of {agentId}’s workspace
              </PopItem>
              <div className="pop-sep" />
            </>
          )}
          <ArtifactPick {...props} onDone={close} />
        </>
      )}
    </PopButton>
  );
}

/** The workspace tab (the tree, its filter focused): an open file tab shows its tree, else the « Files » tab. */
export function openFiles(chatId: string, open: PanelTab[], onError: (e: unknown) => void) {
  const shown = activeTab(open);
  if (shown?.kind === 'file') return void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', metaKey: true }));
  const ws = open.find((t) => t.kind === 'file' && t.path === '');
  void (ws ? api.panelFocusFile(chatId, '') : api.panelOpenFile(chatId, '')).catch(onError);
}

function ArtifactPick(props: { chatId: string; projectId: string; open: PanelTab[]; onDone(): void; onError(e: unknown): void }) {
  const { onError } = props;
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [q, setQ] = useState('');
  const find = useRef<HTMLInputElement>(null);
  // Not autoFocus: the popover is still hidden while PopButton places it, and a hidden field can't take focus.
  useEffect(() => {
    const f = requestAnimationFrame(() => find.current?.focus());
    return () => cancelAnimationFrame(f);
  }, []);
  useEffect(() => {
    let live = true;
    api.documents().then((d) => live && setDocs(d), onError);
    return () => {
      live = false;
    };
  }, [onError]);
  const list = docs ? artifactChoices(docs, props.projectId, new Set(props.open.flatMap((t) => (t.kind === 'artifact' ? [t.doc.id] : []))), q) : [];
  const pick = (d: Doc) => {
    props.onDone();
    void api.panelOpen(props.chatId, d.id).catch(onError);
  };
  return (
    <>
      <input
        ref={find}
        className="wb-find"
        type="search"
        value={q}
        placeholder="Find an artifact"
        aria-label="Find an artifact"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && list[0] && pick(list[0])}
      />
      {!docs && <span className="pop-note">Loading…</span>}
      {docs && !list.length && <EmptyState inline className="pop-empty" title={q ? 'No artifact matches' : 'Every artifact of this project is open'} />}
      {list.map((d) => (
        <PopItem key={d.id} icon={<KindIcon kind={d.kind} />} sub={KIND_WORD[d.kind]} onClick={() => pick(d)}>
          {d.title}
        </PopItem>
      ))}
    </>
  );
}

/**
 * The documents attached to a card (task panel, inbox item): a list; picking one shows it below in the shared
 * viewer, the card's other documents as tabs. « Open in panel » (when given) shows it beside the card's chat.
 */
export function CardDocs({ cardId, stream, onOpenInPanel, onShow, onError }: {
  cardId: string;
  stream: MessageStream;
  onOpenInPanel?(doc: Doc): void;
  /** A task's view (#192): a row opens the document there (over the task in its panel, or the chat's documents panel), not inline below. */
  onShow?(doc: Doc): void;
  onOpenCard?(id: string): void;
  onError(e: unknown): void;
}) {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    const load = () => api.documents(cardId).then(setDocs, onError);
    void load();
    return stream.listen('docs', (e) => {
      if (e.type === 'doc' ? e.doc.cardId === cardId : e.type === 'docDeleted') void load();
    });
  }, [cardId, stream, onError]);
  if (!docs.length) return null;
  const doc = docs.find((d) => d.id === shown) ?? null;
  return (
    <>
      <h3 className="cm-h">Artifacts</h3>
      <div className="cm-docs">
        {docs.map((d) => (
          <button
            key={d.id}
            className={'cm-doc' + (d.id === shown ? ' on' : '')}
            aria-expanded={onShow ? undefined : d.id === shown}
            onClick={() => (onShow ? onShow(d) : setShown(d.id === shown ? null : d.id))}
          >
            <span className="cm-doc-icon">
              <KindIcon kind={d.kind} />
            </span>
            <span className="cm-doc-title">{d.title}</span>
            <span className="cm-doc-meta">
              {KIND_WORD[d.kind]} · v{d.version}
            </span>
            <span className="cm-doc-open">{onShow ? 'Open' : d.id === shown ? 'hide' : 'show ↓'}</span>
          </button>
        ))}
      </div>
      {doc && (
        <ArtifactViewer
          doc={doc}
          mode="inline"
          tabs={docs.length > 1 ? docs.map((d) => ({ doc: d })) : undefined}
          onTab={(d) => setShown(d.id)}
          menu={(close) => (
            <>
              {onOpenInPanel && (
                <PopItem
                  icon={<Icon.panel />}
                  onClick={() => {
                    close();
                    onOpenInPanel(doc);
                  }}
                >
                  Show it beside the task's chat
                </PopItem>
              )}
              <a className="pop-row" role="menuitem" href={libraryHref(doc.id)} onClick={close}>
                <Icon.library />
                <span className="pop-t">Open in the Library</span>
              </a>
            </>
          )}
          end={
            <button type="button" className="sd-btn icon-only" title="Hide" aria-label="Hide the artifact" onClick={() => setShown(null)}>
              <Icon.x />
            </button>
          }
          stream={stream}
          onError={onError}
        />
      )}
    </>
  );
}

/** A document to read from a task (#192): a chip in its thread (its version and section) or a row of its Artifacts. */
export interface DocToRead {
  docId: string;
  version: number | null;
  section: string | null;
  /** A new key opens it again (same chip clicked twice). */
  key: string;
}

/**
 * A document read from the task panel (#192): the shared viewer filling the panel, over the task (which stays as it
 * was: scroll, draft). « ‹ Task » or Esc goes back. The chip's version and section are shown; the task's other
 * documents are not tabs here, its Artifacts list is one click away.
 */
export function TaskDocReader(props: { read: DocToRead; stream: MessageStream; onOpenInPanel?(doc: Doc): void; onBack(): void; onError(e: unknown): void }) {
  const { read, stream, onBack, onError } = props;
  const [doc, setDoc] = useState<Doc | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    api.document(read.docId).then((c) => live && setDoc(c.doc), onError);
    const off = stream.listen('docs', (e) => {
      if (e.type === 'doc' && e.doc.id === read.docId) setDoc(e.doc);
      if (e.type === 'docDeleted' && e.id === read.docId) onBack(); // deleted (#242): back to the task
    });
    return () => {
      live = false;
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read.docId, stream, onError]);
  // Focus stays inside (Esc comes here): on ‹ Task once open and loaded; a click in the text focuses the reader itself.
  const loaded = doc !== null;
  useEffect(() => back.current?.focus({ preventScroll: true }), [read.key, loaded]);
  return (
    <div
      className="cm-reader"
      role="region"
      aria-label="Artifact"
      tabIndex={-1}
      onKeyDown={(e) => {
        // Esc goes back to the task (a menu inside closes first); the panel's own Esc sees it handled.
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onBack();
      }}
    >
      {doc ? (
        <ArtifactViewer
          doc={doc}
          mode="panel"
          lead={
            <button ref={back} type="button" className="sd-btn sd-back" title="Back to the task (Esc)" onClick={onBack}>
              ‹ Task
            </button>
          }
          want={read.version === null ? null : { version: read.version, key: read.key }}
          section={read.section}
          scrollKey={read.key}
          menu={(close) => (
            <>
              {props.onOpenInPanel && (
                <PopItem
                  icon={<Icon.panel />}
                  onClick={() => {
                    close();
                    props.onOpenInPanel!(doc);
                  }}
                >
                  Show it beside the task's chat
                </PopItem>
              )}
              <a className="pop-row" role="menuitem" href={libraryHref(doc.id)} onClick={close}>
                <Icon.library />
                <span className="pop-t">Open in the Library</span>
              </a>
            </>
          )}
          stream={stream}
          onError={onError}
        />
      ) : (
        <div className="sd-head">
          <button ref={back} type="button" className="sd-btn sd-back" title="Back to the task (Esc)" onClick={onBack}>
            ‹ Task
          </button>
          <span className="cm-faint">Loading…</span>
        </div>
      )}
    </div>
  );
}
