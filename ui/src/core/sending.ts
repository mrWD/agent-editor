/**
 * The messages that are on their way to an agent: sent by the user, not yet taken by the core.
 *
 * Before the core says "the user said this" it wakes the agent, takes a point to rewind to and looks
 * at what changed on disk, which can take seconds. The conversation shows the message at once all the
 * same, from here, and the core's own word takes its place when it comes. A message that is refused
 * leaves nothing behind, in the core or here.
 */
import { createStore } from 'solid-js/store';

export type Sending = {
  text: string;
  /** How many pictures go with it. */
  pictures: number;
  /** How many files, texts and commits go with it. */
  things: number;
};

const [sending, setSending] = createStore<Record<string, Sending | undefined>>({});

/** The message on its way in one conversation: a task's own, by the task's id, or a chat's, by the chat's. */
export function sendingIn(talk: string): Sending | undefined {
  return sending[talk];
}

/** The conversation shows this message from now on, as one that is on its way. */
export function showSending(talk: string, message: Sending) {
  setSending(talk, message);
}

/** The core has said the message itself, or refused it: either way it is on its way no longer. */
export function doneSending(talk: string) {
  if (sending[talk]) setSending(talk, undefined);
}

/** What goes along with a message, in words: "2 pictures and 1 file". Empty when nothing does. */
export function alongInWords(message: Sending): string {
  const count = (many: number, one: string) => (many === 1 ? `1 ${one}` : `${many} ${one}s`);
  return [
    message.pictures > 0 ? count(message.pictures, 'picture') : '',
    message.things > 0 ? count(message.things, 'file') : '',
  ]
    .filter((part) => part)
    .join(' and ');
}
