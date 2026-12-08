import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { acceptRefusal, KIND_WORD, type Card, type CardPr, type ChildChat, type DocKind } from '@atlas/shared';
import { api } from './api.ts';
import { StatusIcon } from './StatusIcon.tsx';
import { ChatRow } from './ChatRow.tsx';
import { activeBelow, chatsWord, STATE_WORD, stateOf, stoppedBelow, treeState, type TreeNode, type TreeNote, type TreeState } from './chatTree.ts';
import { reducedMotion, useTree, type TreeStore } from './treeStore.ts';
import { prSize, proofPill, readAgo } from './prView.ts';
import { KindIcon } from './Viewer.tsx';

/**
 * The chat tree's views (#543, paris's #541 mockup): the sidebar's tree of a project's chats, a parent chat's live child
 * cards, the folded cards and « Stop all » above its composer, a child's « Started by » row. Motions (#405 tokens, no new
 * keyframe): spawn = the branch grows then the row slides out; message up = one light along the branch, the parent
 * flashes; finish = a green glow for one --t-loop; failed = one red tint; stop = level by level, --t-1 apart. Reduce
 * motion: no light, every state at once (styles.css kills the transitions).
 */

const LOOP = 1600; // --t-loop
const STEP = 120; // --t-1
const frame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One mark per state, the same in the sidebar and on the card. */
export function TreeMark({ state }: { state: TreeState }) {
  if (state === 'working')
    return (
      <span className="live-fly" role="img" aria-label="working">
        <i />
        <i />
        <i />
        <i />
      </span>
    );
  if (state === 'done')
    return (
      <svg className="status-icon done-green" width={14} height={14} viewBox="0 0 14 14" role="img" aria-label="done">
        <circle cx="7" cy="7" r="6.3" fill="var(--st-green)" />
        <path d="m4.4 7.1 1.8 1.8 3.4-3.6" fill="none" stroke="var(--panel)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  if (state === 'asking')
    return (
      <svg className="status-icon blocked" width={14} height={14} viewBox="0 0 14 14" role="img" aria-label="waits for you">
        <circle cx="7" cy="7" r="6.3" fill="var(--st-blocked)" />
        <path d="M7 4v3.6" stroke="var(--panel)" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="7" cy="9.9" r=".9" fill="var(--panel)" />
      </svg>
    );
  if (state === 'failed') return <StatusIcon status="failed" />;
  if (state === 'stopped')
    return (
      <svg className="status-icon stopped-icon" width={14} height={14} viewBox="0 0 14 14" role="img" aria-label="stopped">
        <circle cx="7" cy="7" r="5.6" fill="none" stroke="var(--warn-ink)" strokeWidth="1.5" />
        <rect className="sq" x="4.9" y="4.9" width="4.2" height="4.2" />
      </svg>
    );
  return <span className="ct-idle" role="img" aria-label={state === 'queued' ? 'queued' : 'idle'} />;
}

/** Restart a one-shot class (the flash): off, reflow, on. */
function hit(el: Element | null | undefined, cls: string) {
  if (!el) return;
  el.classList.remove(cls);
  void (el as HTMLElement).offsetWidth;
  el.classList.add(cls);
  setTimeout(() => el.classList.remove(cls), LOOP / 2 + 50);
}

/** Show a stop level by level: a chat turning « stopped » waits --t-1 per level below the first. */
function useStagger(state: TreeState, depth: number): TreeState {
  const [shown, setShown] = useState(state);
  useEffect(() => {
    if (state === 'stopped' && shown !== 'stopped' && depth > 1 && !reducedMotion()) {
      const t = setTimeout(() => setShown(state), (depth - 1) * STEP);
      return () => clearTimeout(t);
    }
    setShown(state);
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  return shown;
}

/** A row or card that mounts just after its chat started (live, not on load) slides in. */
function useSpawn(ref: React.RefObject<HTMLElement | null>, store: TreeStore | null, chatId: string, cls: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !store?.isFresh(chatId) || reducedMotion()) return;
    el.classList.add(cls);
    void frame().then(() => el.classList.remove(cls));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}

/* ── Sidebar ─────────────────────────────────────────────────────────────── */

export interface TreeRowProps {
  selected?: string;
  onSelect(id: string): void;
  /** The row's context menu (Mark as read, Archive…). */
  bind(chat: Card): Record<string, unknown>;
  /** A click that ended a long press opens nothing. */
  clicked(): boolean;
}

/** A project's chats as a tree (role tree): children on a 1 px branch, two levels at most. */
export function ChatTreeList({ nodes, label, children, ...row }: TreeRowProps & { nodes: TreeNode[]; label: string; children?: ReactNode }) {
  const store = useTree();
  const box = useRef<HTMLDivElement>(null);
  // The tree's motions on its rows: one light along the branch, the parent's flash, the glow.
  useEffect(
    () =>
      store?.onEvent((e) => {
        const root = box.current;
        const node = root?.querySelector<HTMLElement>(`.ct-node[data-id="${e.chatId}"]`);
        if (!root || !node) return;
        const parent = node.parentElement?.closest('.ct-node');
        if (e.kind === 'message' || e.kind === 'asked') void spark(root, node, false).then(() => (hit(parent, 'ct-hit'), hit(node, 'ct-hit')));
        else if (e.kind === 'finished' && e.state === 'failed') {
          node.classList.add('ct-bad');
          setTimeout(() => node.classList.remove('ct-bad'), LOOP / 2);
        } else if (e.kind === 'finished') {
          node.classList.add('ct-glow');
          setTimeout(() => node.classList.remove('ct-glow'), LOOP);
          void spark(root, node, true).then(() => hit(parent, 'ct-hit'));
        }
      }),
    [store],
  );
  return (
    <div className="ct" role="tree" aria-label={label} ref={box}>
      {nodes.map((n) => (
        <TreeNodeView key={n.chat.id} node={n} depth={0} {...row} />
      ))}
      {children}
    </div>
  );
}

function TreeNodeView({ node, depth, ...row }: TreeRowProps & { node: TreeNode; depth: number }) {
  const store = useTree();
  const c = node.chat;
  const info = store?.info(c.id);
  const state = useStagger(stateOf(c, info), depth);
  const ref = useRef<HTMLDivElement>(null);
  useSpawn(ref, store, c.id, 'ct-spawn');
  const word = STATE_WORD[state];
  const why = state === 'queued' || state === 'failed' ? info?.reason : null;
  // Two levels below a root (#549): a deeper chat (the review chat of a grandchild's PR) shows on its parent's card only.
  const kids = depth < 2 ? node.kids : [];
  return (
    <div className="ct-node" data-id={c.id} data-state={state} ref={ref}>
      {depth > 0 && (
        <>
          <span className="ct-br" />
          <span className="ct-trunk" />
        </>
      )}
      <button
        type="button"
        className={'ct-row' + (row.selected === c.id ? ' active' : '') + (c.unread ? ' unread' : '')}
        role="treeitem"
        aria-selected={row.selected === c.id}
        aria-current={row.selected === c.id ? 'page' : undefined}
        aria-expanded={kids.length ? true : undefined}
        title={`${c.title}${c.assignee ? ' · @' + c.assignee : ''}${word ? ' · ' + word : ''}${why ? ': ' + why : ''}${c.unread ? ' · unread reply' : ''}`}
        {...row.bind(c)}
        onClick={() => row.clicked() && row.onSelect(c.id)}
      >
        <span className="ct-st">
          <TreeMark state={state} />
        </span>
        <span className="ct-t">{c.naming ? <span className="chat-naming">Generating chat name…</span> : c.title}</span>
        {c.unread && state !== 'working' && <span className="unread-dot" aria-label="unread reply" />}
      </button>
      {kids.length > 0 && (
        <div className="ct-kids" role="group">
          {kids.map((k) => (
            <TreeNodeView key={k.chat.id} node={k} depth={depth + 1} {...row} />
          ))}
        </div>
      )}
    </div>
  );
}

/** One light from the child's mark along its branch up to its parent's mark (an offset-path transition). */
async function spark(root: HTMLElement, from: HTMLElement, ok: boolean): Promise<void> {
  if (reducedMotion()) return;
  const parent = from.parentElement?.closest('.ct-node');
  const mark = from.querySelector(':scope > .ct-row .ct-st');
  const br = from.querySelector(':scope > .ct-br');
  const pmark = parent?.querySelector(':scope > .ct-row .ct-st');
  if (!parent || !mark || !br || !pmark) return;
  const base = root.getBoundingClientRect();
  const r = (e: Element) => {
    const b = e.getBoundingClientRect();
    return { x: b.left - base.left, y: b.top - base.top, w: b.width, h: b.height };
  };
  const g = r(mark);
  const b = r(br);
  const p = r(pmark);
  const cy = g.y + g.h / 2;
  const bx = b.x + 0.5;
  const s = document.createElement('span');
  s.className = 'ct-spark' + (ok ? ' ok' : '');
  s.setAttribute('aria-hidden', 'true');
  s.style.setProperty('offset-path', `path("M ${g.x.toFixed(1)} ${cy.toFixed(1)} L ${bx.toFixed(1)} ${cy.toFixed(1)} L ${bx.toFixed(1)} ${(p.y + p.h).toFixed(1)}")`);
  root.appendChild(s);
  await frame();
  s.classList.add('go');
  await wait(LOOP * 0.6);
  s.style.opacity = '0';
  await wait(200);
  s.remove();
}

export const ArchiveIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 4.5h14v3H3zM4.5 7.5v8h11v-8M8 10.5h4" />
  </svg>
);
export const DeleteIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3.5 5.5h13M8 3h4l1 2.5H7L8 3ZM5.5 5.5l.7 11h7.6l.7-11M8.5 8.5v5M11.5 8.5v5" />
  </svg>
);

