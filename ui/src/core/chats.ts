import { createSignal } from 'solid-js';
import type { AgentDef, TaskState } from './store';

/**
 * Several chats in one task: which of them is in front, and the few words the row of chats says.
 *
 * The first chat of a task is the main one: the task's own conversation, as it always was. The
 * others are kept by the core beside it (see `Chat` in the store). Here is only what the pane
 * needs to put them in a row and to know which one the box under them writes to.
 */

/** Where the chat in front of each task is kept: in this browser, as the theme is. */
export const FRONT_KEY = 'ae.chats.front';

/** What was kept: for each task, the chat in front. A task whose main chat is in front is not in it. */
export function readFront(kept: string | null): Record<string, string> {
  if (!kept) return {};
  try {
    const read: unknown = JSON.parse(kept);
    if (!read || typeof read !== 'object' || Array.isArray(read)) return {};
    return Object.fromEntries(
      Object.entries(read).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
  } catch {
    return {};
  }
}

function stored(): Record<string, string> {
  try {
    return readFront(localStorage.getItem(FRONT_KEY));
  } catch {
    // Storage may be refused; every task then opens on its main chat.
    return {};
  }
}

const [front, setFront] = createSignal(stored());

/**
 * The chat in front of a task: its id, or `null` for the main chat. A chat that is not among the
 * task's any more (it was closed, here or in another window) is not in front: the main chat is.
 */
export function frontChat(taskId: string, open: readonly string[]): string | null {
  return frontOf(front(), taskId, open);
}

export function frontOf(kept: Record<string, string>, taskId: string, open: readonly string[]): string | null {
  const id = kept[taskId];
  return id !== undefined && open.includes(id) ? id : null;
}

/** Puts a chat of a task in front; `null` puts the main chat there. */
export function showChat(taskId: string, chatId: string | null) {
  const next = { ...front() };
  if (chatId) next[taskId] = chatId;
  else delete next[taskId];
  setFront(next);
  try {
    if (Object.keys(next).length > 0) localStorage.setItem(FRONT_KEY, JSON.stringify(next));
    else localStorage.removeItem(FRONT_KEY);
  } catch {
    // The choice then holds for this window only.
  }
}

/** The agents a chat can have: the installed ones the editor talks to directly. One that runs in a terminal is the task's own. */
export function chatAgents(agents: readonly AgentDef[]): AgentDef[] {
  return agents.filter((agent) => agent.available && agent.speaks !== 'terminal');
}

/**
 * The agent a new chat starts with: the task's own when it can have a chat, else the one new
 * tasks start with, else the first that can. `null` when no agent can have a chat.
 */
export function agentForNewChat(taskAgentId: string, agents: readonly AgentDef[]): string | null {
  const able = chatAgents(agents);
  const pick = able.find((agent) => agent.id === taskAgentId) ?? able.find((agent) => agent.isDefault) ?? able[0];
  return pick?.id ?? null;
}

/**
 * The state of a chat in a word or two, for its tab. `said` is false for a chat nothing was said
 * in yet: it is not asleep, it has not begun.
 */
export function stateWord(state: TaskState, said: boolean): string {
  switch (state) {
    case 'running':
      return 'working';
    case 'waiting_permission':
      return 'asks you';
    case 'idle':
      return 'your turn';
    case 'asleep':
      return said ? 'asleep' : 'new';
  }
}
