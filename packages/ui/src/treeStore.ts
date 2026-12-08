import { createContext, useContext, useSyncExternalStore } from 'react';
import type { ChildChat, ChildChatState } from '@atlas/shared';

/** A `chat.tree` event (#542): a child started, wrote up, finished, or asked Master (#544). */
export interface TreeEvent {
  kind: 'spawned' | 'message' | 'finished' | 'asked';
  parentId: string;
  chatId: string;
  state: ChildChatState;
}

/** How long a child counts as « just started » (its row and card slide in when they mount within it). */
const FRESH_MS = 4000;

/**
 * The chat tree's live state (#543), one per window: each parent chat's children (GET /api/cards/:id/children), reloaded
 * when the tree changes (chat.tree, a child's card or run or tool call), and the tree's events for the motions. The
 * sidebar and the parent chat read the same lists.
 */
export class TreeStore {
  private lists = new Map<string, ChildChat[]>();
  private parent = new Map<string, string>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private subs = new Set<() => void>();
  private events = new Set<(e: TreeEvent) => void>();
  private fresh = new Map<string, number>();
  private version = 0;

  constructor(
    private load: (chatId: string) => Promise<ChildChat[]>,
    private onError: (e: unknown) => void,
    private now: () => number = Date.now,
  ) {}

  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };
  getVersion = () => this.version;

  /** The parents among the window's chats: loads the lists not loaded yet, drops the ones gone. */
  sync(parents: Iterable<string>): void {
    const want = new Set(parents);
    for (const id of want) if (!this.lists.has(id) && !this.timers.has(id)) this.reload(id, 0);
    let changed = false;
    for (const id of [...this.lists.keys()])
      if (!want.has(id)) {
        this.lists.delete(id);
        changed = true;
      }
    if (changed) this.bump();
  }

  /** Reload a parent's list in `delay` ms; a reload already planned covers this one (a burst is one request). */
  reload(parentId: string, delay = 150): void {
    if (this.timers.has(parentId)) return;
    this.timers.set(
      parentId,
      setTimeout(() => {
        this.timers.delete(parentId);
        this.load(parentId).then((list) => {
          this.lists.set(parentId, list);
          for (const k of list) this.parent.set(k.chatId, parentId);
          this.bump();
        }, this.onError);
      }, delay),
    );
  }

  /** A child's card, run or tool call changed: its parent's list is stale. */
  touched(chatId: string, delay = 300): void {
    const p = this.parent.get(chatId);
    if (p) this.reload(p, delay);
  }

  event(e: TreeEvent): void {
    this.parent.set(e.chatId, e.parentId);
    if (e.kind === 'spawned') this.fresh.set(e.chatId, this.now());
    this.reload(e.parentId, 0);
    // The parent's own entry counts its children (ChildChat.children).
    const gp = this.parent.get(e.parentId);
    if (gp) this.reload(gp, 0);
    for (const fn of this.events) fn(e);
  }

  onEvent(fn: (e: TreeEvent) => void): () => void {
    this.events.add(fn);
    return () => void this.events.delete(fn);
  }

  kidsOf = (chatId: string): ChildChat[] | undefined => this.lists.get(chatId);

  info(chatId: string): ChildChat | undefined {
    const p = this.parent.get(chatId);
    return p ? this.lists.get(p)?.find((k) => k.chatId === chatId) : undefined;
  }

  /** Started a moment ago, live (not loaded with the page): its row and card slide in. */
  isFresh(chatId: string): boolean {
    const at = this.fresh.get(chatId);
    return at !== undefined && this.now() - at < FRESH_MS;
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private bump(): void {
    this.version++;
    for (const fn of this.subs) fn();
  }
}

export const TreeCtx = createContext<TreeStore | null>(null);

/** The window's tree store, re-rendering on every change of its lists. */
export function useTree(): TreeStore | null {
  const store = useContext(TreeCtx);
  useSyncExternalStore(store?.subscribe ?? noSub, store?.getVersion ?? zero, store?.getVersion ?? zero);
  return store;
}
const noSub = () => () => {};
const zero = () => 0;

/** Reduce motion (#405): no light, every state at once. */
export const reducedMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
