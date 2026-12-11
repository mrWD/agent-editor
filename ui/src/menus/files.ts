import { copyText } from '../core/clipboard';
import type { MenuItem } from '../core/menu';

/**
 * What a right click offers in the files of a task: on a file or a folder of
 * the tree, on the ground around them, on a file of the "Changed" list, and
 * on the tab of an open file.
 */

/** The full path of a file of a task, written the way the task's folder is. */
export function fullPath(cwd: string, path: string): string {
  const slash = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
  const root = cwd.replace(/[\\/]+$/, '');
  return path === '' ? root : `${root}${slash}${slash === '/' ? path : path.replace(/\//g, '\\')}`;
}

/** The folder a new file goes into when it is asked for on `entry`: the folder itself, or the one the file is in. */
export function folderFor(entry: { path: string; isDir: boolean }): string {
  if (entry.isDir) return entry.path;
  return entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '';
}

/** "Copy the path" twice: as the system knows the file, and as the project does. */
export function pathItems(cwd: string, path: string, copy: (text: string) => unknown): MenuItem[] {
  return [
    { group: 'clipboard', label: 'Copy the path', run: () => copy(fullPath(cwd, path)) },
    { group: 'clipboard', label: 'Copy the path from the project', run: () => copy(path) },
  ];
}

/** What the agent wrote in a file and the user has not reviewed: kept, or taken back. The same two as over the code. */
function reviewItems(
  path: string,
  review: { agentLines: number; dirty: boolean; agentName: string } | null,
  does: { keep: (path: string) => unknown; undo: (path: string) => unknown },
): MenuItem[] {
  if (!review || review.agentLines === 0) return [];
  return [
    { group: 'edit', label: `Keep what ${review.agentName} wrote`, run: () => does.keep(path) },
    {
      group: 'danger',
      label: `Undo what ${review.agentName} wrote`,
      disabled: review.dirty ? 'Save your own edits first' : undefined,
      run: () => does.undo(path),
    },
  ];
}

/** What the tree does for its menu: the same moves its buttons make. */
export type TreeDoes = {
  open: (path: string) => void;
  /** Starts the naming of a new file or folder inside `at`. */
  create: (kind: 'file' | 'folder', at: string) => void;
  rename: (entry: { path: string; name: string }) => void;
  /**
   * The first press of "Delete": the row then asks "Delete?" and waits for the second.
   * Gives the button that asks, so the keyboard can go to it.
   */
  askDelete: (path: string) => HTMLElement | null | void;
  foldAll: () => void;
  anyOpen: () => boolean;
  keep: (path: string) => unknown;
  undo: (path: string) => unknown;
  /** Shows the search of the whole project, set to look in one folder only. */
  findIn?: (folder: string) => void;
  copy?: (text: string) => unknown;
  /** Adds the file or the folder to the message that is being written. Left out where there is nobody to write to. */
  attach?: (entry: { path: string; isDir: boolean }) => unknown;
};

/** "Add to your message": the file or folder goes along with what is said to the agent next. */
function attachItem(attach: (() => unknown) | undefined): MenuItem[] {
  return attach ? [{ group: 'agent', label: 'Add to your message', run: attach }] : [];
}

/** The items of a file or a folder of the tree. */
export function treeItems(
  entry: { path: string; name: string; isDir: boolean },
  about: { cwd: string; review: { agentLines: number; dirty: boolean; agentName: string } | null },
  does: TreeDoes,
): MenuItem[] {
  const copy = does.copy ?? copyText;
  const at = folderFor(entry);
  return [
    ...(entry.isDir ? [] : [{ group: 'open', label: 'Open', run: () => does.open(entry.path) } satisfies MenuItem]),
    { group: 'create', label: 'New file…', run: () => does.create('file', at) },
    { group: 'create', label: 'New folder…', run: () => does.create('folder', at) },
    { group: 'edit', label: 'Rename…', run: () => does.rename(entry) },
    ...(entry.isDir ? [] : reviewItems(entry.path, about.review, does)),
    ...pathItems(about.cwd, entry.path, copy),
    ...attachItem(does.attach && (() => does.attach!(entry))),
    ...(entry.isDir && does.findIn
      ? [{ group: 'view', label: 'Find in this folder…', run: () => does.findIn?.(entry.path) } satisfies MenuItem]
      : []),
    ...groundView(does),
    // Two steps, like the button of the row: the row asks once more before anything is deleted.
    { group: 'danger', label: 'Delete…', run: () => does.askDelete(entry.path) },
  ];
}

function groundView(does: Pick<TreeDoes, 'foldAll' | 'anyOpen'>): MenuItem[] {
  return [
    {
      group: 'view',
      label: 'Fold every folder',
      disabled: does.anyOpen() ? undefined : 'No folder is open',
      run: does.foldAll,
    },
  ];
}

/** The items of the tree's ground: where there is no file under the pointer. */
export function groundItems(cwd: string, does: TreeDoes): MenuItem[] {
  const copy = does.copy ?? copyText;
  return [
    { group: 'create', label: 'New file…', run: () => does.create('file', '') },
    { group: 'create', label: 'New folder…', run: () => does.create('folder', '') },
    { group: 'clipboard', label: 'Copy the path of the folder', run: () => copy(fullPath(cwd, '')) },
    ...groundView(does),
  ];
}

/** What the "Changed" list does for its menu. */
export type ChangedDoes = {
  open: (path: string) => void;
  keep: (path: string) => unknown;
  undo: (path: string) => unknown;
  copy?: (text: string) => unknown;
};

