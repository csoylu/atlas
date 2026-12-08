import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePanelResize } from './PanelResizer.tsx';
import { paneLine, type Agent, type Card, type Doc, type Model, type PaneSees } from '@atlas/shared';
import { CardView } from './CardView.tsx';
import { api, ApiError } from './api.ts';
import { CardPanel } from './CardPanel.tsx';
import type { MessageStream } from './useMessages.ts';
import { FileLinkContext, type FileLinks } from './FileRefs.tsx';
import { DocPanel, usePanelMode, usePanelTabs } from './DocPanel.tsx';
import { activeTab } from './docPanel.ts';
import { useComments } from './comments.ts';
import { useBrowserStatus, useDriving } from './BrowserPane.tsx';
import { paneFlash } from './quoteFlash.ts';
import type { OpenPane } from './useQuoteSurface.ts';
import { linkTarget } from '@atlas/shared';
import { EmptyState } from './Kit.tsx';

export const LAST_AGENT = 'atlas.chat.agent';
/** Window event: show / hide the documents panel of the chat on screen (⌘⇧\, the palette). */
export const TOGGLE_PANEL = 'atlas:toggle-panel';

/**
 * Direct chats (v3): each agent has one main chat (#/chat/<agentId> opens it, created on first use); older chats are
 * History (#/chat/<cardId>, still open to continue). #/chat/new opens the main chat of the agent last talked to.
 */
export function ChatView(props: {
  agents: Agent[];
  chats: Card[];
  /** The chat history has loaded (until then an unknown chat id is "loading", not "gone"). */
  loaded: boolean;
  /** Card id of a chat, an agent id (its main chat), or null / 'new'. */
  target: string | null;
  stream: MessageStream;
  cards: Card[];
  /** Agents whose model runs on the user's ChatGPT plan. */
  planAgents: Set<string>;
  models: Model[];
  userName: string | null;
  onOpenChat(cardId: string | null): void;
  /** Open an agent's main chat (App: creates it if needed, refreshes the agents, navigates). */
  onOpenMain(agentId: string): void;
  onOpenCard(id: string): void;
  /** The task open in the side panel (`?card=` in the route, #222), and closing it. */
  openCard: Card | null;
  onCloseCard(): void;
  onError(e: unknown): void;
}) {
  const { agents, onError } = props;
  const chat = props.chats.find((c) => c.id === props.target);
  if (!agents.length) return <EmptyState className="chat-empty" title="No agent yet" action={<a className="btn" href="#/settings/agents">Add an agent</a>} />;
  if (chat) return <ChatWithPanel key={chat.id} {...props} chat={chat} />;
  if (props.target?.startsWith('c_') && !props.loaded) return <div className="chat-pane loading" />;
  const enabled = agents.filter((a) => a.enabled);
  const last = localStorage.getItem(LAST_AGENT);
  const agentId = agents.some((a) => a.id === props.target) ? props.target! : (enabled.find((a) => a.id === last) ?? enabled[0] ?? agents[0])!.id;
  return <OpenMain key={agentId} agentId={agentId} onOpenMain={props.onOpenMain} />;
}

/** Resolves #/chat/<agent> or #/chat/new to the agent's main chat. */
function OpenMain({ agentId, onOpenMain }: { agentId: string; onOpenMain(agentId: string): void }) {
  useEffect(() => onOpenMain(agentId), [agentId, onOpenMain]);
  return <div className="chat-pane loading" />;
}

/**
 * A direct chat and its side panel (documents the agent opened, design §16): side by side above 960px, an overlay
 * below, full screen on phones. Comment mode on the panel (#304) puts numbered chips in the composer.
 */
