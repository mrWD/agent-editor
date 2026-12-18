import { createSignal } from 'solid-js';
import { createStore } from 'solid-js/store';
import type { ChangesTab } from './changesTabs';

/** A piece of code the user wants to ask the agent about. */
export type Quote = { path: string; fromLine: number; toLine: number; text: string };

/**
 * What the user is doing by hand in a task right now. The code view writes
 * it, the agent pane reads it, so the conversation knows about the editing.
 */
export type Work = {
  /** The file and line the caret is in, while that file has unsaved edits. */
  editing: { path: string; line: number } | null;
  /** How many open files have unsaved edits. */
  unsaved: number;
  /** The agent's turn was stopped because the user started typing in the code. */
  pausedByTyping: boolean;
  /** Code picked in the editor to send along with the next message. */
  quote: Quote | null;
  /**
   * What the Changes view shows: one of its three parts, or what is new since the last visit.
   * `null` until something picks one: then the view opens on the first part that holds something.
   */
  changes: ChangesTab | 'visit' | null;
  /**
   * Looking back: `null` when the user is not, 0 when the list of checkpoints
   * is open with none picked, else the number of the checkpoint being looked at.
   */
  lookBack: number | null;
  /** The user has just rewritten lines an agent wrote: what they were and what they are now. */
  ruleOffer: { path: string; was: string[]; now: string[] } | null;
  /** The file in front in the editor, and every file that is open there, the one in front first. */
  shown: string | null;
  open: string[];
};

const empty: Work = {
  editing: null,
  unsaved: 0,
  pausedByTyping: false,
  quote: null,
  changes: null,
  lookBack: null,
  ruleOffer: null,
  shown: null,
  open: [],
};

const [work, setWorkStore] = createStore<Record<string, Work>>({});

export function workOf(taskId: string): Work {
  return work[taskId] ?? empty;
}

export function setWork(taskId: string, change: Partial<Work>) {
  if (!work[taskId]) setWorkStore(taskId, { ...empty });
  setWorkStore(taskId, change);
}

/** Saves every unsaved file of a task. Set by the code view while it is on screen. */
const savers = new Map<string, () => Promise<void>>();

export function registerSaver(taskId: string, save: () => Promise<void>): () => void {
  savers.set(taskId, save);
  return () => {
    if (savers.get(taskId) === save) savers.delete(taskId);
  };
}

/** Saves what the user has typed, so that the agent sees it. */
export async function saveAll(taskId: string): Promise<void> {
  await savers.get(taskId)?.();
}

/** A request to show a file in the code view, from anywhere in the interface. */
export type OpenRequest = {
  taskId: string;
  path: string;
  line?: number;
  column?: number;
  length?: number;
  nonce: number;
};

const [openRequest, setOpenRequest] = createSignal<OpenRequest | null>(null);
export { openRequest };

let nonce = 0;
export function openInEditor(taskId: string, path: string, line?: number, column?: number, length?: number) {
  setOpenRequest({ taskId, path, line, column, length, nonce: ++nonce });
}

/** A request to show one of a task's terminals in the panel under the views, from anywhere in the interface. */
export type TerminalRequest = { taskId: string; termId: number; nonce: number };

const [terminalRequest, setTerminalRequest] = createSignal<TerminalRequest | null>(null);
export { terminalRequest };

/** Shows a shell of a task that was started elsewhere (one that begins with what a run printed) in the panel. */
export function showTerminal(taskId: string, termId: number) {
  setTerminalRequest({ taskId, termId, nonce: ++nonce });
}

/** Whether the panel under the code (terminal and friends) is open. Remembered between visits. */
const stored = (() => {
  try {
    return JSON.parse(localStorage.getItem('ae.bottom') ?? '{}') as { open?: boolean; height?: number };
  } catch {
    return {};
  }
})();
export const [bottomOpen, setBottomOpenSignal] = createSignal(stored.open ?? false);
export const [bottomHeight, setBottomHeightSignal] = createSignal(stored.height ?? 220);

function remember() {
  try {
    localStorage.setItem('ae.bottom', JSON.stringify({ open: bottomOpen(), height: bottomHeight() }));
  } catch {
    // Private windows may refuse storage; the panel still works for this visit.
  }
}
export function setBottomOpen(open: boolean) {
  setBottomOpenSignal(open);
  remember();
}
export function setBottomHeight(height: number) {
  setBottomHeightSignal(Math.round(Math.min(600, Math.max(120, height))));
  remember();
}
