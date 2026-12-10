import { createSignal } from 'solid-js';

/**
 * The context menu of the editor, as plain data: what a right click offers,
 * how it is laid out, where it stands and how the keyboard moves through it.
 * The component that draws it is `ContextMenu`; what each part of the
 * interface offers is in `menus/`.
 */

/**
 * The groups of a menu, in the order they stand in every menu, with a line
 * between two groups: going somewhere first, making something new, changing
 * what is there, the clipboard, the agent, how things are shown, and what
 * cannot be taken back last. The same order everywhere is what lets the eye
 * find "Copy" or "Delete" without reading.
 */
export const GROUPS = ['open', 'create', 'edit', 'clipboard', 'agent', 'view', 'danger'] as const;
export type MenuGroup = (typeof GROUPS)[number];

/** One line of a menu. An item of the group `danger` is drawn as one that cannot be taken back. */
export type MenuItem = {
  group: MenuGroup;
  label: string;
  /** The keys that do the same, as `Mod+K`, `Shift+F10` or `F12`. `Mod` is ⌘ on a Mac and Ctrl elsewhere. */
  keys?: string;
  /** Why the item cannot be chosen right now. It is still listed, so the user learns that it exists and what it waits for. */
  disabled?: string;
  /**
   * Does it. The menu is closed and the keyboard is back where it was before this is called.
   * An element given back gets the keyboard next: a button that asks "really?", for one.
   * What goes wrong, at once or later, is said in a line at the foot of the window.
   */
  run: () => unknown;
};

/** A menu as it is drawn: its items, with a line wherever a new group begins. */
export type MenuRow = { kind: 'item'; item: MenuItem } | { kind: 'separator' };

/**
 * Lays the items out: by group, in the order of `GROUPS`, each group in the
 * order its items were given, with one separator between two groups that both
 * hold something. An item listed twice in a group is shown once.
 */
export function arrange(items: MenuItem[]): MenuRow[] {
  const rows: MenuRow[] = [];
  for (const group of GROUPS) {
    const seen = new Set<string>();
    const own = items.filter((item) => {
      if (item.group !== group || seen.has(item.label)) return false;
      seen.add(item.label);
      return true;
    });
    if (own.length === 0) continue;
    if (rows.length > 0) rows.push({ kind: 'separator' });
    for (const item of own) rows.push({ kind: 'item', item });
  }
  return rows;
}

/** A width and a height, of the menu or of the window. */
export type Size = { width: number; height: number };

/** How far the menu stays from the edges of the window. */
const EDGE = 8;

/**
 * Where a menu of `size` stands when it is asked for at `at`, in a window of
 * `room`. Its corner is at the pointer; near the right or the bottom edge it
 * opens to the other side of the pointer, and where it fits on neither side
 * it is moved to lie inside. A menu taller than the window gets a height and
 * scrolls.
 */
export function place(
  at: { x: number; y: number },
  size: Size,
  room: Size,
): { left: number; top: number; maxHeight: number | null } {
  const along = (start: number, length: number, limit: number): number => {
    if (start + length <= limit - EDGE) return Math.max(EDGE, start);
    // To the other side of the pointer, when that side has the room. The pointer may be at the very edge.
    const end = Math.min(start, limit - EDGE);
    if (end - length >= EDGE) return end - length;
    return Math.max(EDGE, limit - EDGE - length);
  };
  const tallest = room.height - 2 * EDGE;
  const height = Math.min(size.height, tallest);
  return {
    left: Math.round(along(at.x, size.width, room.width)),
    top: Math.round(along(at.y, height, room.height)),
    maxHeight: size.height > tallest ? tallest : null,
  };
}

const isItem = (row: MenuRow | undefined): boolean => row?.kind === 'item';

/**
 * The row the keyboard goes to from `from` with an arrow: the next item down
 * or up, past the separators, round the ends. From nowhere, down is the first
 * item and up the last. An item that cannot be chosen is a stop too: that is
 * where its reason is read. `null` when the menu has no items.
 */
export function step(rows: MenuRow[], from: number | null, by: 1 | -1): number | null {
  const count = rows.length;
  if (!rows.some(isItem)) return null;
  let index = from === null ? (by === 1 ? -1 : count) : from;
  for (let tried = 0; tried < count; tried++) {
    index = (index + by + count) % count;
    if (isItem(rows[index])) return index;
  }
  return null;
}

/** The first or the last item, for Home and End. */
export function edge(rows: MenuRow[], which: 'first' | 'last'): number | null {
  return which === 'first' ? step(rows, null, 1) : step(rows, null, -1);
}

/**
 * The next item after `from` whose name starts with the letter typed, round
 * the end: typing "c" again goes from "Copy" to "Copy path". `null` when no
 * item starts with it.
 */
export function byLetter(rows: MenuRow[], from: number | null, letter: string): number | null {
  const wanted = letter.toLocaleLowerCase();
  if (wanted.trim() === '') return null;
  const count = rows.length;
  const start = from ?? -1;
  for (let tried = 1; tried <= count; tried++) {
    const index = (start + tried + count) % count;
    const row = rows[index];
    if (row?.kind === 'item' && row.item.label.toLocaleLowerCase().startsWith(wanted)) return index;
  }
  return null;
}

