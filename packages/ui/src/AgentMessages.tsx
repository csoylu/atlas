import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { stripExchangePrefix, type Exchange, type ExchangePlace, type ExchangePrefix, type ExchangeReply, type Message } from '@atlas/shared';
import { AgentFace } from './AgentFace.tsx';
import { ChatRow, RowIconSvg } from './ChatRow.tsx';
import { CardRefLink, type TurnCards } from './CardStepDetail.tsx';
import { rowTime } from './chatRow.ts';
import type { Step } from './chatTurn.ts';
import { groupForSeq } from './memoryView.ts';
import { cardRef, type RowIcon } from './toolRows.ts';

/**
 * Messages between agents (#441, design #440): the receiver's card (« From [face] paris · #440 »), the sender's own
 * line out of its steps box (« To [face] atlas · main chat »), the answer's card (« Answer from [face] atlas ») and
 * « ↳ Sent back to … » under the reply that went back. Linked both ways through the engine's exchanges (Timeline),
 * never by parsing the words; the prefixes are read only to draw a message the engine has no row for.
 */

/** A chat's exchanges, looked up the ways its rows need them, and the jump between the linked rows. */
export interface ExchangeView {
  /** The message this chat received at `seq`. */
  received(seq: number): Exchange | undefined;
  /** The message this chat's agent sent with this tool call. */
  sent(toolUseId: string): Exchange | undefined;
  /** The answer's note in this (the sender's) chat at `seq`. */
  reply(seq: number): Exchange | undefined;
  /** The exchange whose answer is this chat's reply at `seq`. */
  answer(seq: number): Exchange | undefined;
  /** What the sender wrote (its call's text), when this chat has the call. */
  sentText(x: Exchange): string | null;
  /** The first reply in this chat after a received task message that had it in view (its « Read »). */
  readSeq(x: Exchange): number | null;
  /** Scroll to a linked row (a card by its anchor, or a message by seq) and light it once. */
  jump(to: { anchor: string } | { seq: number }): void;
  openPlace(p: ExchangePlace): void;
  cards?: TurnCards;
  renderText(text: string, key: string): ReactNode;
}

export const ExchangeContext = createContext<ExchangeView | null>(null);
export const useExchanges = () => useContext(ExchangeContext);

export function useExchangeView(o: {
  chatId: string;
  exchanges: Exchange[] | undefined;
  messages: Message[];
  root: RefObject<HTMLElement | null>;
  cards?: TurnCards;
  renderText(text: string, key: string): ReactNode;
}): ExchangeView {
  const { chatId, exchanges, messages, root, cards, renderText } = o;
  const maps = useMemo(() => {
    const list = exchanges ?? [];
    const toHere = list.filter((x) => x.toPlace?.cardId === chatId);
    const fromHere = list.filter((x) => x.fromPlace?.cardId === chatId);
    const texts = new Map<string, string>();
    for (const m of messages)
      for (const b of m.content)
        if (b.type === 'tool_use') {
          const t = (b.input as { text?: unknown } | null)?.text;
          if (typeof t === 'string') texts.set(b.id, t);
        }
    return {
      received: new Map(toHere.map((x) => [x.seq, x])),
      answer: new Map(toHere.flatMap((x) => (x.answerSeq != null ? [[x.answerSeq, x] as const] : []))),
      sent: new Map(fromHere.flatMap((x) => (x.toolUseId ? [[x.toolUseId, x] as const] : []))),
      reply: new Map(fromHere.flatMap((x) => (x.replySeq != null ? [[x.replySeq, x] as const] : []))),
      texts,
    };
  }, [chatId, exchanges, messages]);
  return useMemo(
    () => ({
      received: (seq) => maps.received.get(seq),
      sent: (id) => maps.sent.get(id),
      reply: (seq) => maps.reply.get(seq),
      answer: (seq) => maps.answer.get(seq),
      sentText: (x) => (x.toolUseId ? (maps.texts.get(x.toolUseId) ?? null) : null),
      readSeq: (x) => messages.find((m) => m.role === 'assistant' && m.seq > x.seq && m.at === x.doneAt)?.seq ?? null,
      jump: (to) => {
        const box = root.current;
        if (!box) return;
        let el: HTMLElement | null | undefined;
        if ('anchor' in to) el = box.querySelector<HTMLElement>(`[data-amsg="${to.anchor}"]`);
        else {
          const els = [...box.querySelectorAll<HTMLElement>('[data-seq]')];
          el = els[groupForSeq(els.map((e) => Number(e.dataset.seq)), to.seq)];
        }
        if (!el) return;
        el.scrollIntoView({ block: 'center' });
        // A message lights its body (.msg.flash), a card itself; « Reduce motion » stops both (styles.css).
        const cls = 'anchor' in to ? 'amsg-flash' : 'flash';
        el.classList.remove(cls);
        void el.offsetWidth; // restart the animation
        el.classList.add(cls);
      },
      openPlace: (p) => {
        if (p.label === 'main chat') location.hash = '#/chat/' + encodeURIComponent(p.cardId);
        else cards?.open(p.label);
      },
      cards,
      renderText,
    }),
    [maps, messages, root, cards, renderText],
  );
}

