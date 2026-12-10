import { describe, expect, it } from 'vitest';
import {
  arrange,
  byLetter,
  closeMenu,
  edge,
  isMenuKey,
  keepsSystemMenu,
  keysShown,
  keysSpoken,
  menuNote,
  openMenu,
  openMenuAt,
  place,
  runItem,
  sayNote,
  step,
  type MenuGroup,
  type MenuItem,
  type MenuRow,
} from './menu';

const item = (label: string, group: MenuGroup = 'open', more: Partial<MenuItem> = {}): MenuItem => ({
  group,
  label,
  run: () => {},
  ...more,
});
/** A menu as a line of text: names of items, with "|" for a separator. */
const shape = (rows: MenuRow[]) => rows.map((row) => (row.kind === 'separator' ? '|' : row.item.label)).join(' ');

describe('the layout of a menu', () => {
  it('puts the groups in one order everywhere, whatever order the items were given in', () => {
    const rows = arrange([
      item('Delete…', 'danger'),
      item('Copy the path', 'clipboard'),
      item('Open', 'open'),
      item('Find…', 'view'),
      item('Ask the agent', 'agent'),
      item('Rename…', 'edit'),
      item('New file…', 'create'),
    ]);
    expect(shape(rows)).toBe('Open | New file… | Rename… | Copy the path | Ask the agent | Find… | Delete…');
  });

  it('keeps the order inside a group and draws one line between two groups', () => {
    const rows = arrange([
      item('Cut', 'clipboard'),
      item('Open'),
      item('Copy', 'clipboard'),
      item('Paste', 'clipboard'),
    ]);
    expect(shape(rows)).toBe('Open | Cut Copy Paste');
  });

  it('draws no line at the ends, and none for a group that is empty', () => {
    expect(shape(arrange([item('Copy', 'clipboard')]))).toBe('Copy');
    expect(shape(arrange([item('Open'), item('Delete…', 'danger')]))).toBe('Open | Delete…');
    expect(arrange([])).toEqual([]);
  });

  it('shows an item once when two parts of the interface both offer it', () => {
    expect(shape(arrange([item('Copy', 'clipboard'), item('Copy', 'clipboard'), item('Copy', 'edit')]))).toBe(
      'Copy | Copy',
    );
  });
});

describe('where a menu stands', () => {
  const room = { width: 1000, height: 700 };
  const size = { width: 200, height: 300 };

  it('has its corner at the pointer when there is room', () => {
    expect(place({ x: 100, y: 120 }, size, room)).toEqual({ left: 100, top: 120, maxHeight: null });
  });

  it('opens to the left of the pointer near the right edge, and upwards near the bottom', () => {
    expect(place({ x: 950, y: 120 }, size, room).left).toBe(750);
    expect(place({ x: 100, y: 650 }, size, room).top).toBe(350);
  });

  it('is moved inside where it fits on neither side of the pointer', () => {
    const narrow = { width: 300, height: 700 };
    const at = place({ x: 150, y: 10 }, size, narrow);
    expect(at.left).toBe(narrow.width - 8 - size.width);
    expect(at.left + size.width).toBeLessThanOrEqual(narrow.width - 8);
  });

  it('never leaves the window, wherever it is asked for', () => {
    for (const x of [0, 3, 500, 995, 1000]) {
      for (const y of [0, 5, 350, 699]) {
        const at = place({ x, y }, size, room);
        expect(at.left).toBeGreaterThanOrEqual(8);
        expect(at.top).toBeGreaterThanOrEqual(8);
        expect(at.left + size.width).toBeLessThanOrEqual(room.width - 8);
        expect(at.top + size.height).toBeLessThanOrEqual(room.height - 8);
      }
    }
  });

  it('gets a height and scrolls when it is taller than the window', () => {
    const at = place({ x: 100, y: 300 }, { width: 200, height: 900 }, room);
    expect(at).toEqual({ left: 100, top: 8, maxHeight: 684 });
  });
});

describe('the keyboard in a menu', () => {
  const rows = arrange([
    item('Open'),
    item('Copy', 'clipboard', { disabled: 'Nothing is selected' }),
    item('Copy the path', 'clipboard'),
    item('Delete…', 'danger'),
  ]);
  // Open | Copy "Copy the path" | Delete…  →  rows 0, 2, 3, 5 are items.

  it('goes down and up past the lines, and round the ends', () => {
    expect(step(rows, null, 1)).toBe(0);
    expect(step(rows, 0, 1)).toBe(2);
    expect(step(rows, 3, 1)).toBe(5);
    expect(step(rows, 5, 1)).toBe(0);
    expect(step(rows, null, -1)).toBe(5);
    expect(step(rows, 0, -1)).toBe(5);
    expect(step(rows, 5, -1)).toBe(3);
  });

  it('stops at an item that cannot be chosen: that is where its reason is read', () => {
    expect(step(rows, 0, 1)).toBe(2);
    expect(rows[2]).toMatchObject({ kind: 'item', item: { disabled: 'Nothing is selected' } });
  });

  it('goes to the first and the last item with Home and End', () => {
    expect(edge(rows, 'first')).toBe(0);
    expect(edge(rows, 'last')).toBe(5);
  });

  it('goes to the next item that starts with the letter typed, round the end', () => {
    expect(byLetter(rows, null, 'c')).toBe(2);
    expect(byLetter(rows, 2, 'c')).toBe(3);
    expect(byLetter(rows, 3, 'C')).toBe(2);
    expect(byLetter(rows, 0, 'd')).toBe(5);
    expect(byLetter(rows, 0, 'x')).toBeNull();
    expect(byLetter(rows, 0, ' ')).toBeNull();
  });

  it('has nowhere to go in a menu without items', () => {
    expect(step([], null, 1)).toBeNull();
    expect(edge([{ kind: 'separator' }], 'first')).toBeNull();
  });
});