const MAC_SIGNS: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃' };
/** The order a Mac writes its modifier keys in. */
const MAC_ORDER = ['Ctrl', 'Alt', 'Shift', 'Mod'];

/** The keys of an item as the user reads them: `⇧⌘F` on a Mac, `Ctrl+Shift+F` elsewhere. */
export function keysShown(keys: string, mac: boolean): string {
  const parts = keys.split('+');
  const key = parts.pop() ?? '';
  if (!mac) return [...parts.map((part) => (part === 'Mod' ? 'Ctrl' : part)), key].join('+');
  const signs = MAC_ORDER.filter((name) => parts.includes(name)).map((name) => MAC_SIGNS[name]);
  return `${signs.join('')}${key}`;
}

/** The keys of an item as a screen reader is told them, in the words of `aria-keyshortcuts`. */
export function keysSpoken(keys: string, mac: boolean): string {
  const names: Record<string, string> = { Mod: mac ? 'Meta' : 'Control', Ctrl: 'Control' };
  return keys
    .split('+')
    .map((part) => names[part] ?? part)
    .join('+');
}

/** True on a Mac, where the key next to the space bar is ⌘. */
export const onMac = (): boolean => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** A menu that is open. */
export type OpenMenu = {
  /** Where it was asked for, in the window. */
  x: number;
  y: number;
  rows: MenuRow[];
  /** What the menu is about, for a screen reader: "rateLimit.ts", "Terminal". */
  label: string;
  /** Opened from the keyboard: the first item has the keyboard at once. */
  byKeys: boolean;
  /** Where the keyboard was, and goes back to when the menu closes. */
  opener: HTMLElement | null;
  /**
   * How the keyboard is given back, for a part that has its own way: the code editor
   * puts its caret back where it was, which a plain `focus()` on it does not.
   */
  giveBack?: () => void;
};

const [menu, setMenu] = createSignal<OpenMenu | null>(null);

/** The menu that is open, or `null`. */
export const openMenu = menu;

/** Opens a menu in place of the one that is open, if any. A menu without items is not opened. */
export function openMenuAt(next: OpenMenu) {
  setMenu(next.rows.some(isItem) ? next : null);
}

/**
 * Closes the menu. The keyboard goes back to where it was when the menu was
 * opened, unless it was taken elsewhere meanwhile (`focusBack` false).
 */
export function closeMenu(focusBack = true) {
  const open = menu();
  if (!open) return;
  setMenu(null);
  if (!focusBack) return;
  if (open.giveBack) open.giveBack();
  else if (open.opener?.isConnected) open.opener.focus();
}

// ----- a line at the foot of the window, for what a menu could not do -----

const [note, setNote] = createSignal<string | null>(null);
let noteTimer: ReturnType<typeof setTimeout> | undefined;

/** What the last item chosen could not do, for a few seconds. */
export const menuNote = note;

/** Says something at the foot of the window, in place of what is said there now. `null` takes it away. */
export function sayNote(text: string | null) {
  clearTimeout(noteTimer);
  setNote(text);
  if (text !== null) noteTimer = setTimeout(() => setNote(null), 6000);
}

/**
 * Does what an item stands for. Nothing an item does may fail without a word:
 * what goes wrong, now or when a promise ends, is said in the note.
 */
export function runItem(item: MenuItem) {
  const report = (error: unknown) => sayNote(error instanceof Error ? error.message : String(error));
  try {
    const result = item.run();
    if (typeof HTMLElement !== 'undefined' && result instanceof HTMLElement) result.focus();
    else if (result instanceof Promise) result.catch(report);
  } catch (error) {
    report(error);
  }
}

// ----- menus opened from the keyboard -----

/** Set while a right click is made up for the Menu key or Shift+F10, so the menu knows to take the keyboard. */
let fromKeys = false;

/** True while the `contextmenu` being handled was made for a key press, not sent by a pointer. */
export const askedByKeys = (): boolean => fromKeys;

/** Runs `send`, which sends a `contextmenu` event, as one asked for from the keyboard. */
export function asKeys(send: () => void) {
  fromKeys = true;
  try {
    send();
  } finally {
    fromKeys = false;
  }
}

// ----- where the system's own menu stays, and the keys that ask for a menu -----

/** What is known of a place that was clicked, as far as "whose menu belongs here" goes. */
export type Field = {
  tag: string;
  /** The `type` of an `input`. */
  type: string;
  editable: boolean;
  /** Inside the code editor or the terminal, which have menus of their own. */
  ours: boolean;
};

const TEXT_INPUTS = new Set(['', 'text', 'search', 'url', 'email', 'tel', 'password', 'number']);

/**
 * True where the system's own menu is the right one: a plain box to type
 * into, where it brings spelling, paste and the rest of what the system knows
 * about text. The code editor and the terminal take text too, but they are
 * not such boxes and have menus of their own.
 */
export function keepsSystemMenu(field: Field | null): boolean {
  if (!field || field.ours) return false;
  if (field.tag === 'TEXTAREA') return true;
  if (field.tag === 'INPUT') return TEXT_INPUTS.has(field.type);
  return field.editable;
}

/** True for the keys that stand in for a right click: the Menu key, and Shift+F10. */
export function isMenuKey(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  return event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
}
