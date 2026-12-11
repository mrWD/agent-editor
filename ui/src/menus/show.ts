import {
  arrange,
  askedByKeys,
  asKeys,
  closeMenu,
  isMenuKey,
  keepsSystemMenu,
  openMenu,
  openMenuAt,
  type Field,
  type MenuItem,
} from '../core/menu';
import { clickedAt, generalItems } from './general';
import { listItems } from './tasks';

/**
 * Opening a menu: for a right click on a part of the interface that has
 * items of its own, for a right click anywhere else, and for the keys that
 * stand in for a right click.
 */

/** What was selected on the page when the button that asks for a menu went down: its text, and where it was. */
let selectedAtPress = '';
let rangesAtPress: Range[] = [];

/**
 * Notes what is selected as a button of the pointer goes down, to tell later what the press itself
 * selected, and to put back what the press took away.
 */
export function notePress() {
  const selection = window.getSelection();
  selectedAtPress = selection?.toString() ?? '';
  rangesAtPress = [];
  if (!selection || selection.isCollapsed) return;
  for (let at = 0; at < selection.rangeCount; at++) rangesAtPress.push(selection.getRangeAt(at).cloneRange());
}

/** The element a press landed on. */
const pressed = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target : target instanceof Node ? target.parentElement : null;

/**
 * WebKit takes the selection away when a press on text takes the keyboard from a button or a link
 * that had it, and only then says that a menu is asked for. On Linux a click alone gives a button the
 * keyboard, so there this is any right click on selected text that follows a click on a button. The
 * text the user selected is then selected again, when the press was on it or in the text it is part
 * of: that is the text "Copy" in the menu is about.
 */
function putBackWhatThePressTookAway(target: EventTarget | null) {
  const selection = window.getSelection();
  const first = rangesAtPress[0];
  if (!selection || !first || !selection.isCollapsed || askedByKeys()) return;
  const el = pressed(target);
  if (!el || !first.startContainer.isConnected || !first.endContainer.isConnected) return;
  const holder =
    first.commonAncestorContainer instanceof Element
      ? first.commonAncestorContainer
      : first.commonAncestorContainer.parentElement;
  if (!first.intersectsNode(el) && !holder?.contains(el)) return;
  selection.removeAllRanges();
  for (const range of rangesAtPress) selection.addRange(range);
}

/** Text that is read, and may be wanted a word at a time. */
const PROSE = '.md, .bubble, .thought, p, pre, blockquote, li, td, dd, .src';
/** What is pressed, not read. */
const PRESSED = 'button, a, summary, label, [role="tab"]';

/**
 * A Mac selects the word under a right click before it tells the page. In a text that is read
 * that is welcome: the word can be copied. On a button, a tab or the name of a file it is only a
 * mark that says nothing, and "Copy" in the menu would be about a word nobody chose. So a
 * selection that this very press made is taken away again, unless it is in such a text. What
 * the user selected themselves is never touched.
 */
function dropWhatThePressSelected(target: EventTarget | null) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || askedByKeys()) return;
  if (selection.toString() === selectedAtPress) return;
  const el = pressed(target);
  if (!el || el.closest('.cm-editor, .xterm')) return;
  if (el.closest(PRESSED) || !el.closest(PROSE)) selection.removeAllRanges();
}

/**
 * Shows the menu of a part of the interface where the pointer is, in place of
 * the system's. What any place offers (the selected text, a link, a block of
 * code) is added to `items`, unless the part looks after that itself
 * (`plain`). The innermost part that answers a click wins: a part around it
 * that is asked next finds the click answered and does nothing.
 */
export function showMenu(
  event: MouseEvent,
  items: MenuItem[],
  label: string,
  options: { plain?: boolean; at?: { x: number; y: number } | null; giveBack?: () => void } = {},
) {
  if (event.defaultPrevented) return;
  // A box to type into keeps the system's menu, also inside a part that has a menu of its own.
  if (leftToSystem(event)) return;
  event.preventDefault();
  putBackWhatThePressTookAway(event.target);
  dropWhatThePressSelected(event.target);
  const all = options.plain ? items : [...items, ...generalItems(clickedAt(event.target))];
  openMenuAt({
    // A part that knows better where its caret is says so; else the menu stands where the click was.
    x: options.at?.x ?? event.clientX,
    y: options.at?.y ?? event.clientY,
    rows: arrange(all),
    label,
    byKeys: askedByKeys(),
    opener: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    giveBack: options.giveBack,
  });
}

