/**
 * Where things go in the file tree of a task: a new file or folder made from the head of the
 * tree, and a file or folder that is dragged, or cut and pasted, to another place. Paths are
 * relative to the task's folder, with forward slashes; '' is the task's folder itself.
 */

/** A row of the tree. */
export type TreeEntry = { path: string; isDir: boolean };

/** The folder a path is in. */
export const folderOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** The last part of a path: the name the entry goes by. */
export const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** A folder's path and a name, put together. */
export const inFolder = (folder: string, name: string): string => (folder === '' ? name : `${folder}/${name}`);

/**
 * The folder something lands in when it is made next to, or dropped on, a row of the tree: the
 * row itself when it is a folder, the folder the row is in when it is a file. With no row (the
 * empty ground of the tree, or nothing picked) that is the task's folder.
 */
export function landsIn(row: TreeEntry | null): string {
  if (!row) return '';
  return row.isDir ? row.path : folderOf(row.path);
}

/**
 * Whether an entry can be moved into a folder. A folder cannot go into itself or into anything
 * inside it, and moving an entry to where it already is moves nothing.
 */
export function canMoveInto(from: string, folder: string): boolean {
  if (from === '') return false;
  if (folder === from || folder.startsWith(`${from}/`)) return false;
  return folderOf(from) !== folder;
}

/** Every folder on the way to a folder, outermost first, the folder itself last. */
export function foldersTo(folder: string): string[] {
  if (folder === '') return [];
  const parts = folder.split('/');
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}
