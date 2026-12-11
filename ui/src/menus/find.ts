import { copyText } from '../core/clipboard';
import type { MenuItem } from '../core/menu';
import { pathItems } from './files';

/**
 * What a right click offers in the search of the whole project: on a line
 * that was found, and on the file a group of them is in.
 */

/** What the list of results does for its menus. */
export type FoundDoes = {
  /** Opens the file: at the match for a line, at its first match for a file. */
  open: () => void;
  /** Replaces the match, or every match of the file. Left out while there is nothing to replace with. */
  replace?: () => unknown;
  /** Takes the line or the file out of the list, until something else is looked for. */
  leaveOut: () => void;
  copy?: (text: string) => unknown;
};

/** The items of one line that was found. */
export function matchItems(found: { path: string; text: string }, cwd: string, does: FoundDoes): MenuItem[] {
  const copy = does.copy ?? copyText;
  return [
    { group: 'open', label: 'Open', run: does.open },
    ...(does.replace ? [{ group: 'edit', label: 'Replace', run: does.replace } satisfies MenuItem] : []),
    { group: 'clipboard', label: 'Copy the line', run: () => copy(found.text) },
    ...pathItems(cwd, found.path, copy),
    { group: 'view', label: 'Leave it out of the list', run: does.leaveOut },
  ];
}

/** The items of a file with matches. */
export function foundFileItems(path: string, cwd: string, does: FoundDoes): MenuItem[] {
  const copy = does.copy ?? copyText;
  return [
    { group: 'open', label: 'Open', run: does.open },
    ...(does.replace
      ? [{ group: 'edit', label: 'Replace all in this file', run: does.replace } satisfies MenuItem]
      : []),
    ...pathItems(cwd, path, copy),
    { group: 'view', label: 'Leave the file out of the list', run: does.leaveOut },
  ];
}