/** A reason as a sentence: a capital first and a full stop at the end. */
const sentence = (t: string) => {
  const s = t.trim();
  return s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?…]$/.test(s) ? '' : '.');
};

/** The chat has sub-chats at work: its own « is working » line folds into the tree's line (one Stop for all). */
export function useTreeActive(chatId: string): boolean {
  const store = useTree();
  return !!store && activeBelow(store.kidsOf, chatId) > 0;
}

/* ── The parent chat ─────────────────────────────────────────────────────── */

const open = (id: string) => (location.hash = '#/chat/' + id);

export interface KidNotes {
  result: Map<string, { note: TreeNote; id: string }>;
  up: Map<string, { note: TreeNote; id: string }>;
}

/** The sub-chats a turn started, one live card each (built on the steps row). */
export function KidList({ chatId, ids, notes, renderText, onError, onOpenDoc }: { chatId: string; ids: string[]; notes: KidNotes; renderText(t: string): ReactNode; onError(e: unknown): void; onOpenDoc?(ref: DocOpen): void }) {
  const store = useTree();
  const kids = store?.kidsOf(chatId) ?? [];
  const shown = ids.map((id) => kids.find((k) => k.chatId === id)).filter((k): k is ChildChat => !!k);
  if (!shown.length) return null;
  return (
    <div className="k-list" role="list" aria-label="Sub-chats">
      {shown.map((k) => (
        <KidCard key={k.chatId} kid={k} notes={notes} renderText={renderText} onError={onError} onOpenDoc={onOpenDoc} />
      ))}
    </div>
  );
}