/** Reads off the page what `keepsSystemMenu` wants to know. */
export function fieldAt(target: EventTarget | null): Field | null {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const box = el?.closest<HTMLElement>('input, textarea, [contenteditable]:not([contenteditable="false"])');
  if (!box) return null;
  return {
    tag: box.tagName,
    type: box instanceof HTMLInputElement ? box.type.toLowerCase() : '',
    editable: box.isContentEditable,
    // The text of the code and the box a terminal reads its keys from. A box of the editor's
    // own panels, such as the one "Find" types into, is a plain box like any other.
    ours: box.classList.contains('cm-content') || box.closest('.xterm') !== null,
  };
}

/** True when a right click landed where the system's own menu is the right one. */
export const leftToSystem = (event: MouseEvent): boolean => keepsSystemMenu(fieldAt(event.target));

/**
 * A right click that no part of the interface answered. A box to type into
 * keeps the system's menu. Everywhere else the system's menu ("Back",
 * "Reload", "Ask Siri") says nothing about the editor and is not shown: a
 * link to a task gets the task's menu, selected text, a link or a block of
 * code get theirs, and where there is nothing to offer nothing opens.
 */
export function answerElsewhere(event: MouseEvent) {
  if (event.defaultPrevented) return;
  // A right click on the menu itself leaves the menu as it is.
  if (event.target instanceof Element && event.target.closest('.menu')) {
    event.preventDefault();
    return;
  }
  if (leftToSystem(event)) {
    closeMenu();
    return;
  }
  putBackWhatThePressTookAway(event.target);
  dropWhatThePressSelected(event.target);
  const { items, label } = listItems(event.target);
  if (items.length > 0) {
    showMenu(event, items, label);
    return;
  }
  const general = generalItems(clickedAt(event.target));
  if (general.length > 0) {
    showMenu(event, general, 'Selection', { plain: true });
    return;
  }
  event.preventDefault();
  closeMenu();
}

/** Where a menu opened from the keyboard stands: at the caret when there is one in what has the keyboard, else at its lower left. */
function keyboardPoint(el: Element): { x: number; y: number } {
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0 && el.contains(selection.focusNode)) {
    const range = selection.getRangeAt(0).cloneRange();
    // The end of the selection the caret is at.
    range.collapse(!(selection.focusNode === range.endContainer && selection.focusOffset === range.endOffset));
    const caret = range.getClientRects()[0] ?? range.getBoundingClientRect();
    if (caret && (caret.width > 0 || caret.height > 0)) return { x: caret.left, y: caret.bottom };
  }
  const box = el.getBoundingClientRect();
  return { x: box.left + Math.min(24, box.width / 2), y: box.bottom - Math.min(4, box.height / 2) };
}

/**
 * The Menu key or Shift+F10 was pressed: a right click is made up for what
 * has the keyboard, so every part of the interface answers it the way it
 * answers the pointer. Gives `true` when the key was taken.
 */
export function answerKey(event: KeyboardEvent): boolean {
  if (!isMenuKey(event)) return false;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return false;
  // The menu is open and has the keyboard: the key is not for what is under it.
  if (openMenu() && active.closest('.menu')) return false;
  const terminal = active.closest('.xterm');
  // In a terminal Shift+F10 is a key of the program that runs there. The Menu key is nobody's.
  if (terminal && event.key === 'F10') return false;
  if (keepsSystemMenu(fieldAt(active))) return false;
  event.preventDefault();
  event.stopPropagation();
  // The terminal reads a right click on itself as "select the word under the pointer"; the click goes to what holds it.
  const target = terminal?.parentElement ?? active;
  const at = keyboardPoint(active);
  asKeys(() =>
    target.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 2 }),
    ),
  );
  return true;
}
