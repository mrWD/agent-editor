/**
 * Which folders of a task's tree were open when the task was left, so the
 * tree is the same when the user comes back to it: from Home, from Settings,
 * after a reload or after the app was closed.
 *
 * Kept in the browser's own storage, for the tasks looked at last. What is
 * kept is only the paths; a folder that is gone by then is simply not there
 * to be opened.
 */

const KEY = 'ae.tree';
/** How many tasks are remembered. The one looked at longest ago gives way. */
const MOST_TASKS = 80;
/** How many folders of one task. More than this are not open on purpose. */
const MOST_FOLDERS = 400;

/** What is kept, as it was written: for each task its open folders, the task looked at last coming last. */
export function readTrees(text: string | null): Record<string, string[]> {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const trees: Record<string, string[]> = {};
    for (const [task, folders] of Object.entries(parsed)) {
      if (Array.isArray(folders))
        trees[task] = folders.filter((folder): folder is string => typeof folder === 'string');
    }
    return trees;
  } catch {
    // Damaged: as good as nothing kept.
    return {};
  }
}

/** `trees` with the open folders of one task put in, or taken out when none is open. That task comes last. */
export function withTree(trees: Record<string, string[]>, task: string, folders: readonly string[]) {
  const next: Record<string, string[]> = {};
  for (const [known, open] of Object.entries(trees)) if (known !== task) next[known] = open;
  if (folders.length > 0) next[task] = folders.slice(0, MOST_FOLDERS);
  const tasks = Object.keys(next);
  for (const old of tasks.slice(0, Math.max(0, tasks.length - MOST_TASKS))) delete next[old];
  return next;
}

/** The folders that were open in the tree of a task, parents before what is in them. */
export function openFoldersOf(task: string): string[] {
  try {
    const open = readTrees(localStorage.getItem(KEY))[task] ?? [];
    return [...open].sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

/** Remembers which folders are open in the tree of a task. */
export function keepOpenFolders(task: string, folders: readonly string[]) {
  try {
    const trees = withTree(readTrees(localStorage.getItem(KEY)), task, folders);
    if (Object.keys(trees).length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(trees));
  } catch {
    // Private windows may refuse storage; the tree still holds while the task is on screen.
  }
}
