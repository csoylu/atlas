import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildChat } from '@atlas/shared';
import { TreeStore } from './treeStore.ts';

const kid = (chatId: string, state: ChildChat['state']): ChildChat => ({ chatId, title: chatId, state, step: null, reason: null, depth: 1, children: 0 }) as ChildChat;

describe('TreeStore (#543)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('loads each parent once, answers a burst with one request, and drops a parent gone', async () => {
    const lists: Record<string, ChildChat[]> = { p: [kid('a', 'working')] };
    const load = vi.fn(async (id: string) => lists[id] ?? []);
    const errors: unknown[] = [];
    const s = new TreeStore(load, (e) => errors.push(e));
    const seen = vi.fn();
    s.subscribe(seen);
    s.sync(['p']);
    s.sync(['p']);
    await vi.runAllTimersAsync();
    expect(load).toHaveBeenCalledTimes(1);
    expect(s.info('a')?.state).toBe('working');
    // A child's card and tool calls in a burst: one reload of its parent.
    lists.p = [kid('a', 'done')];
    s.touched('a');
    s.touched('a');
    s.touched('unknown');
    await vi.runAllTimersAsync();
    expect(load).toHaveBeenCalledTimes(2);
    expect(s.info('a')?.state).toBe('done');
    expect(seen).toHaveBeenCalled();
    s.sync([]);
    expect(s.kidsOf('p')).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('a tree event reloads the parent and grandparent, marks a spawn fresh and tells the views', async () => {
    let now = 1000;
    const load = vi.fn(async (id: string) => (id === 'p' ? [kid('a', 'working')] : id === 'a' ? [kid('g', 'working')] : []));
    const s = new TreeStore(load, () => {}, () => now);
    s.sync(['p']);
    await vi.runAllTimersAsync();
    const events: string[] = [];
    const off = s.onEvent((e) => events.push(e.kind + ':' + e.chatId));
    s.event({ kind: 'spawned', parentId: 'a', chatId: 'g', state: 'working' });
    await vi.runAllTimersAsync();
    expect(load.mock.calls.map((c) => c[0])).toEqual(['p', 'a', 'p']);
    expect(events).toEqual(['spawned:g']);
    expect(s.isFresh('g')).toBe(true);
    expect(s.isFresh('a')).toBe(false);
    now += 5000;
    expect(s.isFresh('g')).toBe(false);
    off();
    s.event({ kind: 'finished', parentId: 'a', chatId: 'g', state: 'done' });
    expect(events).toEqual(['spawned:g']);
  });

  it('a failed load reaches the error handler', async () => {
    const errors: unknown[] = [];
    const s = new TreeStore(() => Promise.reject(new Error('engine down')), (e) => errors.push(e));
    s.sync(['p']);
    await vi.runAllTimersAsync();
    expect(errors).toHaveLength(1);
  });
});