/** An artifact to open in the panel (the chat's MessageRef). */
export interface DocOpen {
  docId: string;
  version: number;
  section: string | null;
  label: string;
}

function KidCard({ kid, notes, renderText, onError, folded, onOpenDoc }: { kid: ChildChat; notes?: KidNotes; renderText?(t: string): ReactNode; onError(e: unknown): void; folded?: boolean; onOpenDoc?(ref: DocOpen): void }) {
  const store = useTree();
  const state = useStagger(treeState(kid.state), kid.depth);
  const ref = useRef<HTMLDivElement>(null);
  useSpawn(ref, store, kid.chatId, 'k-spawn');
  // A message up shows on line 2 for a moment (↑ its text), then the current step again.
  const [upOn, setUpOn] = useState(false);
  useEffect(() => {
    if (!store) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = store.onEvent((e) => {
      const el = ref.current;
      if (!el) return;
      if (e.chatId === kid.chatId && e.kind === 'message') {
        hit(el, 'k-hit');
        setUpOn(true);
        clearTimeout(t);
        t = setTimeout(() => setUpOn(false), LOOP * 2.2);
      } else if (e.chatId === kid.chatId && e.kind === 'asked') hit(el, 'k-hit');
      else if (e.chatId === kid.chatId && e.kind === 'finished' && e.state !== 'failed') {
        el.classList.add('k-glow');
        setTimeout(() => el.classList.remove('k-glow'), LOOP);
      } else if (e.parentId === kid.chatId) hit(el, 'k-hit'); // a grandchild wrote up or finished: its line is on this card
    });
    return () => {
      off();
      clearTimeout(t);
    };
  }, [store, kid.chatId]);
  const [reply, setReply] = useState<string | null>(null);
  const up = notes?.up.get(kid.chatId)?.note.text;
  const result = notes?.result.get(kid.chatId)?.note;
  const subs = store?.kidsOf(kid.chatId) ?? [];
  const lineTitle = `Open the chat${kid.reason ? ' · ' + kid.reason : ''}`;
  const send = (text: string) =>
    api.postMessage(kid.chatId, text).then(
      () => setReply(null),
      (e: unknown) => onError(e),
    );
  // One tap answers the question (#544): the option is Master's message in the child, which wakes it. « You answered X »
  // shows at once and stays while it carries on.
  const [tapped, setTapped] = useState<string | null>(null);
  const answer = (text: string) => {
    setTapped(text);
    return api.postMessage(kid.chatId, text).then(
      () => setReply(null),
      (e: unknown) => (setTapped(null), onError(e)),
    );
  };
  const ask = kid.ask;
  const asking = state === 'asking' && !tapped;
  const said = tapped ?? (ask?.answer && (state === 'working' || state === 'queued') ? ask.answer : null);
  useEffect(() => {
    if (tapped && state !== 'asking') setTapped(null);
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  const openPrs = kid.prs.filter((p) => p.state === 'open');
  const meta = state === 'done' && kid.prs.length ? kid.prs.map((p) => `PR ${p.number}`).join(' · ') : '';
  return (
    <div className="chat-row steps kid" data-kid={kid.chatId} data-state={state} role="listitem" ref={ref}>
      <div
        className="chat-row-line"
        role="button"
        tabIndex={0}
        title={lineTitle}
        onClick={() => open(kid.chatId)}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            open(kid.chatId);
          }
        }}
      >
        <span className="chat-row-icon">
          <TreeMark state={state} />
        </span>
        <span className="k-arrow" aria-hidden="true">
          ↳
        </span>
        <span className="k-t">{kid.title}</span>
        <span className="k-st">
          · <b>{state === 'stopped' ? 'stopped by you' : STATE_WORD[state]}</b>
        </span>
        {meta && <span className="chat-row-meta">{meta}</span>}
        <span className="chat-row-chev" aria-hidden="true">
          ›
        </span>
      </div>
      {!folded && said && (state !== 'asking' || tapped) && (
        <div className="k-said">
          You answered <b>{said}</b>
        </div>
      )}
      {!folded && (
        <>
          {asking && ask && (
            <div className="k-ask">
              <p>{ask.question}</p>
              {ask.artifact && (
                <button
                  type="button"
                  className="artifact"
                  title={`Open v${ask.artifact.version}`}
                  onClick={() => onOpenDoc?.({ docId: ask.artifact!.docId, version: ask.artifact!.version, section: null, label: ask.artifact!.title })}
                >
                  <span className={'art-icon ' + ask.artifact.kind} aria-hidden="true">
                    <KindIcon kind={ask.artifact.kind as DocKind} />
                  </span>
                  <span className="art-text">
                    <span className="art-title">{ask.artifact.title}</span>
                    <span className="art-meta">
                      {KIND_WORD[ask.artifact.kind as DocKind] ?? ask.artifact.kind} · v{ask.artifact.version}
                    </span>
                  </span>
                  <span className="art-open">Open</span>
                </button>
              )}
              {reply === null ? (
                <div className="k-opts">
                  {ask.options.map((o, i) => (
                    <button
                      type="button"
                      key={o}
                      className={'btn small' + (i === 0 ? ' primary' : '')}
                      title={i === 0 ? 'Recommended' : undefined}
                      onClick={() => (o.endsWith('…') ? setReply('') : void answer(o))}
                    >
                      {o}
                    </button>
                  ))}
                  <button type="button" className="k-open" onClick={() => open(kid.chatId)}>
                    Open the chat ›
                  </button>
                </div>
              ) : (
                <ReplyBox value={reply} onChange={setReply} onSend={answer} onCancel={() => setReply(null)} />
              )}
            </div>
          )}
          {state === 'asking' && !ask && (
            <div className="k-now">
              <span className="k-txt">{kid.reason ?? 'waits for your answer'}</span>
            </div>
          )}
          {state === 'working' && upOn && up ? (
            <div className="k-now">
              <span className="k-up" aria-hidden="true">
                ↑
              </span>
              <span className="k-txt">« {up.replace(/\s+/g, ' ')} »</span>
              <span className="k-ago">now</span>
            </div>
          ) : state === 'working' ? (
            <div className="k-now">
              <span className="step-sq" role="img" aria-label="running" />
              <span className="k-txt">{kid.step ? <StepText step={kid.step} /> : 'Reading its prompt…'}</span>
            </div>
          ) : state === 'queued' ? (
            <div className="k-now">
              <span className="k-txt">{kid.reason ?? 'starting…'}</span>
            </div>
          ) : null}
          {state === 'done' && result?.kind === 'result' && (
            <div className="k-res">
              <div className="k-res-text">{renderText ? renderText(result.text) : result.text}</div>
              {kid.prs.length > 0 && <Proof kid={kid} />}
              {reply === null ? (
                <div className="k-opts">
                  {openPrs.length > 0 && <AcceptButton kid={kid} prs={openPrs} onError={onError} />}
                  <button type="button" className="btn small" onClick={() => setReply('')}>
                    Send back…
                  </button>
                  <button type="button" className="k-open" onClick={() => open(kid.chatId)}>
                    Open the chat ›
                  </button>
                </div>
              ) : (
                <ReplyBox value={reply} onChange={setReply} onSend={send} onCancel={() => setReply(null)} />
              )}
            </div>
          )}
          {state === 'failed' && (
            <div className="k-fail">
              <span>{sentence(kid.reason ?? (result?.kind === 'failed' ? result.text : 'The run stopped on an error'))} Its steps and files are kept.</span>
              <button type="button" className="btn small" onClick={() => void api.retry(kid.chatId).catch(onError)}>
                Retry
              </button>
            </div>
          )}
          {state === 'stopped' && (
            <div className="k-now">
              <span className="k-txt">Its steps and files are kept; a message carries it on.</span>
            </div>
          )}
          {subs.map((g) => (
            <SubLine key={g.chatId} kid={g} />
          ))}
        </>
      )}
    </div>
  );
}