function ChatWithPanel(props: Parameters<typeof ChatView>[0] & { chat: Card }) {
  const { chat, stream, onError } = props;
  const tabs = usePanelTabs(chat.id, stream, onError);
  const mode = usePanelMode();
  const viewRef = useRef<HTMLDivElement>(null);
  const resize = usePanelResize(viewRef, mode);
  const comments = useComments(chat.id);
  const [hidden, setHidden] = useState(false);
  const [want, setWant] = useState<{ docId: string; version: number; key: string } | null>(null);
  // « New » (#338): above the first message after what Master had seen when an unread reply was here (on opening, or
  // arriving while Atlas was in the background); it stays until Master leaves the chat (this component is keyed by it).
  const [newAfter, setNewAfter] = useState<number | null>(chat.unread ? chat.readSeq : null);
  useEffect(() => {
    if (chat.unread) setNewAfter((n) => n ?? chat.readSeq);
  }, [chat.unread, chat.readSeq]);
  // An agent opening or focusing a tab shows the panel again.
  const lastFocus = tabs.reduce((m, t) => (t.focusedAt > m ? t.focusedAt : m), '');
  useEffect(() => setHidden(false), [lastFocus]);
  // A task opened in a chat (#505: `?card=` in the route, a #N link, the palette) becomes a tab of its pane; the
  // route drops `?card=` again. The Board and the Inbox keep their task panel.
  const asked = props.openCard && props.openCard.board !== 'direct' ? props.openCard.id : undefined;
  const closeThread = props.onCloseCard;
  useEffect(() => {
    if (!asked) return;
    api.panelOpenTask(chat.id, asked).then(() => setHidden(false), onError);
    closeThread();
  }, [asked, chat.id, closeThread, onError]);
  const openCard = useCallback((id: string) => void api.panelOpenTask(chat.id, id).then(() => setHidden(false), onError), [chat.id, onError]);
  // The panel open with no tab (#505): from the chat's header, or once its last tab closed; × closes it.
  const [bare, setBare] = useState(false);
  useEffect(() => {
    if (tabs.length && !hidden) setBare(true);
  }, [tabs.length, hidden]);
  const show = (tabs.length > 0 || bare) && !hidden;
  // « What the agent sees » (#305): the tab open in the pane (or the task beside the chat), sent with Master's message;
  // the engine also hears it at each change, for a voice message (no composer). Closed, or hidden beside the chat: nothing.
  const [shown, setShown] = useState<{ doc: Doc; version: number } | null>(null);
  const onShown = useCallback((doc: Doc, version: number) => setShown((s) => (s?.doc === doc && s.version === version ? s : { doc, version })), []);
  const [lines, setLines] = useState<{ path: string; from: number; to: number } | null>(null);
  const onFileLines = useCallback((path: string, from: number, to: number) => setLines((l) => (l?.path === path && l.from === from && l.to === to ? l : { path, from, to })), []);
  // Beside the chat: on screen. Overlay or phone: the pane covers the chat, so « Back » to write keeps it open (the
  // mockup's phone composer shows the eye); closing its last tab closes it.
  const active = show || (hidden && mode !== 'side') ? activeTab(tabs) : undefined;
  const thread = active?.kind === 'task' ? (props.cards.find((c) => c.id === active.card.id) ?? active.card) : undefined;
  const sees: PaneSees | null = thread
    ? thread.number != null
      ? { kind: 'task', number: thread.number, title: thread.title }
      : null
    : active?.kind === 'artifact'
      ? {
          kind: 'artifact',
          docId: active.doc.id,
          title: active.doc.title,
          agentId: active.doc.agentId,
          path: active.doc.path,
          version: shown?.doc.id === active.doc.id ? shown.version : active.doc.version,
        }
      : active?.kind === 'file' && active.path
        ? // A file (#303): its lines on screen; until the editor reports them, the line it was opened at.
          { kind: 'file', path: active.path, ...(lines?.path === active.path ? { from: lines.from, to: lines.to } : { from: active.line ?? 1, to: active.line ?? 1 }) }
        : active?.kind === 'browser' && active.tab.url
          ? // The chat's browser (#306): the page's address and title.
            { kind: 'browser', url: active.tab.url, title: active.tab.title }
          : null; // the workspace tab (the tree alone), an empty browser tab: nothing to name
  const seesKey = sees ? paneLine(sees) : '';
  useEffect(() => {
    const t = setTimeout(() => void api.reportPane(chat.id, sees).catch(onError), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id, seesKey]);
  // ⌘\ (App) and the palette toggle the panel of the chat on screen.
  // With no tab, it opens the empty panel (#505).
  useEffect(() => {
    const toggle = () => {
      if (!show) setBare(true);
      setHidden(show);
    };
    window.addEventListener(TOGGLE_PANEL, toggle);
    return () => window.removeEventListener(TOGGLE_PANEL, toggle);
  }, [show]);
  // File paths in the chat's messages open in the pane's Files (#303).
  const agentId = chat.assignee;
  const fileLinks = useMemo<FileLinks | null>(
    () => (agentId ? { chatId: chat.id, agentId, open: (path, line) => void api.panelOpenFile(chat.id, path, line).then(() => setHidden(false), onError) } : null),
    [chat.id, agentId, onError],
  );
  // The same, from inside a task tab (#505): next to it.
  const tabFileLinks = useMemo<FileLinks | null>(
    () => (agentId ? { chatId: chat.id, agentId, open: (path, line) => void api.panelOpenFile(chat.id, path, line, true).catch(onError) } : null),
    [chat.id, agentId, onError],
  );
  // Links clicked in this chat (messages, the task beside it) open in its browser (#298 §3.2), in the desktop app.
  const browserTab = tabs.find((t) => t.kind === 'browser')?.tab;
  const driving = useDriving(browserTab);
  // A quote's jump back to a pane passage (#368): its tab opens (the artifact at the quoted version, the file at its
  // line, the page), then the tab's view lights the passage.
  const openPane: OpenPane = useCallback(
    (target, at) => {
      const shown = () => {
        setHidden(false);
        paneFlash.ask({ target, ...at });
      };
      const open =
        target.kind === 'doc'
          ? api.panelOpen(chat.id, target.docId, null).then(() => setWant({ docId: target.docId, version: target.version, key: String(Date.now()) }))
          : target.kind === 'file'
            ? api.panelOpenFile(chat.id, target.path, at.lines?.[0] ?? null)
            : browserTab?.url === target.url
              ? api.browserFocus(chat.id)
              : api.browserOpen(chat.id, target.url, 'link');
      void open.then(shown, onError);
    },
    [chat.id, browserTab?.url, onError],
  );
  const status = useBrowserStatus();
  const onLink = useCallback(
    (e: React.MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = (e.target as Element).closest?.('a[href]') as HTMLAnchorElement | null;
      // An artifact's own links: its page handles them. A task tab's links (#505) are handled here, opening next to it.
      if (!a || a.dataset.external || (a.closest('.side-doc') && !a.closest('.sd-taskview'))) return;
      const after = !!a.closest('.sd-taskview');
      const where = linkTarget(a.href, { meta: e.metaKey || e.ctrlKey, appOrigin: location.origin });
      if (where === 'file') {
        // A file Atlas serves (#339): in the panel, never in place of the app. One the panel can't show (another
        // workspace, a folder) opens outside: a new tab, the system browser in the desktop app.
        e.preventDefault();
        const href = a.href;
        void api.panelOpenLink(chat.id, href, after).then(
          () => setHidden(false),
          (err: unknown) => (err instanceof ApiError && (err.status === 404 || err.status === 409) ? void window.open(href, '_blank', 'noopener') : onError(err)),
        );
        return;
      }
      if (!status?.available || where !== 'pane') return;
      e.preventDefault();
      void api.browserOpen(chat.id, a.href, 'link').then(() => {
        setHidden(false);
      }, onError);
    },
    [status, chat.id, onError],
  );
  return (
    <div ref={viewRef} className={'chat-view' + (show ? ' with-doc ' + mode : '')} onClickCapture={onLink}>
      <FileLinkContext.Provider value={fileLinks}>
        <CardPanel
          plan={chat.modelId ? props.models.find((m) => m.id === chat.modelId)?.provider === 'chatgpt' : props.planAgents.has(chat.assignee ?? '')}
          models={props.models}
          card={chat}
          parent={chat.parentChat ? props.chats.find((c) => c.id === chat.parentChat) : undefined}
          onOpen={openCard}
          agents={props.agents}
          stream={stream}
          onClose={() => props.onOpenChat(null)}
          onError={onError}
          userName={props.userName}
          cards={props.cards}
          sees={sees}
          comments={comments}
          newAfter={newAfter}
          hiddenDocs={hidden ? tabs.length : 0}
          hiddenLive={hidden && driving ? `${browserTab?.agentId ?? 'The agent'} is using the browser` : undefined}
          onOpenPane={openPane}
          onShowDocs={() => setHidden(false)}
          onOpenPanel={!show && !tabs.length ? () => (setBare(true), setHidden(false)) : undefined}
          onHideDocs={show ? () => setHidden(true) : undefined}
          onOpenRef={(r) => {
            // A chat card opens its own version (an older card shows the version it was posted with).
            api.panelOpen(chat.id, r.docId, r.section).then(() => {
              setWant({ docId: r.docId, version: r.version, key: String(Date.now()) });
              setHidden(false);
            }, onError);
          }}
        />
      </FileLinkContext.Provider>
      {show && (
        <DocPanel
          chatId={chat.id}
          projectId={chat.projectId}
          agentId={chat.assignee}
          tabs={tabs}
          mode={mode}
          resize={resize}
          userName={props.userName}
          want={want}
          stream={stream}
          cards={props.cards}
          renderTask={(card) => (
            <FileLinkContext.Provider value={tabFileLinks}>
              <CardView
                key={card.id}
                card={card}
                cards={props.cards}
                chats={props.chats}
                agents={props.agents}
                models={props.models}
                plan={card.modelId ? props.models.find((m) => m.id === card.modelId)?.provider === 'chatgpt' : props.planAgents.has(card.assignee ?? '')}
                stream={stream}
                userName={props.userName}
                headClass="sd-bar"
                clamp
                close={null}
                // A link inside the tab (#505): a new tab right after it, or the tab it already has.
                onOpen={(id) => void api.panelOpenTask(chat.id, id, true).catch(onError)}
                onOpenChat={(id) => (id === chat.id ? undefined : props.onOpenChat(id))}
                onOpenDoc={(doc) => void api.panelOpen(chat.id, doc.id, null, true).catch(onError)}
                onOpenRef={(r) =>
                  api.panelOpen(chat.id, r.docId, r.section, true).then(() => setWant({ docId: r.docId, version: r.version, key: String(Date.now()) }), onError)
                }
                onClose={() => void api.panelCloseTask(chat.id, card.id).catch(onError)}
                onError={onError}
              />
            </FileLinkContext.Provider>
          )}
          onHide={() => setHidden(true)}
          onClosed={() => setBare(false)}
          onShown={onShown}
          onFileLines={onFileLines}
          onError={onError}
          comments={comments}
        />
      )}
    </div>
  );
}
