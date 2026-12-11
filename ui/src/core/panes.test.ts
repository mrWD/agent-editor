import { describe, expect, it } from 'vitest';
import {
  evenSash,
  gridFrom,
  mapPane,
  moveSash,
  pane,
  paneNextTo,
  panesOf,
  panesWith,
  rectsOf,
  sashesOf,
  split,
  withTab,
  withTabInstead,
  without,
  withoutEmpty,
  withoutTab,
  zoneAt,
  zoneRect,
  type Grid,
} from './panes';

const ids = (grid: Grid) => panesOf(grid).map((one) => one.id);
const close = (rect: { left: number; top: number; width: number; height: number }) =>
  [rect.left, rect.top, rect.width, rect.height].map((value) => Math.round(value * 1000) / 1000);

describe('the tabs of a pane', () => {
  it('a pane starts with its first tab in front, or with the one named when it has it', () => {
    expect(pane('a', ['x', 'y']).current).toBe('x');
    expect(pane('a', ['x', 'y'], 'y').current).toBe('y');
    expect(pane('a', ['x'], 'gone').current).toBe('x');
    expect(pane('a').current).toBeNull();
  });

  it('a file is added at the end or at a place, comes to the front, and is never there twice', () => {
    const one = withTab(pane('a', ['x', 'y']), 'z');
    expect([one.tabs, one.current]).toEqual([['x', 'y', 'z'], 'z']);
    expect(withTab(one, 'x')).toEqual({ ...one, current: 'x' });
    expect(withTab(pane('a', ['x', 'y']), 'z', 1).tabs).toEqual(['x', 'z', 'y']);
  });

  it('closing the tab in front brings the one before it to the front', () => {
    expect(withoutTab(pane('a', ['x', 'y', 'z'], 'z'), 'z').current).toBe('y');
    expect(withoutTab(pane('a', ['x', 'y', 'z'], 'x'), 'x').current).toBe('y');
    expect(withoutTab(pane('a', ['x', 'y', 'z'], 'x'), 'z').current).toBe('x');
    expect(withoutTab(pane('a', ['x']), 'x')).toEqual({ kind: 'pane', id: 'a', tabs: [], current: null });
  });

  it('a file takes the tab of another in its place', () => {
    expect(withTabInstead(pane('a', ['x', 'y', 'z'], 'y'), 'y', 'w')).toEqual(pane('a', ['x', 'w', 'z'], 'w'));
    // The file is there already: the old tab goes, and it comes to the front.
    expect(withTabInstead(pane('a', ['x', 'y', 'z'], 'y'), 'y', 'x')).toEqual(pane('a', ['x', 'z'], 'x'));
  });
});

