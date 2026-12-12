import { describe, expect, it } from 'vitest';
import { alongInWords, doneSending, sendingIn, showSending } from './sending';

describe('messages on their way', () => {
  it('is shown from the moment it is sent until the core says it or refuses it', () => {
    expect(sendingIn('t1')).toBeUndefined();
    showSending('t1', { text: 'Raise the limit', pictures: 0, things: 0 });
    expect(sendingIn('t1')?.text).toBe('Raise the limit');
    doneSending('t1');
    expect(sendingIn('t1')).toBeUndefined();
  });

  it('belongs to one conversation: a chat beside the task has its own', () => {
    showSending('t2', { text: 'to the main chat', pictures: 0, things: 0 });
    showSending('c1', { text: 'to the chat beside it', pictures: 0, things: 0 });
    doneSending('c1');
    expect(sendingIn('t2')?.text).toBe('to the main chat');
    expect(sendingIn('c1')).toBeUndefined();
    doneSending('t2');
  });

  it('says what goes along in words', () => {
    expect(alongInWords({ text: '', pictures: 0, things: 0 })).toBe('');
    expect(alongInWords({ text: '', pictures: 1, things: 0 })).toBe('1 picture');
    expect(alongInWords({ text: '', pictures: 2, things: 1 })).toBe('2 pictures and 1 file');
    expect(alongInWords({ text: '', pictures: 0, things: 3 })).toBe('3 files');
  });
});
