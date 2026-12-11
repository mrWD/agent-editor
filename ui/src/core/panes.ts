/**
 * The code of a task shown in several places at once: the area of the editor cut
 * into panes, side by side or one over the other, each with tabs of its own.
 *
 * The area is a tree. A leaf is a pane; a branch cuts its room into a row or a
 * column of parts. Everything here is plain data and plain functions: a change
 * gives a new tree and leaves the old one as it was.
 */

/** Where a new pane goes, seen from the pane it is cut from. */
export type Side = 'left' | 'right' | 'up' | 'down';
/** What a drop on a pane would do: cut a new pane on a side of it, or land in the pane itself. */
export type Zone = Side | 'middle';

export type Pane = { kind: 'pane'; id: string; tabs: string[]; current: string | null };
/** `sizes` are shares of the room, one for each part; together they make 1. */
export type Split = { kind: 'split'; dir: 'row' | 'column'; parts: Grid[]; sizes: number[] };
export type Grid = Pane | Split;

/** A place in the area, in shares of its width and height. */
export type Rect = { left: number; top: number; width: number; height: number };
/** The line between two parts of a cut, to be dragged. `path` leads to the cut, `index` is the part before the line. */
export type Sash = { key: string; dir: 'row' | 'column'; path: number[]; index: number; rect: Rect; share: number };

/** The least share a part can be dragged down to. */
export const LEAST = 0.1;

export const pane = (id: string, tabs: string[] = [], current: string | null = null): Pane => ({
  kind: 'pane',
  id,
  tabs,
  current: current !== null && tabs.includes(current) ? current : (tabs[0] ?? null),
});

/** The panes, in the order one reads them: left to right, top to bottom. */
export function panesOf(grid: Grid): Pane[] {
  return grid.kind === 'pane' ? [grid] : grid.parts.flatMap(panesOf);
}

export function paneOf(grid: Grid, id: string): Pane | undefined {
  return panesOf(grid).find((one) => one.id === id);
}

/** The panes that have a file among their tabs. */
export function panesWith(grid: Grid, path: string): Pane[] {
  return panesOf(grid).filter((one) => one.tabs.includes(path));
}

/** The tree with one pane changed. */
export function mapPane(grid: Grid, id: string, change: (pane: Pane) => Pane): Grid {
  if (grid.kind === 'pane') return grid.id === id ? change(grid) : grid;
  return { ...grid, parts: grid.parts.map((part) => mapPane(part, id, change)) };
}

/** The tree with every pane changed. */
export function mapPanes(grid: Grid, change: (pane: Pane) => Pane): Grid {
  if (grid.kind === 'pane') return change(grid);
  return { ...grid, parts: grid.parts.map((part) => mapPanes(part, change)) };
}

/** A pane with a file among its tabs and in front. A file it has already keeps its place. */
export function withTab(one: Pane, path: string, at?: number): Pane {
  if (one.tabs.includes(path)) return { ...one, current: path };
  const tabs = [...one.tabs];
  tabs.splice(at === undefined ? tabs.length : Math.max(0, Math.min(at, tabs.length)), 0, path);
  return { ...one, tabs, current: path };
}

/** A pane without a file. When that file was in front, the tab before it comes to the front. */
export function withoutTab(one: Pane, path: string): Pane {
  const index = one.tabs.indexOf(path);
  if (index < 0) return one;
  const tabs = one.tabs.filter((tab) => tab !== path);
  const current = one.current === path ? (tabs[Math.max(0, index - 1)] ?? null) : one.current;
  return { ...one, tabs, current };
}

/** A pane where one file has taken the tab of another. */
export function withTabInstead(one: Pane, old: string, path: string): Pane {
  if (!one.tabs.includes(old) || one.tabs.includes(path)) return withTab(withoutTab(one, old), path);
  return { ...one, tabs: one.tabs.map((tab) => (tab === old ? path : tab)), current: path };
}

/**
 * Cuts a new pane on a side of a pane. In a row a pane to the left or right joins the row, and
 * in a column one above or below joins the column: the pane cut from gives it half of its room.
 * Across the cut the pane and the new one make a cut of their own in the pane's place.
 */
export function split(grid: Grid, id: string, side: Side, added: Pane): Grid {
  const dir = side === 'left' || side === 'right' ? 'row' : 'column';
  const before = side === 'left' || side === 'up';
  const pair = (one: Grid): Grid[] => (before ? [added, one] : [one, added]);
  if (grid.kind === 'pane') {
    return grid.id === id ? { kind: 'split', dir, parts: pair(grid), sizes: [0.5, 0.5] } : grid;
  }
  const index = grid.parts.findIndex((part) => part.kind === 'pane' && part.id === id);
  if (index >= 0 && grid.dir === dir) {
    const half = grid.sizes[index]! / 2;
    const parts = [...grid.parts];
    const sizes = [...grid.sizes];
    parts.splice(index, 1, ...pair(grid.parts[index]!));
    sizes.splice(index, 1, half, half);
    return { ...grid, parts, sizes };
  }
  return { ...grid, parts: grid.parts.map((part) => split(part, id, side, added)) };
}

