// A task's own browser tab (#519). The engine keeps one tab per chat or task (`browser:<card id>`); a direct chat
// shows its tab in the pane (DocPanel), and a task shows its tab here, in the task view (CardView: the task panel on
// the right of any screen, and a task tab in a chat's pane): a row under « Now » opens the page over the task, with
// the same browser (BrowserPane: bar, strips, Take control, Hand back) as in a chat. When the agent asked Master
// (browser_ask), the task opens on its page: the Inbox item and the task's block lead straight to it.
import { useEffect, useRef, useState } from 'react';
import type { BrowserTab, BrowserStatus } from '@atlas/shared';
import { api } from './api.ts';
import type { MessageStream } from './useMessages.ts';
import { BrowserPane, useBrowserStatus, useDriving } from './BrowserPane.tsx';
import { browserTitle, hostOf } from './browserTab.ts';
import { Icon } from './ScreenHeader.tsx';

/** The task's browser tab, live (null: the agent never opened a page in this task). */
export function useTaskBrowser(cardId: string, stream: MessageStream, onError: (e: unknown) => void): BrowserTab | null {
  const [tab, setTab] = useState<BrowserTab | null>(null);
  useEffect(() => {
    let live = true;
    setTab(null);
    api.browserTab(cardId).then((t) => live && setTab(t), onError);
    const off = stream.listen('browser:' + cardId, (e) => {
      if (e.type === 'browser') setTab(e.tab);
      else if (e.type === 'browserClosed') setTab(null);
    });
    return () => {
      live = false;
      off();
    };
  }, [cardId, stream, onError]);
  return tab;
}

/** The agent asked Master on the page (browser_ask) and Master has it: the task opens on its page. */
export const asksMaster = (tab: BrowserTab | null): boolean => !!tab?.needs && tab.owner === 'master';

/** The row's state: who has the page, in the task's words. */
export function taskBrowserState(tab: BrowserTab, driving: boolean): { text: string; tone: 'warn' | 'acc' | '' } {
  const agent = tab.agentId ?? 'The agent';
  if (asksMaster(tab)) return { text: `${agent} needs you: ${tab.needs}`, tone: 'warn' };
  if (tab.owner === 'master' && tab.agentUsed) return { text: 'You have control', tone: '' };
  if (driving) return { text: `${agent} is driving`, tone: 'acc' };
  return { text: tab.url ? hostOf(tab.url) : 'No page open', tone: '' };
}

/** The row in the task view: the page's title, who has it, « Open the page ». */
export function TaskBrowserRow({ tab, onOpen }: { tab: BrowserTab; onOpen(): void }) {
  const driving = useDriving(tab);
  const s = taskBrowserState(tab, driving);
  return (
    <>
      <h3 className="cm-h">Browser</h3>
      <button type="button" className={'cm-doc cm-browser' + (s.tone ? ' ' + s.tone : '')} onClick={onOpen} title={tab.url ?? undefined}>
        <span className="cm-doc-icon">{s.tone === 'warn' ? <Icon.warn /> : <Icon.globe />}</span>
        <span className="cm-doc-title">{browserTitle(tab)}</span>
        <span className="cm-browser-state">{s.text}</span>
        <span className="cm-doc-open">{s.tone === 'warn' ? 'Open the page' : 'Open'}</span>
      </button>
    </>
  );
}

/**
 * The page over the task (like an artifact read there): « ‹ Task » then the browser, the same as in a chat's pane.
 * Esc goes back to the task.
 */
export function TaskBrowserView(props: {
  cardId: string;
  tab: BrowserTab;
  agentId: string | null;
  stream: MessageStream;
  /** Tests: the browser's status without asking the engine. */
  status?: BrowserStatus | null;
  onBack(): void;
  onError(e: unknown): void;
}) {
  const { cardId, stream, onBack } = props;
  const asked = useBrowserStatus();
  const status = props.status !== undefined ? props.status : asked;
  const back = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // Master's click refused while the agent acts: the strip says so for a moment (as in the chat's pane).
  const [blockedAt, setBlockedAt] = useState(0);
  useEffect(() => stream.listen('browser:' + cardId, (e) => e.type === 'browser' && e.blocked && setBlockedAt(Date.now())), [stream, cardId]);
  useEffect(() => back.current?.focus({ preventScroll: true }), []);
  // Under 520 px the bar uses short labels.
  const [tight, setTight] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setTight(el.clientWidth < 520));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div
      ref={box}
      className="cm-reader cm-page"
      role="region"
      aria-label="The task’s browser"
      tabIndex={-1}
      onKeyDown={(e) => {
        // Esc in the address bar is the bar's; elsewhere it goes back to the task.
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onBack();
      }}
    >
      <BrowserPane
        chatId={cardId}
        tab={props.tab}
        agentId={props.agentId}
        status={status}
        phone={typeof window !== 'undefined' && window.innerWidth < 600}
        tight={tight}
        blockedAt={blockedAt}
        commenting={false}
        lead={
          <button ref={back} type="button" className="sd-btn sd-back" title="Back to the task (Esc)" onClick={onBack}>
            ‹ Task
          </button>
        }
        onError={props.onError}
      />
    </div>
  );
}