/** The proof under a result (#544): each PR with CI and QA, its size, and the tests the chat said it ran. */
function Proof({ kid }: { kid: ChildChat }) {
  return (
    <ul className="k-proof">
      {kid.prs.map((pr) => {
        const pill = proofPill(pr);
        const size = prSize(pr);
        return (
          <li key={pr.url}>
            <span className="k-pk">PR</span>
            <a className={'pr-pill ' + pill.tone} href={pr.url} target="_blank" rel="noreferrer" title={`${pr.repo} · ${readAgo(pr)}`}>
              {pill.text}
            </a>
            {size && <span className="k-pt">{size}</span>}
          </li>
        );
      })}
      {kid.prs
        .filter((pr) => pr.tests)
        .map((pr) => {
          const [head, ...rest] = pr.tests!.split(' · ');
          const tone = /fail|error|✗/i.test(head!) ? 'bad' : /pass|ok|✓|green/i.test(head!) ? 'ok' : '';
          return (
            <li key={'t' + pr.url}>
              <span className="k-pk">Tests</span>
              <span className={'badge' + (tone ? ' ' + tone : '')}>{head}</span>
              {rest.length > 0 && (
                <span className="k-pt">
                  <code>{rest.join(' · ')}</code>
                </span>
              )}
            </li>
          );
        })}
    </ul>
  );
}