describe('the keys of an item', () => {
  it('are written the way the system writes them', () => {
    expect(keysShown('Mod+K', true)).toBe('⌘K');
    expect(keysShown('Mod+Shift+F', true)).toBe('⇧⌘F');
    expect(keysShown('F12', true)).toBe('F12');
    expect(keysShown('Mod+K', false)).toBe('Ctrl+K');
    expect(keysShown('Mod+Shift+F', false)).toBe('Ctrl+Shift+F');
    expect(keysShown('Shift+F10', false)).toBe('Shift+F10');
  });

  it('are told to a screen reader in its own words', () => {
    expect(keysSpoken('Mod+K', true)).toBe('Meta+K');
    expect(keysSpoken('Mod+K', false)).toBe('Control+K');
    expect(keysSpoken('F12', false)).toBe('F12');
  });
});

describe('opening and closing', () => {
  const at = { x: 1, y: 2, label: 'File', byKeys: false, opener: null };

  it('does not open a menu that has nothing in it', () => {
    openMenuAt({ ...at, rows: [] });
    expect(openMenu()).toBeNull();
    openMenuAt({ ...at, rows: arrange([item('Open')]) });
    expect(openMenu()?.label).toBe('File');
    closeMenu();
    expect(openMenu()).toBeNull();
  });

  it('replaces the menu that is open', () => {
    openMenuAt({ ...at, rows: arrange([item('Open')]) });
    openMenuAt({ ...at, label: 'Terminal', rows: arrange([item('Clear', 'view')]) });
    expect(openMenu()?.label).toBe('Terminal');
    closeMenu();
  });
});

describe('what an item could not do', () => {
  it('is said, whether it failed at once or later', async () => {
    sayNote(null);
    runItem(
      item('Paste', 'clipboard', {
        run: () => {
          throw new Error('There is no text on the clipboard.');
        },
      }),
    );
    expect(menuNote()).toBe('There is no text on the clipboard.');

    sayNote(null);
    runItem(item('Archive', 'danger', { run: () => Promise.reject(new Error('The core said no.')) }));
    await Promise.resolve();
    await Promise.resolve();
    expect(menuNote()).toBe('The core said no.');
    sayNote(null);
  });

  it('says nothing when the item did its work', async () => {
    sayNote(null);
    runItem(item('Copy', 'clipboard', { run: () => Promise.resolve() }));
    await Promise.resolve();
    expect(menuNote()).toBeNull();
  });
});

describe("where the system's own menu stays", () => {
  const field = (tag: string, more: Partial<{ type: string; editable: boolean; ours: boolean }> = {}) => ({
    tag,
    type: '',
    editable: false,
    ours: false,
    ...more,
  });

  it('stays in a plain box to type into', () => {
    expect(keepsSystemMenu(field('TEXTAREA'))).toBe(true);
    for (const type of ['', 'text', 'search', 'url', 'email', 'password', 'number']) {
      expect(keepsSystemMenu(field('INPUT', { type })), type).toBe(true);
    }
    expect(keepsSystemMenu(field('DIV', { editable: true }))).toBe(true);
  });

  it('is not shown on a tick box, a button or plain text', () => {
    for (const type of ['checkbox', 'radio', 'range', 'file', 'color']) {
      expect(keepsSystemMenu(field('INPUT', { type })), type).toBe(false);
    }
    expect(keepsSystemMenu(null)).toBe(false);
  });

  it('is not shown in the code editor or the terminal, which take text but have menus of their own', () => {
    expect(keepsSystemMenu(field('DIV', { editable: true, ours: true }))).toBe(false);
    expect(keepsSystemMenu(field('TEXTAREA', { ours: true }))).toBe(false);
  });
});

describe('the keys that ask for a menu', () => {
  const key = (
    name: string,
    more: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {},
  ) => ({
    key: name,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...more,
  });

  it('are the Menu key and Shift+F10', () => {
    expect(isMenuKey(key('ContextMenu'))).toBe(true);
    expect(isMenuKey(key('F10', { shiftKey: true }))).toBe(true);
  });

  it('are nothing else', () => {
    expect(isMenuKey(key('F10'))).toBe(false);
    expect(isMenuKey(key('F10', { shiftKey: true, ctrlKey: true }))).toBe(false);
    expect(isMenuKey(key('ContextMenu', { metaKey: true }))).toBe(false);
    expect(isMenuKey(key('Enter'))).toBe(false);
  });
});