describe('cutting the area into panes', () => {
  it('a pane cut to the right shares its room with the new one', () => {
    const grid = split(pane('a', ['x']), 'a', 'right', pane('b', ['y']));
    expect(ids(grid)).toEqual(['a', 'b']);
    expect(close(rectsOf(grid).get('a')!)).toEqual([0, 0, 0.5, 1]);
    expect(close(rectsOf(grid).get('b')!)).toEqual([0.5, 0, 0.5, 1]);
  });

  it('left and up put the new pane first', () => {
    expect(ids(split(pane('a'), 'a', 'left', pane('b')))).toEqual(['b', 'a']);
    const grid = split(pane('a'), 'a', 'up', pane('b'));
    expect(close(rectsOf(grid).get('b')!)).toEqual([0, 0, 1, 0.5]);
    expect(close(rectsOf(grid).get('a')!)).toEqual([0, 0.5, 1, 0.5]);
  });

  it('in a row a third pane joins the row, and takes half of the pane it is cut from', () => {
    let grid = split(pane('a'), 'a', 'right', pane('b'));
    grid = split(grid, 'b', 'right', pane('c'));
    expect(grid).toMatchObject({ kind: 'split', dir: 'row', sizes: [0.5, 0.25, 0.25] });
    expect(ids(grid)).toEqual(['a', 'b', 'c']);
  });

  it('a cut across the row is a cut of its own inside it: four panes, two over two', () => {
    let grid = split(pane('a'), 'a', 'right', pane('b'));
    grid = split(grid, 'a', 'down', pane('c'));
    grid = split(grid, 'b', 'down', pane('d'));
    expect(ids(grid)).toEqual(['a', 'c', 'b', 'd']);
    expect(close(rectsOf(grid).get('c')!)).toEqual([0, 0.5, 0.5, 0.5]);
    expect(close(rectsOf(grid).get('d')!)).toEqual([0.5, 0.5, 0.5, 0.5]);
  });

  it('a pane that goes gives its room to its neighbours, and a cut left with one part is that part', () => {
    let grid = split(pane('a'), 'a', 'right', pane('b'));
    grid = split(grid, 'b', 'right', pane('c'));
    const two = without(grid, 'b')!;
    expect(ids(two)).toEqual(['a', 'c']);
    expect(close(rectsOf(two).get('a')!)).toEqual([0, 0, 0.667, 1]);
    expect(without(two, 'c')).toEqual(pane('a'));
    expect(without(pane('a'), 'a')).toBeNull();
    expect(without(two, 'nobody')).toEqual(two);
  });

  it('a cut left inside a cut of the same direction joins it', () => {
    // a | (b over (c | d)); without b the row c | d is part of the row at the top.
    let grid = split(pane('a'), 'a', 'right', pane('b'));
    grid = split(grid, 'b', 'down', pane('c'));
    grid = split(grid, 'c', 'right', pane('d'));
    const flat = without(grid, 'b')!;
    expect(flat).toMatchObject({ kind: 'split', dir: 'row', sizes: [0.5, 0.25, 0.25] });
    expect(ids(flat)).toEqual(['a', 'c', 'd']);
  });

  it('panes without tabs go, down to one', () => {
    const grid = split(split(pane('a'), 'a', 'right', pane('b', ['x'])), 'b', 'down', pane('c'));
    expect(withoutEmpty(grid)).toEqual(pane('b', ['x']));
    expect(ids(withoutEmpty(split(pane('a'), 'a', 'right', pane('b'))))).toHaveLength(1);
  });

  it('one pane is changed and the rest is left as it was', () => {
    const grid = split(pane('a', ['x']), 'a', 'right', pane('b', ['y']));
    const next = mapPane(grid, 'b', (one) => withTab(one, 'z'));
    expect(panesOf(next).map((one) => one.tabs)).toEqual([['x'], ['y', 'z']]);
    expect(panesWith(next, 'z').map((one) => one.id)).toEqual(['b']);
    expect(panesWith(next, 'nothing')).toEqual([]);
  });

  it('the keys go round the panes in the order they are read', () => {
    const grid = split(split(pane('a'), 'a', 'right', pane('b')), 'a', 'down', pane('c'));
    expect(paneNextTo(grid, 'a', 1)?.id).toBe('c');
    expect(paneNextTo(grid, 'b', 1)?.id).toBe('a');
    expect(paneNextTo(grid, 'a', -1)?.id).toBe('b');
    expect(paneNextTo(pane('a'), 'a', 1)).toBeUndefined();
  });
});

