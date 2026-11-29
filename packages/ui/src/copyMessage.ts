import { USER, isPaneLine, parseComment, parseQuote, type Message } from '@atlas/shared';
import { isAttachedLine } from './Images.tsx';

/*
 * « Copy message » (#411, #413): what one click on a message's Copy puts on the clipboard.
 * - An agent's turn (one or several messages shown as one bubble): the markdown of its text blocks, in order, joined
 *   by a blank line. Tool steps, thinking and artifact cards are left out.
 * - Master's message (or another agent's message in the thread): each attached quote or comment first, in number order,
 *   as `> passage` lines and its note on the next line, then the typed text. The `[quote N] …` head written for the
 *   agent, attachments and the « … was open » pane line are left out.
 */
export function copyText(messages: Message[]): string {
  return messages
    .map((m) => (m.role === 'assistant' ? agentText(m) : userText(m)))
    .filter((t) => t !== '')
    .join('\n\n');
}

function agentText(m: Message): string {
  return m.content
    .flatMap((b) => (b.type === 'text' && b.text.trim() ? [b.text.trim()] : []))
    .join('\n\n');
}

function userText(m: Message): string {
  const cited: { n: number; text: string }[] = [];
  const typed: string[] = [];
  for (const b of m.content) {
    if (b.type !== 'text') continue; // pictures can't go into copied text
    const q = parseQuote(b.text);
    if (q) {
      cited.push({ n: q.n, text: cite(q.code ? fenced(q.passage) : q.passage, q.note) });
      continue;
    }
    const c = parseComment(b.text);
    if (c) {
      const passage = c.quoted.length ? c.quoted.join('\n') : (c.selected ?? '');
      cited.push({ n: c.n, text: cite(passage, c.comment) });
      continue;
    }
    if (isAttachedLine(b.text) || (m.author === USER && isPaneLine(b.text)) || !b.text.trim()) continue;
    typed.push(b.text.trim());
  }
  return [
    ...cited.sort((a, b) => a.n - b.n).map((c) => c.text),
    ...typed,
  ]
    .filter((t) => t !== '')
    .join('\n\n');
}

/** A passage as markdown quote lines, its note on the next line. */
function cite(passage: string, note: string): string {
  const lines = passage.trim() ? passage.replace(/^\n+|\s+$/g, '').split('\n').map((l) => (l.trim() ? '> ' + l : '>')) : [];
  return [...lines, ...(note.trim() ? [note.trim()] : [])].join('\n');
}

/** A code passage keeps its fence inside the quote. */
function fenced(code: string): string {
  const fence = '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((x) => x[0].length + 1)));
  return [fence, code.replace(/^\n+|\s+$/g, ''), fence].join('\n');
}
