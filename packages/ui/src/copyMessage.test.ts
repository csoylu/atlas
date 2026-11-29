import { describe, expect, it } from 'vitest';
import { USER, fileLine, formatComment, formatQuote, paneLine, type Message } from '@atlas/shared';
import { copyText } from './copyMessage.ts';

let seq = 0;
const msg = (role: Message['role'], author: string, content: Message['content']): Message => ({
  id: 'm' + ++seq,
  conversationId: 'c1',
  seq,
  role,
  author,
  content,
  at: '2026-11-29T10:00:00Z',
});
const text = (t: string) => ({ type: 'text' as const, text: t });

describe('copyText (#413)', () => {
  it("an agent's turn: its text blocks' markdown in order, joined by a blank line; no steps, thinking or cards", () => {
    const a = msg('assistant', 'paris', [
      { type: 'thinking', thinking: 'let me look', signature: 's' },
      text('Noted. Next:\n\n1. Headers\n2. Tags'),
      { type: 'tool_use', id: 't1', name: 'task_update', input: { id: '#399' } },
    ]);
    const b = msg('assistant', 'paris', [
      { type: 'tool_use', id: 't2', name: 'artifact_create', input: { title: 'x' } },
      text('  '),
      text('```ts\nconst a = 1;\n```\n\nDone.'),
    ]);
    expect(copyText([a, b])).toBe('Noted. Next:\n\n1. Headers\n2. Tags\n\n```ts\nconst a = 1;\n```\n\nDone.');
  });

  it('a turn with no text copies nothing', () => {
    expect(copyText([msg('assistant', 'paris', [{ type: 'tool_use', id: 't', name: 'shell', input: {} }])])).toBe('');
  });

  it("Master's message: the typed text, without attachments or the pane line", () => {
    const m = msg('user', USER, [
      { type: 'image', path: 'uploads/a.png', mediaType: 'image/png' } as never,
      text('[attached: uploads/a.png]'),
      text(fileLine('uploads/notes.md', 2048)),
      text(paneLine({ kind: 'task', number: 399, title: 'Coherence pass' } as never)),
      text('yeah go'),
    ]);
    expect(copyText([m])).toBe('yeah go');
  });

  it('quotes and comments come first, in number order, as > lines and the note; no [quote N] head line', () => {
    const q = formatQuote({ n: 2, on: { kind: 'message', seq: 4 }, passage: 'first line\n\nsecond line', code: false, note: 'Why?' }, 'atlas', '26 Nov 2026, 21:28');
    const code = formatQuote({ n: 3, on: { kind: 'message', seq: 5 }, passage: 'npm test', code: true, note: '' }, 'munih', '26 Nov 2026, 21:30');
    const c = formatComment(1, { title: 'Plan', what: 'markdown docs/plan.md, doc_ab12 v3' }, { type: 'text', quote: 'the selected words', section: null, lines: null, selector: null } as never, 'Shorter please');
    const m = msg('user', USER, [text(q), text(code), text(c), text('See above.')]);
    expect(copyText([m])).toBe(
      ['> the selected words\nShorter please', '> first line\n>\n> second line\nWhy?', '> ```\n> npm test\n> ```', 'See above.'].join('\n\n'),
    );
    expect(copyText([m])).not.toContain('[quote');
  });

  it("another agent's message in a thread copies its text too", () => {
    const m = msg('user', 'atlas', [text('Please pick up #399.')]);
    expect(copyText([m])).toBe('Please pick up #399.');
  });
});