/** The items of a file of the "Changed" list. One that is deleted can only be put back. */
export function changedItems(
  file: { path: string; exists: boolean; agentLines: number },
  about: { cwd: string; dirty: boolean; agentName: string },
  does: ChangedDoes,
): MenuItem[] {
  const copy = does.copy ?? copyText;
  if (!file.exists) {
    return [
      ...(file.agentLines > 0
        ? [{ group: 'edit', label: 'Put back', run: () => does.undo(file.path) } satisfies MenuItem]
        : []),
      ...pathItems(about.cwd, file.path, copy),
    ];
  }
  return [
    { group: 'open', label: 'Open', run: () => does.open(file.path) },
    ...reviewItems(file.path, { agentLines: file.agentLines, dirty: about.dirty, agentName: about.agentName }, does),
    ...pathItems(about.cwd, file.path, copy),
  ];
}

/** What the tabs of the open files do for their menu. */
export type TabDoes = {
  save: (path: string) => unknown;
  /**
   * Closes a tab, the way its × does: what was typed in the file is saved first, and a file
   * that could not be saved keeps its tab.
   */
  close: (path: string) => unknown;
  /** Gives up the edits that are not saved: the file shows what is on disk again. */
  discard?: (path: string) => unknown;
  keep: (path: string) => unknown;
  undo: (path: string) => unknown;
  /** Shows what is not committed of the file, in the Changes view. */
  showChanges: (path: string) => void;
  copy?: (text: string) => unknown;
  /** Adds the file to the message that is being written. Left out where there is nobody to write to. */
  attach?: (path: string) => unknown;
  /** Cuts the code in two and shows the file in the new pane as well. Left out where the code is not cut. */
  split?: (path: string, side: 'right' | 'down') => unknown;
  /** Opens again the tab that was closed last. `can`: there is one. */
  reopen?: { can: boolean; run: () => unknown };
};

/** An open file, as far as the menu of its tab goes. */
export type TabFile = { path: string; dirty: boolean; agentLines: number };

/** Which tabs each closing item of a tab's menu closes, in the order they stand. */
export function tabsToClose(
  which: 'this' | 'others' | 'right' | 'saved' | 'all',
  path: string,
  open: Pick<TabFile, 'path' | 'dirty'>[],
): string[] {
  const at = open.findIndex((file) => file.path === path);
  switch (which) {
    case 'this':
      return at < 0 ? [] : [path];
    case 'others':
      return open.filter((file) => file.path !== path).map((file) => file.path);
    case 'right':
      return at < 0 ? [] : open.slice(at + 1).map((file) => file.path);
    case 'saved':
      return open.filter((file) => !file.dirty).map((file) => file.path);
    case 'all':
      return open.map((file) => file.path);
  }
}

/**
 * The items of the tab of an open file.
 *
 * Every item that closes tabs closes each of them the way its × does, one
 * after another. So no text is lost and nobody is asked once per tab: a file
 * with edits is saved as it closes, and one that could not be saved (it
 * changed on disk meanwhile, say) keeps its tab and says why.
 */
export function tabItems(
  file: TabFile,
  about: { cwd: string; open: TabFile[]; agentName: string; uncommitted: boolean },
  does: TabDoes,
): MenuItem[] {
  const copy = does.copy ?? copyText;
  const closing = (
    label: string,
    which: Parameters<typeof tabsToClose>[0],
    none: string | undefined = undefined,
  ): MenuItem => {
    const paths = tabsToClose(which, file.path, about.open);
    return {
      group: 'view',
      label,
      disabled: paths.length === 0 ? none : undefined,
      run: async () => {
        for (const path of paths) await does.close(path);
      },
    };
  };
  return [
    ...(about.uncommitted
      ? [{ group: 'open', label: 'Show its changes', run: () => does.showChanges(file.path) } satisfies MenuItem]
      : []),
    {
      group: 'edit',
      label: 'Save',
      keys: 'Mod+S',
      disabled: file.dirty ? undefined : 'Nothing to save',
      run: () => does.save(file.path),
    },
    ...(does.discard
      ? [
          {
            group: 'edit',
            label: 'Discard unsaved edits',
            disabled: file.dirty ? undefined : 'Nothing to discard',
            run: () => does.discard!(file.path),
          } satisfies MenuItem,
        ]
      : []),
    ...reviewItems(file.path, { agentLines: file.agentLines, dirty: file.dirty, agentName: about.agentName }, does),
    ...pathItems(about.cwd, file.path, copy),
    ...attachItem(does.attach && (() => does.attach!(file.path))),
    ...(does.split
      ? [
          {
            group: 'view',
            label: 'Split to the right',
            keys: 'Mod+\\',
            run: () => does.split!(file.path, 'right'),
          } satisfies MenuItem,
          { group: 'view', label: 'Split down', run: () => does.split!(file.path, 'down') } satisfies MenuItem,
        ]
      : []),
    ...(does.reopen
      ? [
          {
            group: 'view',
            label: 'Open the closed tab again',
            keys: 'Mod+Shift+T',
            disabled: does.reopen.can ? undefined : 'No tab was closed',
            run: () => does.reopen!.run(),
          } satisfies MenuItem,
        ]
      : []),
    closing('Close', 'this'),
    closing('Close the others', 'others', 'No other file is open'),
    closing('Close the ones to the right', 'right', 'No file is open to the right'),
    closing('Close the saved ones', 'saved', 'Every open file has edits that are not saved'),
    closing('Close all', 'all'),
  ];
}
