import type { GitFile } from './store';

/**
 * The short list above the tree of the code view: the files the task changed, the files kept open in
 * the editor, or both together. Which of the three, and whether the list is folded, is the user's
 * choice: kept in this browser, as the other choices of how a view shows things are, across reloads.
 */
export type Listed = 'touched' | 'open' | 'both';

export const LISTED: readonly Listed[] = ['touched', 'open', 'both'];

/** What the list shows until the user picks: the files the task changed, as the design has it. */
const FIRST: Listed = 'touched';
const LISTED_KEY = 'ae.code.listed';
const FOLDED_KEY = 'ae.code.listed.folded';

/** What was kept, when it is one of the three; else the first. */
export function readListed(kept: string | null): Listed {
  return LISTED.find((one) => one === kept) ?? FIRST;
}

export function keptListed(): Listed {
  try {
    return readListed(localStorage.getItem(LISTED_KEY));
  } catch {
    // Storage may be refused: the list then shows the files the task changed.
    return FIRST;
  }
}

export function keepListed(listed: Listed) {
  try {
    if (listed === FIRST) localStorage.removeItem(LISTED_KEY);
    else localStorage.setItem(LISTED_KEY, listed);
  } catch {
    // The choice then holds for this window only.
  }
}

/** Whether the list was folded away the last time. */
export function keptFolded(): boolean {
  try {
    return localStorage.getItem(FOLDED_KEY) === '1';
  } catch {
    return false;
  }
}

export function keepFolded(folded: boolean) {
  try {
    if (folded) localStorage.setItem(FOLDED_KEY, '1');
    else localStorage.removeItem(FOLDED_KEY);
  } catch {
    // The choice then holds for this window only.
  }
}

/** One row of the list: a file, what the task did to it if it changed it, and whether it is open. */
export type ListedRow = { path: string; touched: GitFile | null; open: boolean };

/**
 * The rows the list shows. The files the task changed come in the order the core gives them (by
 * path); the open ones in the order of their tabs. Both: the changed files first, then the other
 * open ones, each file once.
 */
export function listedRows(touched: readonly GitFile[], open: readonly string[], listed: Listed): ListedRow[] {
  const opened = new Set(open);
  const changed = new Map(touched.map((file) => [file.path, file]));
  const fromTouched = () => touched.map((file) => ({ path: file.path, touched: file, open: opened.has(file.path) }));
  const fromOpen = (paths: readonly string[]) =>
    paths.map((path) => ({ path, touched: changed.get(path) ?? null, open: true }));
  if (listed === 'touched') return fromTouched();
  if (listed === 'open') return fromOpen([...opened]);
  return [...fromTouched(), ...fromOpen([...opened].filter((path) => !changed.has(path)))];
}

/** What the files add and take away together. */
export function linesOf(files: readonly GitFile[]): { added: number; removed: number } {
  return files.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), {
    added: 0,
    removed: 0,
  });
}

/** The name of a file, without its folder. */
export const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** The folder a file is in; empty for one at the top of the project. */
export const folderOfFile = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** What the list says it holds, at its head. */
export function listedTitle(listed: Listed, wholeTask: boolean): string {
  if (listed === 'open') return 'Open in the editor';
  if (listed === 'both') return wholeTask ? 'Changed or open' : 'Not committed or open';
  return wholeTask ? 'Changed by this task' : 'Not committed';
}

/** What the list says when it has no row. */
export function listedEmpty(listed: Listed, wholeTask: boolean): string {
  // A file only looked at, whose tab the next one looked at takes, is not listed.
  if (listed === 'open') return 'No file is kept open.';
  const none = wholeTask ? 'This task has not changed a file yet.' : 'Every file is as in the last commit.';
  return listed === 'both' ? `${none} No file is kept open.` : none;
}
