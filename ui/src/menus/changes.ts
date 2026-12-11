import { copyText } from '../core/clipboard';
import type { MenuItem } from '../core/menu';
import { fullPath } from './files';

/**
 * What a right click offers in the Changes view: on a file that is not
 * committed, on one of its changes and on a line of it, and on a commit.
 *
 * What cannot be taken back is never done from the menu at once. The row has
 * a button for it that asks "really?" on its first press; the menu makes that
 * first press and hands the keyboard to the button, where the second press
 * is the user's.
 */

type Copy = (text: string) => unknown;

/**
 * Presses the button a row has for its own heavy move, as a first press: a
 * button that asks before it acts is left asking. Gives the button, so the
 * keyboard can go to it.
 */
export function pressOwn(row: Element | null): HTMLElement | null {
  const button = row?.querySelector<HTMLButtonElement>(':scope > button.btn') ?? null;
  if (button && !button.disabled && !button.classList.contains('armed')) button.click();
  return button;
}

/** Why the row's own button cannot be pressed now, if it cannot. */
const busyWith = (busy: boolean): string | undefined => (busy ? 'Wait until what is under way has ended' : undefined);

/** A file that is not committed. */
export function changedFileItems(
  file: { path: string; kind: string },
  about: {
    cwd: string;
    selected: boolean;
    ticked: boolean;
    busy: boolean;
    /** Why nothing can be reverted at all, such as a repository without a first commit. */
    noRevert?: string;
  },
  does: {
    show: () => void;
    openInEditor: () => void;
    tick: () => void;
    /** The first press of the row's "Revert". */
    askRevert: () => HTMLElement | null;
    copy?: Copy;
  },
): MenuItem[] {
  const copy = does.copy ?? copyText;
  const items: MenuItem[] = [];
  if (!about.selected) items.push({ group: 'open', label: 'Show its changes', run: does.show });
  if (file.kind !== 'deleted') items.push({ group: 'open', label: 'Open in the editor', run: does.openInEditor });
  items.push({
    group: 'edit',
    label: about.ticked ? 'Leave it out of the commit' : 'Put it into the commit',
    run: does.tick,
  });
  items.push({ group: 'clipboard', label: 'Copy the path', run: () => copy(fullPath(about.cwd, file.path)) });
  items.push({ group: 'clipboard', label: 'Copy the path from the project', run: () => copy(file.path) });
  items.push({
    group: 'danger',
    label: 'Revert…',
    disabled: about.noRevert ?? busyWith(about.busy),
    run: does.askRevert,
  });
  return items;
}

/** One change of a file (a hunk), and a line of it when the click was on a line. */
export function changeItems(
  about: {
    ticked: boolean;
    busy: boolean;
    agentName: string;
    /** Nobody but the user works on the task: there is no agent to ask. */
    byHand?: boolean;
    /** The line that was clicked; `null` on the bar over the change. */
    line: { text: string; deleted: boolean } | null;
    /** The file is still there to open. */
    opens: boolean;
    /** Why nothing can be reverted at all, such as a repository without a first commit. */
    noRevert?: string;
  },
  does: {
    tick: () => void;
    openInEditor: () => void;
    ask: () => void;
    /** The first press of "Revert this change". */
    askRevert: () => HTMLElement | null;
    copy?: Copy;
  },
): MenuItem[] {
  const copy = does.copy ?? copyText;
  const items: MenuItem[] = [];
  if (about.opens) {
    items.push({
      group: 'open',
      label: about.line && !about.line.deleted ? 'Open in the editor at this line' : 'Open in the editor',
      run: does.openInEditor,
    });
  }
  items.push({
    group: 'edit',
    label: about.ticked ? 'Leave this change out of the commit' : 'Put this change into the commit',
    run: does.tick,
  });
  if (about.line) {
    const { text } = about.line;
    items.push({ group: 'clipboard', label: 'Copy the line', run: () => copy(text) });
    if (!about.byHand) {
      items.push({ group: 'agent', label: `Ask ${about.agentName} about this line`, run: does.ask });
    }
  }
  items.push({
    group: 'danger',
    label: 'Revert this change…',
    disabled: about.noRevert ?? busyWith(about.busy),
    run: does.askRevert,
  });
  return items;
}

/** A commit of the branch: one that waits for a push can be undone, a pushed one reverted. */
export function commitItems(
  made: { hash: string; subject: string; pushed: boolean },
  about: { busy: boolean; newest: boolean },
  does: {
    show: () => void;
    /** A press of the row's own button: "Undo" at once, "Revert" after it has asked. */
    pressOwn: () => HTMLElement | null;
    copy?: Copy;
  },
): MenuItem[] {
  const copy = does.copy ?? copyText;
  return [
    { group: 'open', label: 'Show what it changed', run: does.show },
    { group: 'clipboard', label: 'Copy its hash', run: () => copy(made.hash) },
    { group: 'clipboard', label: 'Copy its subject', run: () => copy(made.subject) },
    made.pushed
      ? { group: 'danger', label: 'Revert…', disabled: busyWith(about.busy), run: does.pressOwn }
      : {
          group: 'danger',
          label: 'Undo',
          disabled: busyWith(about.busy) ?? (about.newest ? undefined : 'Undo the commits above this one first'),
          run: does.pressOwn,
        },
  ];
}

/** The bar over the change a line of the diff belongs to. */
export function barOf(row: Element): Element | null {
  let at: Element | null = row;
  while (at && !at.classList.contains('hunk-bar')) at = at.previousElementSibling;
  return at;
}
