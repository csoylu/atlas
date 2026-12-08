import type { Card, ChildChat, ChildChatState, Message } from '@atlas/shared';

/**
 * The chat tree (#543, Atlas v2 phase 1 UI, paris's #541 mockup): a project's chats as a tree in the sidebar, a chat's
 * sub-chats as live cards. Pure, so every rule is unit-tested; the store (treeStore.ts) and the views use it.
 */

/**
 * What a chat shows: the engine's ChildChatState, with its `waiting` read as « queued » (queued behind the project's
 * limit or its workspace being made: not Master's turn) and `asking` as the red « waits for you » (it asked Master with
 * ask_user, #544); « idle » is a chat with nothing going on (a chat Master opened, between turns).
 */
export type TreeState = 'working' | 'queued' | 'asking' | 'done' | 'failed' | 'stopped' | 'idle';

export const STATE_WORD: Record<TreeState, string> = {
  working: 'working',
  queued: 'queued',
  asking: 'waits for you',
  done: 'done',
  failed: 'failed',
  stopped: 'stopped',
  idle: '',
};

export function treeState(engine: ChildChatState): TreeState {
  return engine === 'waiting' ? 'queued' : engine;
}

/** A chat's state: its child entry when it has a parent (the engine's word), else working or idle. */
export function stateOf(chat: Pick<Card, 'working' | 'parentChat'>, info: ChildChat | undefined): TreeState {
  if (chat.working) return 'working';
  if (chat.parentChat && info) return treeState(info.state);
  return 'idle';
}

export interface TreeNode {
  chat: Card;
  kids: TreeNode[];
}

/**
 * A project's chats as a forest: roots (chats Master opened) latest activity first, each child under its parent, oldest
 * first (the order they were started). A child whose parent is not in the list (archived: its tree goes with it) is not
 * shown. `chats` is the sidebar's list (not archived).
 */
export function forest(chats: Card[]): TreeNode[] {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const kids = new Map<string, Card[]>();
  for (const c of chats) {
    if (!c.parentChat) continue;
    if (!byId.has(c.parentChat)) continue;
    kids.set(c.parentChat, [...(kids.get(c.parentChat) ?? []), c]);
  }
  const node = (c: Card, seen: Set<string>): TreeNode => {
    seen.add(c.id);
    const ks = (kids.get(c.id) ?? []).filter((k) => !seen.has(k.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return { chat: c, kids: ks.map((k) => node(k, seen)) };
  };
  return chats
    .filter((c) => !c.parentChat)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((c) => node(c, new Set()));
}

/** The chats above `chatId`, the nearest last (Atlas › grandparent › parent › chat). */
export function lineage(chats: Card[], chatId: string): Card[] {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const out: Card[] = [];
  let at = byId.get(chatId)?.parentChat ?? null;
  while (at && out.length < 4) {
    const p = byId.get(at);
    if (!p) break;
    out.unshift(p);
    at = p.parentChat;
  }
  return out;
}

/** A note of the tree in a parent chat (children.ts): a message up, a result, a failure. */
export interface TreeNote {
  kind: 'message' | 'result' | 'failed';
  chatId: string;
  title: string;
  /** What the child wrote, its result, or why it failed. */
  text: string;
}

const NOTE = /^Sub-agent chat \[([^\]]*)\]\(#\/chat\/(c_[\w-]+)\) \(c_[\w-]+\) ([\s\S]*)$/;

/** The engine's note (Children.label + its sentence), or null for any other text. */
export function parseTreeNote(text: string): TreeNote | null {
  const m = NOTE.exec(text.trim());
  if (!m) return null;
  const [, title, chatId, rest] = m as unknown as [string, string, string, string];
  const base = { chatId, title };
  const writes = /^writes \(answer with agent_run, chat: "[^"]*"\):\n\n([\s\S]*)$/.exec(rest);
  if (writes) return { ...base, kind: 'message', text: writes[1]!.trim() };
  const done = /^finished its turn\. Its result:\n\n([\s\S]*)$/.exec(rest);
  if (done) return { ...base, kind: 'result', text: done[1]!.trim() };
  const failed = /^failed: ([\s\S]*?)\. Continue it with agent_run[\s\S]*$/.exec(rest);
  if (failed) return { ...base, kind: 'failed', text: failed[1]!.trim() };
  const guard = /^was stopped by the loop guard: ([\s\S]*?)\. Continue it with agent_run[\s\S]*$/.exec(rest);
  if (guard) return { ...base, kind: 'failed', text: 'stopped by the loop guard: ' + guard[1]!.trim() };
  const noStart = /^could not start: ([\s\S]*?)\. Continue it with agent_run[\s\S]*$/.exec(rest);
  if (noStart) return { ...base, kind: 'failed', text: 'could not start: ' + noStart[1]!.trim() };
  return null;
}

const textOf = (m: Message) => m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');

/** Every tree note of a chat by message id, and per child its latest result or failure and its latest message up. */
export function treeNotes(messages: Message[]): { byMessage: Map<string, TreeNote>; result: Map<string, { note: TreeNote; id: string }>; up: Map<string, { note: TreeNote; id: string }> } {
  const byMessage = new Map<string, TreeNote>();
  const result = new Map<string, { note: TreeNote; id: string }>();
  const up = new Map<string, { note: TreeNote; id: string }>();
  for (const m of messages) {
    if (m.author !== 'system' || m.role !== 'user') continue;
    const n = parseTreeNote(textOf(m));
    if (!n) continue;
    byMessage.set(m.id, n);
    (n.kind === 'message' ? up : result).set(n.chatId, { note: n, id: m.id });
  }
  return { byMessage, result, up };
}

const SPAWNED = /started sub-agent chat (c_[\w-]+)/;

/** The children an agent turn started: its agent_run calls (without `chat`) whose result names the new chat. */
export function spawnedIn(messages: Message[], results: Map<string, { content: string }>): string[] {
  const out: string[] = [];
  for (const m of messages)
    for (const b of m.content) {
      if (b.type !== 'tool_use' || b.name !== 'agent_run') continue;
      if (b.input && typeof b.input === 'object' && 'chat' in b.input && (b.input as { chat?: unknown }).chat) continue;
      const r = results.get(b.id);
      const id = SPAWNED.exec(r?.content ?? '')?.[1];
      if (id && !out.includes(id)) out.push(id);
    }
  return out;
}

/** Chats under `chatId` that still owe work (working, queued, or waiting for Master's answer), every level. */
export function activeBelow(kidsOf: (id: string) => ChildChat[] | undefined, chatId: string): number {
  let n = 0;
  const walk = (id: string, depth: number) => {
    if (depth > 3) return;
    for (const k of kidsOf(id) ?? []) {
      if (k.state === 'working' || k.state === 'waiting' || k.state === 'asking') n++;
      walk(k.chatId, depth + 1);
    }
  };
  walk(chatId, 0);
  return n;
}

/** Chats under `chatId` that are stopped, every level. */
export function stoppedBelow(kidsOf: (id: string) => ChildChat[] | undefined, chatId: string): number {
  let n = 0;
  const walk = (id: string, depth: number) => {
    if (depth > 3) return;
    for (const k of kidsOf(id) ?? []) {
      if (k.state === 'stopped') n++;
      walk(k.chatId, depth + 1);
    }
  };
  walk(chatId, 0);
  return n;
}

/** « 1 chat », « 3 chats ». */
export const chatsWord = (n: number) => (n === 1 ? '1 chat' : `${n} chats`);