/** The shares of a cut, made to add up to 1 again. */
const shares = (sizes: number[]): number[] => {
  const sum = sizes.reduce((total, size) => total + size, 0);
  return sum > 0 ? sizes.map((size) => size / sum) : sizes.map(() => 1 / sizes.length);
};

/**
 * The tree without a pane: its neighbours share its room. A cut left with one part gives its
 * place to that part, and a cut put into a cut of the same direction joins it. `null`: that pane
 * was all there was.
 */
export function without(grid: Grid, id: string): Grid | null {
  if (grid.kind === 'pane') return grid.id === id ? null : grid;
  const parts: Grid[] = [];
  const sizes: number[] = [];
  grid.parts.forEach((part, index) => {
    const left = without(part, id);
    if (!left) return;
    // A cut of the same direction inside this one is this one: its parts take its share between them.
    if (left.kind === 'split' && left.dir === grid.dir) {
      parts.push(...left.parts);
      sizes.push(...left.sizes.map((size) => size * grid.sizes[index]!));
    } else {
      parts.push(left);
      sizes.push(grid.sizes[index]!);
    }
  });
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0]!;
  return { ...grid, parts, sizes: shares(sizes) };
}

/** The tree without the panes that have no tab, down to one pane at the least. */
export function withoutEmpty(grid: Grid): Grid {
  let now = grid;
  for (const one of panesOf(grid)) {
    if (one.tabs.length > 0) continue;
    const left = without(now, one.id);
    if (left) now = left;
  }
  return now;
}

/** Where each pane is, in shares of the whole area. */
export function rectsOf(grid: Grid, room: Rect = { left: 0, top: 0, width: 1, height: 1 }): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  const place = (node: Grid, at: Rect) => {
    if (node.kind === 'pane') {
      rects.set(node.id, at);
      return;
    }
    let from = 0;
    node.parts.forEach((part, index) => {
      const size = node.sizes[index]!;
      place(
        part,
        node.dir === 'row'
          ? { left: at.left + from * at.width, top: at.top, width: size * at.width, height: at.height }
          : { left: at.left, top: at.top + from * at.height, width: at.width, height: size * at.height },
      );
      from += size;
    });
  };
  place(grid, room);
  return rects;
}

/** The lines between the parts of every cut. */
export function sashesOf(grid: Grid): Sash[] {
  const sashes: Sash[] = [];
  const walk = (node: Grid, at: Rect, path: number[]) => {
    if (node.kind === 'pane') return;
    let from = 0;
    node.parts.forEach((part, index) => {
      const size = node.sizes[index]!;
      const room: Rect =
        node.dir === 'row'
          ? { left: at.left + from * at.width, top: at.top, width: size * at.width, height: at.height }
          : { left: at.left, top: at.top + from * at.height, width: at.width, height: size * at.height };
      walk(part, room, [...path, index]);
      from += size;
      if (index < node.parts.length - 1) {
        sashes.push({
          key: `${path.join('.')}|${index}`,
          dir: node.dir,
          path,
          index,
          rect:
            node.dir === 'row'
              ? { left: at.left + from * at.width, top: at.top, width: 0, height: at.height }
              : { left: at.left, top: at.top + from * at.height, width: at.width, height: 0 },
          // How much of the two parts it lies between belongs to the first.
          share: size / (size + node.sizes[index + 1]!),
        });
      }
    });
  };
  walk(grid, { left: 0, top: 0, width: 1, height: 1 }, []);
  return sashes;
}

/** The tree with the cut at `path` changed. */
function mapSplit(grid: Grid, path: number[], change: (cut: Split) => Split): Grid {
  if (grid.kind === 'pane') return grid;
  if (path.length === 0) return change(grid);
  const [head, ...rest] = path;
  return { ...grid, parts: grid.parts.map((part, index) => (index === head ? mapSplit(part, rest, change) : part)) };
}

function nodeAt(grid: Grid, path: number[]): Grid | undefined {
  let node: Grid | undefined = grid;
  for (const index of path) node = node && node.kind === 'split' ? node.parts[index] : undefined;
  return node;
}

function rectAt(grid: Grid, path: number[]): Rect | undefined {
  let rect: Rect = { left: 0, top: 0, width: 1, height: 1 };
  let node: Grid = grid;
  for (const index of path) {
    if (node.kind === 'pane' || !node.parts[index]) return undefined;
    const from = node.sizes.slice(0, index).reduce((total, size) => total + size, 0);
    const size = node.sizes[index]!;
    rect =
      node.dir === 'row'
        ? { left: rect.left + from * rect.width, top: rect.top, width: size * rect.width, height: rect.height }
        : { left: rect.left, top: rect.top + from * rect.height, width: rect.width, height: size * rect.height };
    node = node.parts[index]!;
  }
  return rect;
}

/**
 * Moves the line after part `index` of the cut at `path`. `to` is where the line should be, as a
 * share of the whole area along the cut's direction. Neither of the two parts goes under `LEAST`
 * of the cut's room.
 */
