import { describe, expect, it } from 'vitest';
import type { CardPr } from '@atlas/shared';
import { prBits, prPill, prSize, proofPill, prUnreadable, readAgo, tilePrs } from './prView.ts';

const pr = (over: Partial<CardPr> = {}): CardPr => ({
  repo: 'csoylu/atlas', number: 41, url: 'https://github.com/csoylu/atlas/pull/41', branch: 'feat/170-x', base: 'main', headSha: 'aaaaaaa1111',
  state: 'open', mergeSha: null, mergeable: true, ci: 'pending', ciFailed: null, qa: null, qaDescription: null, checkedAt: '2026-11-18T10:00:00Z', error: null, errorSince: null, reviewedSha: null, additions: null, deletions: null, files: null, tests: null,
  ...over,
});

describe('pull requests on tasks (#189)', () => {
  it('says CI, conflicts and QA in plain bits', () => {
    expect(prBits(pr(), 'zurich', false)).toEqual([{ text: '○ CI running', tone: 'muted' }]);
    expect(prBits(pr({ ci: 'success' }), 'zurich', true).map((b) => b.text)).toEqual(['✓ CI', 'QA: @zurich checking']);
    expect(prBits(pr({ ci: 'success', mergeable: false, qa: 'failure' }), 'zurich', false).map((b) => b.tone)).toEqual(['ok', 'bad', 'bad']);
    expect(prBits(pr({ state: 'merged', mergeSha: 'e96a8e2ffff' }), null, false)).toEqual([{ text: 'merged · e96a8e2', tone: 'info' }]);
  });
  it('tile shows open PRs while in review, the merged ones when done, none in triage', () => {
    const open = pr(), merged = pr({ number: 40, state: 'merged' });
    expect(tilePrs({ status: 'review', prs: [merged, open] })).toEqual([open]);
    expect(tilePrs({ status: 'done', prs: [merged, open] })).toEqual([merged]);
    expect(tilePrs({ status: 'triage', prs: [open] })).toEqual([]);
    expect(prUnreadable({ status: 'review', prs: [pr({ error: 'gh: not logged in' })] })).toBe(true);
  });
  it('board pill (#266): one per PR, its worst state', () => {
    expect(prPill(pr(), 'zurich', false)).toEqual({ text: 'PR #41 · CI running', tone: 'wait' });
    expect(prPill(pr({ ci: 'failure', mergeable: false }), null, false)).toEqual({ text: 'PR #41 · conflicts', tone: 'bad' });
    expect(prPill(pr({ ci: 'success', qa: 'failure' }), null, false).text).toBe('PR #41 · QA failed');
    expect(prPill(pr({ ci: 'success' }), 'zurich', true)).toEqual({ text: 'PR #41 · @zurich checking', tone: 'wait' });
    expect(prPill(pr({ ci: 'success' }), 'zurich', false)).toEqual({ text: 'PR #41 · CI green', tone: 'ok' });
    expect(prPill(pr({ ci: 'success', qa: 'success' }), null, false).text).toBe('PR #41 · QA validated');
    expect(prPill(pr({ error: 'gh: not logged in' }), null, false).tone).toBe('warn');
    expect(prPill(pr({ state: 'merged' }), null, false)).toEqual({ text: 'PR #41 · merged', tone: 'ok' });
  });
  it('read time', () => {
    expect(readAgo(pr(), Date.parse('2026-11-18T10:00:40Z'))).toBe('read 40 s ago');
    expect(readAgo(pr({ checkedAt: null }))).toBe('reading…');
    expect(readAgo(pr({ error: 'x' }))).toMatch(/^last read \d\d:\d\d$/);
  });
});

describe('a sub-agent chat’s PR on its result card (#544)', () => {
  it('says CI and QA both, in the tone of the worst', () => {
    expect(proofPill(pr({ ci: 'success', qa: 'success' }))).toEqual({ text: 'PR #41 · ✓ CI · ✓ QA', tone: 'ok' });
    expect(proofPill(pr({ ci: 'success' }))).toEqual({ text: 'PR #41 · ✓ CI · ○ QA', tone: 'wait' });
    expect(proofPill(pr({ ci: 'pending' }))).toEqual({ text: 'PR #41 · ○ CI running · ○ QA', tone: 'wait' });
    expect(proofPill(pr({ ci: 'success', qa: 'failure' }))).toEqual({ text: 'PR #41 · ✓ CI · ✗ QA', tone: 'bad' });
    expect(proofPill(pr({ ci: 'success', mergeable: false }))).toEqual({ text: 'PR #41 · ✓ CI · ✗ conflicts · ○ QA', tone: 'bad' });
    expect(proofPill(pr({ state: 'merged' }))).toEqual({ text: 'PR #41 · merged', tone: 'ok' });
    expect(proofPill(pr({ error: 'gh: 502' }))).toMatchObject({ tone: 'warn' });
    expect(proofPill(pr({ checkedAt: null }))).toEqual({ text: 'PR #41 · reading…', tone: 'wait' });
  });
  it('says its size once read', () => {
    expect(prSize(pr())).toBe('');
    expect(prSize(pr({ additions: 94, deletions: 9, files: 5 }))).toBe('+94 −9 · 5 files');
    expect(prSize(pr({ additions: 1, deletions: 0, files: 1 }))).toBe('+1 −0 · 1 file');
  });
});