/**
 * Accept (#544, Master's alone): merges the chat's open PRs, each at the head shown, once CI is green and QA passed
 * (qa/validated). Greyed with the reason until then; the engine checks the same gate again against GitHub.
 */
function AcceptButton({ kid, prs, onError }: { kid: ChildChat; prs: CardPr[]; onError(e: unknown): void }) {
  const store = useTree();
  const [busy, setBusy] = useState(false);
  const refusal = prs.map(acceptRefusal).find((r) => r !== null) ?? null;
  const accept = async () => {
    setBusy(true);
    try {
      for (const pr of prs) await api.accept(kid.chatId, pr.number, pr.headSha!);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
      store?.touched(kid.chatId, 0);
    }
  };
  return (
    <button
      type="button"
      className="btn small primary"
      disabled={!!refusal || busy}
      aria-disabled={!!refusal || busy}
      title={refusal ? `${refusal}: Accept merges once CI and QA passed` : `Merge ${prs.map((p) => `PR #${p.number}`).join(', ')} into ${prs[0]!.base ?? 'main'}`}
      onClick={() => void accept()}
    >
      {busy ? 'Merging…' : 'Accept'}
    </button>
  );
}

/** A grandchild: one line on its parent's card. */
function SubLine({ kid }: { kid: ChildChat }) {
  const store = useTree();
  const state = useStagger(treeState(kid.state), kid.depth);
  const ref = useRef<HTMLDivElement>(null);
  useSpawn(ref, store, kid.chatId, 'k-spawn');
  return (
    <div className="k-sub" data-sub={kid.chatId} ref={ref}>
      <TreeMark state={state} />
      <button type="button" className="k-sub-t" title="Open the chat" onClick={() => open(kid.chatId)}>
        ↳ {kid.title} · {state === 'stopped' ? 'stopped by you' : STATE_WORD[state]}
      </button>
    </div>
  );
}

/** « shell: npm test » → the tool's name as the verb, its input in mono. */
function StepText({ step }: { step: string }) {
  const i = step.indexOf(': ');
  if (i < 0) return <>{step}</>;
  return (
    <>
      {step.slice(0, i)} <code>{step.slice(i + 2)}</code>
    </>
  );
}

function ReplyBox({ value, onChange, onSend, onCancel }: { value: string; onChange(v: string): void; onSend(t: string): Promise<unknown>; onCancel(): void }) {
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="k-reply"
      onSubmit={(e) => {
        e.preventDefault();
        if (!value.trim() || busy) return;
        setBusy(true);
        void onSend(value.trim()).finally(() => setBusy(false));
      }}
    >
      <textarea
        autoFocus
        rows={2}
        value={value}
        placeholder="What should it change? It goes to the sub-chat as your message."
        aria-label="Send back to the sub-chat"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel();
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <div className="k-opts">
        <button type="submit" className="btn small primary" disabled={!value.trim() || busy}>
          Send back
        </button>
        <button type="button" className="btn small" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * Above the composer while chats work under this one: their cards folded to one line each (the working children), then
 * « N chats running under this one » with Stop all (the chat's stop stops its tree, #542).
 */
export function TreeDock({ chatId, self, onError }: { chatId: string; /** The chat's own agent while it works: one line says both. */ self?: string | null; onError(e: unknown): void }) {
  const store = useTree();
  if (!store) return null;
  const n = activeBelow(store.kidsOf, chatId);
  if (!n) return null;
  const working = (store.kidsOf(chatId) ?? []).filter((k) => k.state === 'working');
  return (
    <>
      {working.length > 0 && (
        <div className="k-dock" aria-label="Sub-chats at work">
          {working.map((k) => (
            <KidCard key={k.chatId} kid={k} onError={onError} folded />
          ))}
        </div>
      )}
      <div className="run-status running tree" role="status">
        <span className="live-fly" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </span>
        <span>
          {self ? `@${self} is working · ` : ''}
          <b>{chatsWord(n)}</b> running under {self ? 'it' : 'this one'}
        </span>
        <button type="button" className="btn ghost" title="Stop this chat and every chat under it (Esc)" onClick={() => void api.stop(chatId).catch(onError)}>
          Stop all
        </button>
      </div>
    </>
  );
}

/** One row once the tree was stopped: what was stopped, and that nothing is lost. */
export function TreeStoppedRow({ chatId }: { chatId: string }) {
  const store = useTree();
  if (!store) return null;
  const n = stoppedBelow(store.kidsOf, chatId);
  if (!n || activeBelow(store.kidsOf, chatId)) return null;
  return (
    <div className="chat-row sys-row k-stoprow">
      <div className="chat-row-line">
        <span className="chat-row-icon">
          <TreeMark state="stopped" />
        </span>
        <span className="chat-row-verb">Stopped by you</span>
        <span className="chat-row-obj">this chat and its {n === 1 ? 'sub-chat' : `${n} sub-chats`}</span>
        <span className="chat-row-rest">their steps and files are kept; a message carries on</span>
      </div>
    </div>
  );
}

/**
 * A sub-chat's note in this chat with no card to land on: a message up (its card shows it only for a moment), or a
 * result or failure whose card went with a cleared turn. The full text is a click away.
 */
export function TreeNoteRow({ note, at, renderText }: { note: TreeNote; at: string; renderText(t: string): ReactNode }) {
  const verb = note.kind === 'message' ? 'Message from' : note.kind === 'result' ? 'Result from' : 'Failed:';
  return (
    <ChatRow
      className={'sys-row k-note' + (note.kind === 'message' ? ' mem-quiet' : '')}
      icon={note.kind === 'failed' ? <TreeMark state="failed" /> : <span aria-hidden="true">{note.kind === 'message' ? '↑' : '↳'}</span>}
      verb={verb}
      object={
        <button type="button" className="k-parent" title="Open the sub-chat" onClick={(e) => (e.stopPropagation(), open(note.chatId))}>
          {note.title}
        </button>
      }
      rest={note.text.replace(/\s+/g, ' ').slice(0, 160)}
      at={at}
      tone={note.kind === 'failed' ? 'bad' : 'plain'}
    >
      {renderText(note.text)}
    </ChatRow>
  );
}

/** A child chat opens with who started it: its parent, a click away. */
export function StartedBy({ parent }: { parent: Card }) {
  return (
    <div className="chat-row sys-row k-started">
      <div className="chat-row-line">
        <span className="chat-row-icon" aria-hidden="true">
          ↳
        </span>
        <span className="chat-row-verb">Started by</span>
        <button type="button" className="chat-row-obj k-parent" title="Open the parent chat" onClick={() => open(parent.id)}>
          {parent.title}
        </button>
        <span className="chat-row-rest">its prompt below · results go back to it</span>
      </div>
    </div>
  );
}
