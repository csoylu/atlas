import { useEffect, useRef, useState } from 'react';
import type { Message } from '@atlas/shared';
import { copyText } from './copyMessage.ts';

/** How long the check and the « Copied » tag stay (#411). */
const SHOWN_MS = 1500;

/**
 * « Copy message » (#411, #413): a quiet icon button beside a message, shown on hover (faint on touch screens). A click
 * copies the whole message (copyText); the icon turns into a check with a « Copied » tag for 1.5 s, or the tag says
 * « Couldn’t copy » when the clipboard refuses.
 */
export function CopyMessageButton({ messages }: { messages: Message[] }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (s: 'done' | 'failed') => {
    setState(s);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), SHOWN_MS);
  };
  const text = copyText(messages);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => show('done'),
      () => show('failed'),
    );
  // Nothing to copy (a turn of tool steps only, a message of pictures only): no button, never a « Copied » for nothing.
  if (!text) return null;
  return (
    <button type="button" className={'msg-action copy' + (state === 'done' ? ' copied' : '')} onClick={() => void copy()} aria-label="Copy message" title="Copy message">
      {state === 'done' ? <CheckIcon /> : <CopyIcon />}
      {state !== 'idle' && (
        <span className="msg-copied" role="status">
          {state === 'done' ? 'Copied' : 'Couldn’t copy'}
        </span>
      )}
    </button>
  );
}

/** Two square-cornered squares, the build of RewindIcon. */
function CopyIcon() {
  return (
    <svg className="copy-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.5 5.5h8v8h-8z" />
      <path d="M10.5 5.5v-3h-8v8h3" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg className="copy-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-7" />
    </svg>
  );
}
