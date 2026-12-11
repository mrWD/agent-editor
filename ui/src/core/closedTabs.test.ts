import { describe, expect, it } from 'vitest';
import { forgetClosed, hasClosed, isReopenKey, MOST_CLOSED, noteClosed, takeClosed } from './closedTabs';

const nothingOpen = () => false;
const key = (over: Partial<Parameters<typeof isReopenKey>[0]>) => ({
  key: 'T',
  code: 'KeyT',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: true,
  ...over,
});

describe('the tabs that were closed', () => {
  it('come back the last one first, each once', () => {
    noteClosed('t1', { path: 'a.ts', pane: 'p1' });
    noteClosed('t1', { path: 'b.ts', pane: 'p1' });
    expect(hasClosed('t1', nothingOpen)).toBe(true);
    expect(takeClosed('t1', nothingOpen)).toEqual({ path: 'b.ts', pane: 'p1' });
    expect(takeClosed('t1', nothingOpen)).toEqual({ path: 'a.ts', pane: 'p1' });
    expect(takeClosed('t1', nothingOpen)).toBeUndefined();
    expect(hasClosed('t1', nothingOpen)).toBe(false);
  });

  it('a tab closed twice is remembered once, as the one closed last', () => {
    noteClosed('t2', { path: 'a.ts', pane: 'p1' });
    noteClosed('t2', { path: 'b.ts', pane: 'p1' });
    noteClosed('t2', { path: 'a.ts', pane: 'p1' });
    expect(takeClosed('t2', nothingOpen)?.path).toBe('a.ts');
    expect(takeClosed('t2', nothingOpen)?.path).toBe('b.ts');
    expect(takeClosed('t2', nothingOpen)).toBeUndefined();
  });

  it('one that was opened again by hand is passed over, and each task has its own', () => {
    noteClosed('t3', { path: 'a.ts', pane: 'p1' });
    noteClosed('t3', { path: 'b.ts', pane: 'p1' });
    noteClosed('other', { path: 'c.ts', pane: 'p1' });
    const open = (tab: { path: string }) => tab.path === 'b.ts';
    expect(hasClosed('t3', open)).toBe(true);
    expect(takeClosed('t3', open)?.path).toBe('a.ts');
    expect(takeClosed('t3', open)).toBeUndefined();
    expect(takeClosed('other', nothingOpen)?.path).toBe('c.ts');
  });

  it('the same file closed in two panes comes back in each', () => {
    noteClosed('t4', { path: 'a.ts', pane: 'p1' });
    noteClosed('t4', { path: 'a.ts', pane: 'p2' });
    expect(takeClosed('t4', nothingOpen)).toEqual({ path: 'a.ts', pane: 'p2' });
    expect(takeClosed('t4', nothingOpen)).toEqual({ path: 'a.ts', pane: 'p1' });
  });

  it('files that are gone are forgotten, and only so many are remembered', () => {
    noteClosed('t5', { path: 'a.ts', pane: 'p1' });
    noteClosed('t5', { path: 'b.ts', pane: 'p1' });
    forgetClosed('t5', ['b.ts']);
    expect(takeClosed('t5', nothingOpen)?.path).toBe('a.ts');
    for (let n = 0; n < MOST_CLOSED + 5; n++) noteClosed('t6', { path: `f${n}.ts`, pane: 'p1' });
    let count = 0;
    while (takeClosed('t6', nothingOpen)) count++;
    expect(count).toBe(MOST_CLOSED);
  });
});

describe('the key that opens the closed tab again', () => {
  it('is ⇧⌘T on a Mac and Ctrl+Shift+T elsewhere, by letter or by place', () => {
    expect(isReopenKey(key({ metaKey: true }), true)).toBe(true);
    expect(isReopenKey(key({ ctrlKey: true }), false)).toBe(true);
    // Another layout: the letter is not T, the key is the same.
    expect(isReopenKey(key({ metaKey: true, key: 'Е' }), true)).toBe(true);
    expect(isReopenKey(key({ metaKey: true, key: 't', code: '' }), true)).toBe(true);
  });

  it('is nothing without Shift, with Alt, or with the key of the other system', () => {
    expect(isReopenKey(key({ metaKey: true, shiftKey: false }), true)).toBe(false);
    expect(isReopenKey(key({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isReopenKey(key({ ctrlKey: true }), true)).toBe(false);
    expect(isReopenKey(key({ metaKey: true }), false)).toBe(false);
    expect(isReopenKey(key({ metaKey: true, key: 'f', code: 'KeyF' }), true)).toBe(false);
  });
});