const firstLine = (s: string) => s.trim().split('\n')[0]!.trim().replace(/\*\*|`/g, '');
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
export const preview = (s: string, n = 160) => cut(firstLine(s), n);

/** « [face] paris » on a card's line. */
function Who({ agent }: { agent: string }) {
  return (
    <span className="amsg-who">
      <AgentFace id={agent} />
      {agent}
    </span>
  );
}

/** « · #440 » or « · main chat »: opens the task, or that agent's chat with you. */
function Where({ place, agent, view }: { place: { label: string; cardId?: string; title?: string | null } | null; agent: string; view: ExchangeView | null }) {
  if (!place) return null;
  const chat = place.label === 'main chat';
  const link =
    chat && place.cardId && view ? (
      <button
        type="button"
        className="chat-row-ref"
        title={`Open ${agent}’s chat with you`}
        onClick={(e) => {
          e.stopPropagation();
          view.openPlace({ cardId: place.cardId!, label: place.label, title: null });
        }}
      >
        main chat
      </button>
    ) : chat ? (
      <span className="chat-row-ref">main chat</span>
    ) : (
      <CardRefLink ref_={place.label} cards={view?.cards} />
    );
  return <span className="amsg-where">· {link}</span>;
}

/** A place as a sentence piece: « #440 », or « atlas’s main chat ». */
function PlaceRef({ place, agent, view }: { place: ExchangePlace | null; agent: string; view: ExchangeView | null }) {
  if (!place) return <>a deleted chat</>;
  if (place.label === 'main chat') return <>{agent}’s main chat</>;
  return <CardRefLink ref_={place.label} cards={view?.cards} />;
}

type BadgeSpec = { icon: RowIcon; tone: '' | 'ok' | 'bad'; label: string; title: string; time?: string };

function badgeOf(x: Exchange): BadgeSpec {
  switch (x.state) {
    case 'answered':
      return { icon: 'check', tone: 'ok', label: 'Answered', title: 'Answered' };
    case 'failed':
    case 'gone':
      return { icon: 'x', tone: 'bad', label: 'No answer', title: 'No answer' };
    case 'read':
      return { icon: 'read', tone: '', label: 'Read', title: `Read ${rowTime(x.doneAt!)}`, time: rowTime(x.doneAt!) };
    case 'unread':
      return { icon: 'clock', tone: '', label: 'Not read yet', title: 'Not read yet' };
    default:
      return { icon: 'clock', tone: '', label: 'Waiting', title: 'Waiting for the answer' };
  }
}

/** The state tag: an icon and a word (the word goes on a phone-narrow card, still in its title and label). */
function Badge({ x }: { x: Exchange }) {
  const b = badgeOf(x);
  return (
    <span className={'badge' + (b.tone ? ' ' + b.tone : '')} title={b.title} aria-label={b.title}>
      <RowIconSvg name={b.icon} />
      {b.time ? b.label : <span className="amsg-bl">{b.label}</span>}
      {b.time && <span className="amsg-bt">&nbsp;{b.time}</span>}
    </span>
  );
}

/** The words, as markdown, folded after 6 lines with « Show all ». */
function Words({ text, k }: { text: string; k: string }) {
  const view = useExchanges();
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const six = parseFloat(getComputedStyle(el).fontSize) * 1.8 * 6;
    setLong(el.scrollHeight > six + 4);
  }, [text]);
  return (
    <>
      <div ref={box} className={'amsg-text' + (long && !all ? ' folded' : '')}>
        {view ? view.renderText(text, k) : text}
      </div>
      {long && (
        <button type="button" className="chat-row-open amsg-more" onClick={() => setAll((a) => !a)}>
          {all ? 'Show less' : 'Show all'}
        </button>
      )}
    </>
  );
}

function Foot({ icon, tone, children, jump }: { icon: RowIcon; tone?: 'ok' | 'bad'; children: ReactNode; jump?: { label: string; go(): void } }) {
  return (
    <div className={'amsg-foot' + (tone ? ' ' + tone : '')}>
      <RowIconSvg name={icon} />
      <span>{children}</span>
      {jump && (
        <button type="button" className="amsg-jump" onClick={jump.go}>
          {jump.label}
        </button>
      )}
    </div>
  );
}

/**
 * The receiver's card: a message another agent wrote into this chat. `prefix`: what its words say (sender, where
 * from); the exchange, when the engine has it, adds the state, the foot and the links.
 */
export function ReceivedCard({ message, prefix, receiver }: { message: Message; prefix: ExchangePrefix; receiver: string | null }) {
  const view = useExchanges();
  const x = view?.received(message.seq);
  const from = x?.from ?? prefix.from;
  const old = prefix.where.startsWith('c_');
  const place = x ? x.fromPlace : prefix.where === 'main chat' || old ? { label: 'main chat', cardId: old ? prefix.where : undefined } : { label: prefix.where };
  return (
    <ChatRow
      className="amsg"
      anchor={x ? `in-${x.id}` : undefined}
      icon={<RowIconSvg name="msg" />}
      verb="From"
      lead={
        <>
          <Who agent={from} />
          <Where place={place} agent={from} view={view} />
        </>
      }
      rest={preview(prefix.text)}
      tag={x ? <Badge x={x} /> : undefined}
      at={message.at}
      tone="acc"
      defaultOpen
      foot={x && view ? <ReceivedFoot x={x} view={view} receiver={receiver ?? x.to} /> : undefined}
    >
      <Words text={prefix.text} k={`${message.id}:0`} />
    </ChatRow>
  );
}

function ReceivedFoot({ x, view, receiver }: { x: Exchange; view: ExchangeView; receiver: string }) {
  const at = x.doneAt ? rowTime(x.doneAt) : '';
  const back = <PlaceRef place={x.fromPlace} agent={x.from} view={view} />;
  if (x.kind === 'task') {
    const next = view.readSeq(x);
    return x.state === 'read' ? (
      <Foot icon="read" jump={next != null ? { label: 'Go to what came next ↓', go: () => view.jump({ seq: next }) } : undefined}>
        {receiver} read it at {at}. A task message is one-way: {receiver} answers here, nothing goes back to {x.from}.
      </Foot>
    ) : (
      <Foot icon="clock">
        {receiver} reads it at its next step. A task message is one-way: no answer goes back to {x.from}.
      </Foot>
    );
  }
  if (x.state === 'answered')
    return (
      <Foot icon="check" tone="ok" jump={x.answerSeq != null ? { label: 'Go to the answer ↓', go: () => view.jump({ anchor: `reply-${x.id}` }) } : undefined}>
        Your answer went back to {x.from} in {back} · {at}
      </Foot>
    );
  if (x.state === 'failed')
    return (
      <Foot icon="x" tone="bad">
        Your run failed before you answered: {x.from} was told there is no answer.
      </Foot>
    );
  if (x.state === 'gone')
    return (
      <Foot icon="x" tone="bad">
        No answer: {x.from}’s chat was deleted.
      </Foot>
    );
  return (
    <Foot icon="clock">
      {x.from} is waiting for your answer: your next reply goes back to <b>{back}</b>.
    </Foot>
  );
}

/** « ↳ Sent back to paris as the answer · #440 », under the receiver's reply that went back. */
export function SentBack({ x }: { x: Exchange }) {
  const view = useExchanges();
  return (
    <div className="amsg-sent">
      <RowIconSvg name="back" />
      <span>
        Sent back to <b>{x.from}</b> as the answer · <PlaceRef place={x.fromPlace} agent={x.from} view={view} />
      </span>
    </div>
  );
}

/** Where a send call went, from its own words when the engine has no exchange for it (older chats). */
function sendTarget(step: Step, cards?: TurnCards): { to: string; place: { label: string } | null } {
  const o = (step.input && typeof step.input === 'object' ? step.input : {}) as Record<string, unknown>;
  if (step.name.endsWith('agent_message')) {
    const to = typeof o.agent === 'string' ? o.agent.replace(/^@/, '') : '?';
    const out = step.result?.content ?? '';
    const t = /\(its (?:task (#\d+)|(main chat))\)/.exec(out);
    return { to, place: t ? { label: t[1] ?? 'main chat' } : null };
  }
  const ref = cardRef(o.id);
  return { to: (ref && cards?.card?.(ref)?.assignee) || '', place: ref ? { label: ref } : null };
}

/** The sender's own line, out of its steps box: « To [face] atlas · main chat », folded, with its state. */
export function SentLine({ step }: { step: Step }) {
  const view = useExchanges();
  const x = view?.sent(step.id);
  const fallback = sendTarget(step, view?.cards);
  const to = x?.to ?? fallback.to;
  const text = typeof (step.input as { text?: unknown } | null)?.text === 'string' ? (step.input as { text: string }).text : '';
  return (
    <ChatRow
      className="amsg out"
      anchor={x ? `out-${x.id}` : undefined}
      icon={<RowIconSvg name="send" />}
      verb="To"
      lead={
        <>
          {to && <Who agent={to} />}
          <Where place={x ? x.toPlace : fallback.place} agent={to} view={view} />
        </>
      }
      rest={preview(text)}
      tag={x ? <Badge x={x} /> : undefined}
      at={step.at}
      running={step.state === 'running'}
      foot={x && view ? <SentFoot x={x} view={view} /> : undefined}
    >
      <Words text={text} k={`${step.id}:sent`} />
    </ChatRow>
  );
}

function SentFoot({ x, view }: { x: Exchange; view: ExchangeView }) {
  const at = x.doneAt ? rowTime(x.doneAt) : '';
  const where = <PlaceRef place={x.toPlace} agent={x.to} view={view} />;
  if (x.kind === 'task') {
    const ref = x.toPlace && x.toPlace.label !== 'main chat' ? x.toPlace.label : null;
    const open = ref && view.cards ? { label: `Open ${ref} ↗`, go: () => view.cards!.open(ref) } : undefined;
    return x.state === 'read' ? (
      <Foot icon="read" jump={open}>
        {x.to} read it at {at}. One-way: its answer stays in {where}.
      </Foot>
    ) : (
      <Foot icon="clock" jump={open}>
        {x.to} reads it at its next step. One-way: its answer stays in {where}.
      </Foot>
    );
  }
  const toAnswer = x.replySeq != null ? { label: x.state === 'answered' ? 'Go to the answer ↓' : 'Go to why ↓', go: () => view.jump({ anchor: `ans-${x.id}` }) } : undefined;
  if (x.state === 'answered')
    return (
      <Foot icon="check" tone="ok" jump={toAnswer}>
        {x.to} answered at {at}.
      </Foot>
    );
  if (x.state === 'failed' || x.state === 'gone')
    return (
      <Foot icon="x" tone="bad" jump={toAnswer}>
        {x.to} could not answer.
      </Foot>
    );
  return (
    <Foot icon="clock">
      Sent to {where}. {x.to} is woken until it answers.
    </Foot>
  );
}

/** The answer in the sender's chat: « Answer from [face] atlas », or « No answer from atlas » with the error. */
export function AnswerCard({ message, reply }: { message: Message; reply: ExchangeReply }) {
  const view = useExchanges();
  const x = view?.reply(message.seq);
  const ok = reply.state === 'answered';
  const sent = x ? view!.sentText(x) : null;
  const re =
    x && view ? (
      <button type="button" className="amsg-re" onClick={() => view.jump({ anchor: `out-${x.id}` })}>
        ↑
        <span>
          Re: <b>your message</b>
          {sent ? ` « ${preview(stripExchangePrefix(sent), 90)} »` : ''}
        </span>
      </button>
    ) : null;
  return (
    <ChatRow
      className="amsg"
      anchor={x ? `ans-${x.id}` : undefined}
      icon={<RowIconSvg name={ok ? 'msg' : 'x'} />}
      verb={ok ? 'Answer from' : 'No answer from'}
      lead={
        <>
          <Who agent={reply.from} />
          {x && <Where place={x.toPlace} agent={reply.from} view={view} />}
        </>
      }
      rest={ok ? preview(reply.text) : undefined}
      at={message.at}
      tone={ok ? 'acc' : 'bad'}
      defaultOpen
    >
      {re}
      {ok ? <Words text={reply.text} k={`${message.id}:0`} /> : <pre className="step-out err">{reply.text}</pre>}
    </ChatRow>
  );
}
