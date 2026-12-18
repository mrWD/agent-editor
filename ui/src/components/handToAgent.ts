import { showChat } from '../core/chats';
import { setSideOpen } from '../core/layout';
import { addShown } from '../core/previewState';
import { addWaiting } from './Attached';

/**
 * Takes the user to the conversation of a task with something of the Preview ready to go along
 * with the next message: files of the task, as when they are named with "@", and what the Preview
 * says of them, as "Show it to the agent" puts it there. The box gets the keyboard, so what is
 * wanted is typed at once. Nothing is sent: the message is the user's. `chatId` names a chat of
 * the task beside its own conversation, as one made for another agent.
 */
export function handToAgent(
  taskId: string,
  what: { files?: string[]; shown?: { title: string; text: string } | null },
  chatId: string | null = null,
): void {
  for (const path of what.files ?? []) addWaiting(taskId, { kind: 'path', path, folder: false });
  if (what.shown) addShown(taskId, what.shown.title, what.shown.text);
  // The task's own conversation, or the chat named, open, with its box ready.
  setSideOpen('agent', true);
  showChat(taskId, chatId);
  setTimeout(() => document.getElementById(`msg-${taskId}`)?.focus(), 0);
}
