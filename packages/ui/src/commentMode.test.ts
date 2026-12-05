import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BrowserShot } from '@atlas/shared';
import { FrozenPage, frozenMarks } from './BrowserPane.tsx';
import type { PaneComment } from './CommentLayer.tsx';
import { commentKey, type PaneMark } from './comments.ts';

describe('C and Esc in comment mode (#504)', () => {
  it('C turns comment mode on and off; nothing while a comment is written', () => {
    expect(commentKey('c', { commenting: false, pending: false })).toBe('on');
    expect(commentKey('C', { commenting: false, pending: false })).toBe('on');
    expect(commentKey('c', { commenting: true, pending: false })).toBe('off');
    expect(commentKey('C', { commenting: true, pending: false })).toBe('off');
    expect(commentKey('c', { commenting: true, pending: true })).toBeNull();
  });
  it('Esc leaves comment mode, or drops the comment being written; other keys do nothing', () => {
    expect(commentKey('Escape', { commenting: true, pending: false })).toBe('off');
    expect(commentKey('Escape', { commenting: true, pending: true })).toBe('drop');
    expect(commentKey('Escape', { commenting: false, pending: false })).toBeNull();
    expect(commentKey('x', { commenting: true, pending: false })).toBeNull();
  });
});

const shot = (over: Partial<BrowserShot> = {}): BrowserShot => ({ image: 'data:image/png;base64,AAAA', width: 800, height: 600, scroll: { x: 0, y: 0 }, ...over });
const mark = (box: { x: number; y: number; w: number; h: number }, page?: PaneMark['page']): { n: number; mark: PaneMark } => ({ n: 1, mark: { style: 'hl', box, page } });
const comment = (marks: { n: number; mark: PaneMark }[]): PaneComment => ({ on: true, marks, onPick: () => {}, onKey: () => {} });

describe('marks on the frozen page (#504)', () => {
  it('are placed in shares of the picture, with no layout read: a resize of the pane moves them with it', () => {
    // 200,150 of an 800×600 picture is 25 %, 25 % of it, whatever size the pane draws the picture at.
    const html = renderToString(createElement(FrozenPage, { shot: shot(), comment: comment([mark({ x: 200, y: 150, w: 400, h: 60 }, { x: 0, y: 0, w: 800 })]) }));
    expect(html).toContain('left:25%;top:25%;width:50%;height:10%');
    expect(html).not.toMatch(/left:\d+px/);
    // The marks share the picture's box (not the scrolling frame's), and the click layer is in it too.
    expect(html).toMatch(/class="wb-shot"><img[^>]*>.*cm-marks.*cm-catch/);
  });

  it('a later picture after a scroll moves earlier marks by the scroll', () => {
    const made = mark({ x: 100, y: 400, w: 50, h: 20 }, { x: 0, y: 0, w: 800 });
    expect(frozenMarks([made], shot({ scroll: { x: 0, y: 300 } }))[0]!.box).toEqual({ x: 100, y: 100, w: 50, h: 20 });
    expect(frozenMarks([made], shot())[0]!.box).toEqual({ x: 100, y: 400, w: 50, h: 20 });
  });

  it('a later picture at another width (the window was resized, the page reflowed) does not draw earlier marks on other elements', () => {
    const made = mark({ x: 100, y: 40, w: 50, h: 20 }, { x: 0, y: 0, w: 800 });
    expect(frozenMarks([made], shot({ width: 640, height: 600 }))).toEqual([]);
    expect(frozenMarks([made, { n: 2, mark: { style: 'pin', box: { x: 10, y: 10, w: 0, h: 0 }, page: { x: 0, y: 0, w: 640 } } }], shot({ width: 640 })).map((m) => m.n)).toEqual([2]);
  });
});
