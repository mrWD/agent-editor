/**
 * The changed files of a task as a tree of folders, for the list that can be
 * shown that way: folders first, each level by name, and a folder that holds
 * nothing but one other folder written on one row with it ("api/v1"), so the
 * tree is not a ladder of rows with one thing in each.
 */

export type ChangedNode<T> =
  | { kind: 'folder'; name: string; path: string; children: ChangedNode<T>[] }
  | { kind: 'file'; name: string; path: string; file: T };

type Folder<T> = { folders: Map<string, Folder<T>>; files: { name: string; file: T }[] };

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function nodes<T extends { path: string }>(folder: Folder<T>, at: string): ChangedNode<T>[] {
  const made: ChangedNode<T>[] = [];
  for (const first of [...folder.folders.keys()].sort(byName)) {
    // A folder with one folder in it and nothing else goes on the row of that folder.
    let name = first;
    let inner = folder.folders.get(first)!;
    while (inner.files.length === 0 && inner.folders.size === 1) {
      const [next, deeper] = [...inner.folders.entries()][0]!;
      name = `${name}/${next}`;
      inner = deeper;
    }
    const path = at === '' ? name : `${at}/${name}`;
    made.push({ kind: 'folder', name, path, children: nodes(inner, path) });
  }
  for (const { name, file } of [...folder.files].sort((a, b) => byName(a.name, b.name))) {
    made.push({ kind: 'file', name, path: file.path, file });
  }
  return made;
}

/** The files as a tree. Paths have "/" between their parts. */
export function changedTree<T extends { path: string }>(files: readonly T[]): ChangedNode<T>[] {
  const top: Folder<T> = { folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean);
    const name = parts.pop() ?? file.path;
    let folder = top;
    for (const part of parts) {
      let next = folder.folders.get(part);
      if (!next) folder.folders.set(part, (next = { folders: new Map(), files: [] }));
      folder = next;
    }
    folder.files.push({ name, file });
  }
  return nodes(top, '');
}

/** Every folder of a tree, by its path. */
export function foldersOf<T>(tree: readonly ChangedNode<T>[]): string[] {
  return tree.flatMap((node) => (node.kind === 'folder' ? [node.path, ...foldersOf(node.children)] : []));
}

/** The files a node stands for: a file itself, or what a folder holds, in it and in the folders under it. */
export function filesIn<T>(node: ChangedNode<T>): T[] {
  return node.kind === 'file' ? [node.file] : node.children.flatMap((child) => filesIn(child));
}

/** How many files a folder holds, in it and in the folders under it. A file counts as one. */
export function filesUnder<T>(node: ChangedNode<T>): number {
  return node.kind === 'file' ? 1 : node.children.reduce((sum, child) => sum + filesUnder(child), 0);
}

const KEY = 'ae.changed.as';
/** Where the choice is kept for what the commits that are not pushed change, in the Changes view. */
export const COMMITTED_AS_KEY = 'ae.committed.as';
/** Where the choice is kept for the files that are not committed, in the Changes view. */
export const UNCOMMITTED_AS_KEY = 'ae.uncommitted.as';
export type ChangedAs = 'list' | 'tree';

/**
 * How the changed files are shown, as the user chose last: one list, or a tree of folders. Each
 * list that can be shown so keeps its own choice, under its own name.
 */
export function keptChangedAs(key = KEY): ChangedAs {
  try {
    return localStorage.getItem(key) === 'tree' ? 'tree' : 'list';
  } catch {
    return 'list';
  }
}

export function keepChangedAs(as: ChangedAs, key = KEY) {
  try {
    if (as === 'list') localStorage.removeItem(key);
    else localStorage.setItem(key, as);
  } catch {
    // Storage may be refused; the choice still holds while the window is open.
  }
}
