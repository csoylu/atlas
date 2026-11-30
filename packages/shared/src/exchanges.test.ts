import { describe, expect, it } from 'vitest';
import { parseExchangePrefix, parseExchangeReply, stripExchangePrefix } from './exchanges.ts';

describe('parseExchangePrefix (#441)', () => {
  it('reads agent_message prefixes: from a task, from a main chat', () => {
    expect(parseExchangePrefix('[message from @paris (task #440); your answer is sent back to them] Do you know one?')).toEqual({ kind: 'agent', from: 'paris', where: '#440', text: 'Do you know one?' });
    expect(parseExchangePrefix('[message from @zurich (main chat); your answer is sent back to them] Is it green?\nSay so.')).toEqual({ kind: 'agent', from: 'zurich', where: 'main chat', text: 'Is it green?\nSay so.' });
  });

  it('reads task_message prefixes: old (card #N, task c_ id) and new (main chat)', () => {
    expect(parseExchangePrefix('[from @atlas, card #12] hi')).toEqual({ kind: 'task', from: 'atlas', where: '#12', text: 'hi' });
    expect(parseExchangePrefix('[from @atlas, task #439] hi')).toEqual({ kind: 'task', from: 'atlas', where: '#439', text: 'hi' });
    expect(parseExchangePrefix('[from @atlas, task c_9a9ec867] From atlas (diagnosis)')).toEqual({ kind: 'task', from: 'atlas', where: 'c_9a9ec867', text: 'From atlas (diagnosis)' });
    expect(parseExchangePrefix('[from @atlas, main chat] hi')).toEqual({ kind: 'task', from: 'atlas', where: 'main chat', text: 'hi' });
  });

  it('leaves anything else alone', () => {
    expect(parseExchangePrefix('hello [from @atlas, task #1] x')).toBeNull();
    expect(parseExchangePrefix('[from @atlas, somewhere] x')).toBeNull();
    expect(stripExchangePrefix('plain words')).toBe('plain words');
    expect(stripExchangePrefix('[from @atlas, task #1] the words')).toBe('the words');
  });
});

describe('parseExchangeReply (#441)', () => {
  it('reads an answer, a failure with its error, a deleted chat', () => {
    expect(parseExchangeReply('reply from @atlas: **Yes**, port `4317`.')).toEqual({ from: 'atlas', state: 'answered', text: '**Yes**, port `4317`.' });
    expect(parseExchangeReply('@munih could not answer: its run failed: fake: script exhausted.')).toEqual({ from: 'munih', state: 'failed', text: 'its run failed: fake: script exhausted' });
    expect(parseExchangeReply('@munih could not answer: the conversation your message went to was deleted.')).toEqual({ from: 'munih', state: 'gone', text: 'the conversation your message went to was deleted' });
    expect(parseExchangeReply('✓ Task #3 finished')).toBeNull();
  });
});