describe('the lines between panes', () => {
  const grid = split(split(pane('a'), 'a', 'right', pane('b')), 'b', 'down', pane('c'));

  it('there is one between every two neighbours, where they meet', () => {
    const sashes = sashesOf(grid);
    expect(sashes.map((sash) => [sash.dir, sash.path, sash.index, close(sash.rect)])).toEqual([
      ['row', [], 0, [0.5, 0, 0, 1]],
      ['column', [1], 0, [0.5, 0.5, 0.5, 0]],
    ]);
    expect(sashesOf(pane('a'))).toEqual([]);
  });

  it('a line is dragged to a place of the whole area, and stops before a pane gets too small', () => {
    const wide = moveSash(grid, [], 0, 0.7);
    expect(close(rectsOf(wide).get('a')!)).toEqual([0, 0, 0.7, 1]);
    expect(close(rectsOf(wide).get('c')!)).toEqual([0.7, 0.5, 0.3, 0.5]);
    expect(close(rectsOf(moveSash(grid, [], 0, 0.99)).get('a')!)).toEqual([0, 0, 0.9, 1]);
    expect(close(rectsOf(moveSash(grid, [], 0, -1)).get('a')!)).toEqual([0, 0, 0.1, 1]);
    // The line inside the right half: its place is still told in shares of the whole area.
    expect(close(rectsOf(moveSash(wide, [1], 0, 0.25)).get('b')!)).toEqual([0.7, 0, 0.3, 0.25]);
  });

  it('in a row of three a line moves only the two panes it lies between', () => {
    const three = split(split(pane('a'), 'a', 'right', pane('b')), 'b', 'right', pane('c'));
    const moved = moveSash(three, [], 1, 0.6);
    expect((moved as { sizes: number[] }).sizes.map((size) => Math.round(size * 100))).toEqual([50, 10, 40]);
  });

  it('pressed twice, a line gives its two panes the same room', () => {
    expect(evenSash(moveSash(grid, [], 0, 0.8), [], 0)).toEqual(grid);
  });

  it('a line that is not there moves nothing', () => {
    expect(moveSash(grid, [], 5, 0.3)).toBe(grid);
    expect(moveSash(grid, [0], 0, 0.3)).toBe(grid);
  });
});

describe('where a drop lands', () => {
  it('near an edge it cuts a new pane on that side, elsewhere it lands in the pane', () => {
    expect(zoneAt(0.1, 0.5)).toBe('left');
    expect(zoneAt(0.9, 0.5)).toBe('right');
    expect(zoneAt(0.5, 0.1)).toBe('up');
    expect(zoneAt(0.5, 0.9)).toBe('down');
    expect(zoneAt(0.5, 0.5)).toBe('middle');
    expect(zoneAt(0.3, 0.7)).toBe('middle');
    // In a corner the nearer edge wins.
    expect(zoneAt(0.05, 0.2)).toBe('left');
    expect(zoneAt(0.2, 0.05)).toBe('up');
  });

  it('what is lit is the half the new pane would take, or the whole pane', () => {
    expect(zoneRect('right')).toEqual({ left: 0.5, top: 0, width: 0.5, height: 1 });
    expect(zoneRect('up')).toEqual({ left: 0, top: 0, width: 1, height: 0.5 });
    expect(zoneRect('middle')).toEqual({ left: 0, top: 0, width: 1, height: 1 });
  });
});

describe('a tree read back', () => {
  const kept = JSON.parse(
    JSON.stringify(split(pane('a', ['x', 'y'], 'y'), 'a', 'right', pane('b', ['z', 'gone']))),
  ) as unknown;

  it('comes back as it was, with only the files that are open', () => {
    const grid = gridFrom(kept, ['x', 'y', 'z'])!;
    expect(panesOf(grid)).toEqual([pane('a', ['x', 'y'], 'y'), pane('b', ['z'])]);
  });

  it('a pane whose files are all gone goes', () => {
    expect(gridFrom(kept, ['z', 'gone'])).toEqual(pane('b', ['z', 'gone']));
  });

  it('what does not read as a tree is not used', () => {
    expect(gridFrom(null, [])).toBeNull();
    expect(
      gridFrom({ kind: 'split', dir: 'row', parts: [{ kind: 'pane', id: 'a', tabs: [] }], sizes: [1] }, []),
    ).toBeNull();
    expect(gridFrom({ kind: 'pane', id: 3, tabs: [] }, [])).toBeNull();
    // The same pane twice.
    const twice = { kind: 'split', dir: 'row', parts: [pane('a', ['x']), pane('a', ['x'])], sizes: [0.5, 0.5] };
    expect(gridFrom(twice, ['x'])).toBeNull();
  });

  it('shares that are not numbers are shared out evenly', () => {
    const odd = { kind: 'split', dir: 'column', parts: [pane('a', ['x']), pane('b', ['x'])], sizes: [3, 'wide'] };
    const grid = gridFrom(odd, ['x'])!;
    expect((grid as { sizes: number[] }).sizes.map((size) => Math.round(size * 100) / 100)).toEqual([0.86, 0.14]);
  });
});