export function moveSash(grid: Grid, path: number[], index: number, to: number): Grid {
  const rect = rectAt(grid, path);
  const cut = nodeAt(grid, path);
  if (!rect || !cut || cut.kind === 'pane' || index < 0 || index >= cut.parts.length - 1) return grid;
  const [start, extent] = cut.dir === 'row' ? [rect.left, rect.width] : [rect.top, rect.height];
  if (extent <= 0) return grid;
  const before = cut.sizes.slice(0, index).reduce((total, size) => total + size, 0);
  const both = cut.sizes[index]! + cut.sizes[index + 1]!;
  const least = Math.min(LEAST, both / 2);
  const first = Math.min(both - least, Math.max(least, (to - start) / extent - before));
  return mapSplit(grid, path, (one) => {
    const sizes = [...one.sizes];
    sizes[index] = first;
    sizes[index + 1] = both - first;
    return { ...one, sizes };
  });
}

/** Gives the two parts on either side of a line the same room. */
export function evenSash(grid: Grid, path: number[], index: number): Grid {
  return mapSplit(grid, path, (one) => {
    if (index < 0 || index >= one.parts.length - 1) return one;
    const sizes = [...one.sizes];
    const half = (sizes[index]! + sizes[index + 1]!) / 2;
    sizes[index] = half;
    sizes[index + 1] = half;
    return { ...one, sizes };
  });
}

/** How far from an edge of a pane, as a share of its width or height, a drop still cuts a new pane there. */
export const EDGE = 0.25;

/**
 * What a drop at a point of a pane does. Near an edge it cuts a new pane on that side; anywhere
 * else it lands in the pane. `x` and `y` are shares of the pane's width and height.
 */
export function zoneAt(x: number, y: number): Zone {
  const near: [number, Side][] = [
    [x, 'left'],
    [1 - x, 'right'],
    [y, 'up'],
    [1 - y, 'down'],
  ];
  const [distance, side] = near.reduce((best, one) => (one[0] < best[0] ? one : best));
  return distance < EDGE ? side : 'middle';
}

/** The part of a pane a drop in a zone would take, in shares of the pane: what is lit while dragging. */
export function zoneRect(zone: Zone): Rect {
  if (zone === 'left') return { left: 0, top: 0, width: 0.5, height: 1 };
  if (zone === 'right') return { left: 0.5, top: 0, width: 0.5, height: 1 };
  if (zone === 'up') return { left: 0, top: 0, width: 1, height: 0.5 };
  if (zone === 'down') return { left: 0, top: 0.5, width: 1, height: 0.5 };
  return { left: 0, top: 0, width: 1, height: 1 };
}

/** The pane after or before a pane, going round: for the keys that go from pane to pane. */
export function paneNextTo(grid: Grid, id: string, step: 1 | -1): Pane | undefined {
  const all = panesOf(grid);
  const index = all.findIndex((one) => one.id === id);
  if (index < 0 || all.length < 2) return undefined;
  return all[(index + step + all.length) % all.length];
}

/** The most panes that are brought back: a tree kept by an older or a broken version is not trusted further. */
const MOST_PANES = 16;

/**
 * A tree read back from what was kept. Only files that are open come back as tabs, a pane left
 * without tabs goes, and anything that does not read as a tree gives `null`: the tabs then come
 * back in one pane, as they always did.
 */
export function gridFrom(kept: unknown, open: Iterable<string>): Grid | null {
  const isOpen = new Set(open);
  const seen = new Set<string>();
  const read = (value: unknown, depth: number): Grid | null => {
    if (!value || typeof value !== 'object' || depth > 8) return null;
    const node = value as {
      kind?: unknown;
      id?: unknown;
      tabs?: unknown;
      current?: unknown;
      dir?: unknown;
      parts?: unknown;
      sizes?: unknown;
    };
    if (node.kind === 'pane') {
      if (typeof node.id !== 'string' || node.id === '' || seen.has(node.id) || !Array.isArray(node.tabs)) return null;
      if (seen.size >= MOST_PANES) return null;
      seen.add(node.id);
      const tabs = [...new Set(node.tabs.filter((tab): tab is string => typeof tab === 'string' && isOpen.has(tab)))];
      return pane(node.id, tabs, typeof node.current === 'string' ? node.current : null);
    }
    if (node.kind !== 'split' || (node.dir !== 'row' && node.dir !== 'column')) return null;
    if (!Array.isArray(node.parts) || !Array.isArray(node.sizes) || node.parts.length !== node.sizes.length)
      return null;
    if (node.parts.length < 2) return null;
    const parts: Grid[] = [];
    for (const part of node.parts) {
      const one = read(part, depth + 1);
      if (!one) return null;
      parts.push(one);
    }
    const sizes = node.sizes.map((size) =>
      typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 1 / parts.length,
    );
    return { kind: 'split', dir: node.dir, parts, sizes: shares(sizes) };
  };
  const grid = read(kept, 0);
  return grid ? withoutEmpty(grid) : null;
}
