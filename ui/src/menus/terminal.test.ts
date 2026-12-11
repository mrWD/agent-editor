import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import { shellItems, terminalItems } from './terminal';

const shape = (items: MenuItem[]) =>
  arrange(items)
    .map((row) => (row.kind === 'separator' ? '|' : row.item.label))
    .join(' ');
const byName = (items: MenuItem[], label: string) => {
  const found = items.find((item) => item.label === label);
  if (!found) throw new Error(`No item "${label}"`);
  return found;
};
const noop = () => {};

describe('the menus of the terminal', () => {
  const does = { copy: noop, paste: noop, selectAll: noop, clear: noop };

  it('list the clipboard and "Clear"; copy says what it waits for', () => {
    const items = terminalItems({ selection: false, alive: true, paste: true }, does);
    expect(shape(items)).toBe('Copy Paste Select all | Clear');
    expect(byName(items, 'Copy').disabled).toBe('Nothing is selected');
    expect(byName(terminalItems({ selection: true, alive: true, paste: true }, does), 'Copy').disabled).toBeUndefined();
  });

  it('do not paste into a terminal whose program has ended, and leave "Paste" out where it cannot work', () => {
    expect(byName(terminalItems({ selection: false, alive: false, paste: true }, does), 'Paste').disabled).toBe(
      'Nothing runs here to paste into',
    );
    expect(terminalItems({ selection: false, alive: true, paste: false }, does).map((item) => item.label)).toEqual([
      'Copy',
      'Select all',
      'Clear',
    ]);
  });

  it('offer what was printed for the message, where there is an agent to write to', () => {
    let added = 0;
    const items = terminalItems(
      { selection: false, alive: true, paste: true },
      { ...does, attach: () => void added++ },
    );
    expect(shape(items)).toBe('Copy Paste Select all | Add the output to your message | Clear');
    void byName(items, 'Add the output to your message').run();
    expect(added).toBe(1);
  });

  it('offer a new terminal and closing this one on its tab; showing it when it is behind', () => {
    expect(shape(shellItems({ add: noop, close: noop }))).toBe('New terminal | Close this terminal');
    expect(shape(shellItems({ add: noop, close: noop, show: noop }))).toBe(
      'Show this terminal | New terminal | Close this terminal',
    );
  });
});
