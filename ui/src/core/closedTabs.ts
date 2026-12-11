/**
 * The tabs of files that were closed, so the one closed last can be opened
 * again with a key, as in a browser. Kept for each task while the window is
 * open: a list of names, nothing of the files themselves.
 */

/** A tab that was closed: its file, and the pane of the code it stood in. */
export type ClosedTab = { path: string; pane: string };

/** How many closed tabs are remembered for a task. */
export const MOST_CLOSED = 20;

const closed = new Map<string, ClosedTab[]>();

/** A tab was closed by the user. A file closed twice is remembered once, where it was closed last. */
export function noteClosed(taskId: string, tab: ClosedTab) {
  const list = (closed.get(taskId) ?? []).filter((one) => one.path !== tab.path || one.pane !== tab.pane);
  list.push(tab);
  closed.set(taskId, list.slice(-MOST_CLOSED));
}

/**
 * The tab closed last that is not open again already, taken off the list. Those found open on the
 * way are dropped: the user opened them again by hand.
 */
export function takeClosed(taskId: string, isOpen: (tab: ClosedTab) => boolean): ClosedTab | undefined {
  const list = closed.get(taskId) ?? [];
  while (list.length > 0) {
    const tab = list.pop()!;
    if (!isOpen(tab)) return tab;
  }
  return undefined;
}

/** Whether there is a closed tab to open again. */
export function hasClosed(taskId: string, isOpen: (tab: ClosedTab) => boolean): boolean {
  return (closed.get(taskId) ?? []).some((tab) => !isOpen(tab));
}

/** Files are gone, or have other names now: their closed tabs are forgotten. */
export function forgetClosed(taskId: string, paths: string[]) {
  const gone = new Set(paths);
  const list = closed.get(taskId);
  if (list)
    closed.set(
      taskId,
      list.filter((tab) => !gone.has(tab.path)),
    );
}

/** True for ⇧⌘T (Ctrl+Shift+T outside a Mac). The key is told by its place as well as by its letter. */
export function isReopenKey(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  onMac: boolean,
): boolean {
  const mod = onMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || !event.shiftKey || event.altKey) return false;
  return event.code === 'KeyT' || event.key.toLowerCase() === 't';
}
