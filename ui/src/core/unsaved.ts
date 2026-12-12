import { core } from './client';

/**
 * What the user typed and has not saved, kept by the core so that it outlives
 * the window: a close, a quit, a crash. The core keeps it in its data folder,
 * never in the project (see `crates/core/src/unsaved.rs`).
 */

/** The text of one file as the user left it. */
export type FileCopy = {
  path: string;
  text: string;
  /** The version on disk the edits were made on. `null`: save over whatever is there. */
  version: string | null;
  /** "Keep mine" was pressed over this version on disk. */
  keptOver: { version: string | null } | null;
  /**
   * The steps undo goes back through, as the editor wrote them down for this very text. Kept by the
   * core beside the text and given back with it; not there for a file that has none.
   */
  undo?: unknown;
  /** When the core wrote it down. */
  at?: number;
};

/** Where a tab was left: the selection, and the first line in view. */
export type TabPlace = { path: string; anchor: number; head: number; top: number };

export type BottomTab = 'terminal' | 'run' | 'tests' | 'problems';

/** The tabs of a task as they were left. */
export type Layout = {
  tabs: TabPlace[];
  current: string | null;
  /** The tab of the panel under the code. */
  bottom?: BottomTab;
  /**
   * The panes the code was cut into, with the tabs of each, when there was more than one: a tree
   * as `core/panes` makes it. Read back with `gridFrom`, which trusts nothing in it.
   */
  panes?: unknown;
  /** The pane the user was in. */
  front?: string;
  /** When it was taken, in milliseconds since 1970. */
  at?: number;
};

export type CopyProblem = { path: string | null; message: string };

export type Put = { layout?: Layout; files: FileCopy[]; drop: string[] };

export function readUnsaved(taskId: string) {
  return core.request<{ layout: Partial<Layout> | null; files: FileCopy[] }>('unsaved.read', { taskId });
}

export function putUnsaved(taskId: string, put: Put) {
  return core.request<{ problems: CopyProblem[] }>('unsaved.put', { taskId, ...put });
}

/** A layout read back, whatever shape an older version left it in. */
export function layoutFrom(kept: unknown): Layout {
  const given = (kept ?? {}) as Partial<Layout> & { paths?: unknown };
  const tabs: TabPlace[] = [];
  if (Array.isArray(given.tabs)) {
    for (const tab of given.tabs as Partial<TabPlace>[]) {
      if (typeof tab?.path !== 'string') continue;
      const number = (value: unknown, fallback: number) =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
      tabs.push({ path: tab.path, anchor: number(tab.anchor, 0), head: number(tab.head, 0), top: number(tab.top, 1) });
    }
  } else if (Array.isArray(given.paths)) {
    // What the browser kept before the core did: the paths alone.
    for (const path of given.paths) if (typeof path === 'string') tabs.push({ path, anchor: 0, head: 0, top: 1 });
  }
  const bottom =
    given.bottom === 'terminal' || given.bottom === 'run' || given.bottom === 'tests' || given.bottom === 'problems'
      ? given.bottom
      : undefined;
  const at = typeof given.at === 'number' && Number.isFinite(given.at) ? given.at : undefined;
  const panes = given.panes && typeof given.panes === 'object' ? { panes: given.panes } : {};
  const front = typeof given.front === 'string' ? { front: given.front } : {};
  return {
    tabs,
    current: typeof given.current === 'string' ? given.current : null,
    bottom,
    ...panes,
    ...front,
    ...(at ? { at } : {}),
  };
}

/**
 * The tabs to open again, from what the core kept and what the browser noted. The browser notes
 * the list of tabs the moment it changes; the core gets it, with the places in each file, a moment
 * later. So the newer list wins, and the places come from the core wherever it has them.
 */
export function layoutToRestore(kept: unknown, browser: unknown): Layout {
  const fromCore = layoutFrom(kept);
  if (!browser) return fromCore;
  const fromBrowser = layoutFrom(browser);
  if (kept && (fromCore.at ?? 0) >= (fromBrowser.at ?? 0)) return fromCore;
  const places = new Map(fromCore.tabs.map((tab) => [tab.path, tab]));
  return {
    ...fromBrowser,
    tabs: fromBrowser.tabs.map((tab) => places.get(tab.path) ?? tab),
    bottom: fromBrowser.bottom ?? fromCore.bottom,
  };
}

/** How many tabs come back without unsaved text in them. Those with unsaved text always come back. */
export const MAX_PLAIN_TABS = 12;

/** The files to open again, in the order of their tabs. A copy whose tab was lost comes back at the end. */
export function tabsToOpen(layout: Layout, copies: Iterable<string>): string[] {
  const withText = new Set(copies);
  const order: string[] = [];
  let plain = 0;
  for (const tab of layout.tabs) {
    if (order.includes(tab.path)) continue;
    if (withText.has(tab.path)) order.push(tab.path);
    else if (plain++ < MAX_PLAIN_TABS) order.push(tab.path);
  }
  for (const path of withText) if (!order.includes(path)) order.push(path);
  return order;
}

/**
 * What the copy of a file is to the file on disk now.
 * - `clean`: they read the same; nothing to bring back.
 * - `same`: the file is as it was when the edits were made on it (or the user already chose their
 *   text over this version): the edits come back as they were.
 * - `changed`: the file changed meanwhile. The edits come back, and the user is asked whose version to keep.
 * - `gone`: there is no file to read.
 */
export function restoreCase(
  copy: Pick<FileCopy, 'text' | 'version' | 'keptOver'>,
  disk: { text: string; version: string } | null,
): 'clean' | 'same' | 'changed' | 'gone' {
  if (!disk) return 'gone';
  if (disk.text === copy.text) return 'clean';
  if (copy.version !== null) return copy.version === disk.version ? 'same' : 'changed';
  return copy.keptOver?.version === disk.version ? 'same' : 'changed';
}

/**
 * The version a file restored over a change on disk is saved with: one that is not on disk, so a
 * save is refused until the user has said whose version to keep.
 */
export function versionToAsk(copy: Pick<FileCopy, 'version' | 'keptOver'>): string {
  return copy.version ?? copy.keptOver?.version ?? 'not-the-version-on-disk';
}

/** A change of a text: the characters `from`–`to` of the old text become `insert`. */
export type TextChange = { from: number; to: number; insert: string };

/**
 * The lines that differ between two texts, as changes of the old one, so that what the editor
 * marks as written by the user is only what really differs. Lines keep their own endings.
 */
export function lineChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const split = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = split(before);
  const b = split(after);
  // What is the same at either end is left alone.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const offsets = [0];
  for (const line of a) offsets.push(offsets[offsets.length - 1]! + line.length);
  const change = (fromA: number, toA: number, fromB: number, toB: number): TextChange => ({
    from: offsets[fromA]!,
    to: offsets[toA]!,
    insert: b.slice(fromB, toB).join(''),
  });
  const n = endA - start;
  const m = endB - start;
  // A long stretch that differs is one change: finding the shortest way through it costs too much.
  if (n === 0 || m === 0 || n * m > 4_000_000) return [change(start, endA, start, endB)];

  // The longest run of lines both have in common, by a table of the stretch that differs.
  const width = m + 1;
  const common = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      common[i * width + j] =
        a[start + i] === b[start + j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const changes: TextChange[] = [];
  let i = 0;
  let j = 0;
  let open: { i: number; j: number } | null = null;
  const close = () => {
    if (open) changes.push(change(start + open.i, start + i, start + open.j, start + j));
    open = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      close();
      i++;
      j++;
    } else {
      open ??= { i, j };
      if (j < m && (i === n || common[i * width + j + 1]! >= common[(i + 1) * width + j]!)) j++;
      else i++;
    }
  }
  close();
  return changes;
}

/** What `createBackups` needs from the editor. */
export type BackupSource = {
  send: (put: Put) => Promise<{ problems: CopyProblem[] }>;
  /** The tabs as they are now. */
  layout: () => Layout;
  /**
   * The copy to keep of a file: `null` when it needs none (it is saved, or its tab is closed), and
   * `undefined` when it cannot be told yet (the file is still being read).
   */
  copy: (path: string) => FileCopy | null | undefined;
  /** What was found when copies were sent: for each file sent, why it was not kept, or `null`. */
  report: (outcome: Map<string | null, string | null>) => void;
  /** How long typing must pause before a copy is sent. */
  quietMs?: number;
  /** The longest a copy waits while typing goes on. */
  everyMs?: number;
};

export type Backups = {
  /** The text of a file changed, or it was saved or given up: its copy is looked at again. */
  touch: (path: string) => void;
  /** The tabs, or a place in them, changed. */
  moved: () => void;
  /** Sends what has not been sent, now. Resolves once the core has answered. */
  flush: () => Promise<void>;
  /** Whether everything is sent and the core has kept it. */
  settled: () => boolean;
  dispose: () => void;
};

/**
 * Sends copies of unsaved files to the core: a moment after typing stops, and
 * at the latest every `everyMs` while it goes on, so a crash loses no more
 * than that. A copy that could not be sent is sent again with the next one.
 */
export function createBackups(source: BackupSource): Backups {
  const quietMs = source.quietMs ?? 500;
  const everyMs = source.everyMs ?? 2000;
  const waiting = new Set<string>();
  let layoutWaiting = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let every: ReturnType<typeof setTimeout> | undefined;
  let underWay = 0;
  let lastFailed = false;
  let disposed = false;

  const stopTimers = () => {
    clearTimeout(quiet);
    clearTimeout(every);
    quiet = undefined;
    every = undefined;
  };

  const schedule = () => {
    if (disposed) return;
    clearTimeout(quiet);
    quiet = setTimeout(() => void flush(), quietMs);
    every ??= setTimeout(() => void flush(), everyMs);
  };

  // What is sent is taken at once, while the editor still holds it: a flush called as the window
  // goes away must not find the editor gone by the time it reads.
  const flush = (): Promise<void> => {
    stopTimers();
    if (!layoutWaiting && waiting.size === 0) return Promise.resolve();
    const taken = [...waiting];
    waiting.clear();
    const put: Put = { files: [], drop: [] };
    if (layoutWaiting) put.layout = source.layout();
    layoutWaiting = false;
    for (const path of taken) {
      const copy = source.copy(path);
      if (copy === undefined) waiting.add(path);
      else if (copy === null) put.drop.push(path);
      else put.files.push(copy);
    }
    if (!put.layout && put.files.length === 0 && put.drop.length === 0) return Promise.resolve();
    underWay++;
    const sent = put.files.map((file) => file.path);
    return source
      .send(put)
      .then(
        ({ problems }) => {
          lastFailed = false;
          const outcome = new Map<string | null, string | null>(sent.map((path) => [path, null]));
          if (put.layout) outcome.set(null, null);
          for (const problem of problems) outcome.set(problem.path, problem.message);
          source.report(outcome);
        },
        (error: unknown) => {
          // Not sent: it goes again with the next copy, or when the core is back.
          lastFailed = true;
          for (const path of taken) waiting.add(path);
          if (put.layout) layoutWaiting = true;
          const why = `No copy could be kept: ${error instanceof Error ? error.message : String(error)}`;
          source.report(new Map(sent.map((path) => [path, why])));
        },
      )
      .finally(() => underWay--);
  };

  return {
    touch(path) {
      waiting.add(path);
      schedule();
    },
    moved() {
      layoutWaiting = true;
      schedule();
    },
    flush,
    settled: () => waiting.size === 0 && !layoutWaiting && underWay === 0 && !lastFailed,
    dispose() {
      disposed = true;
      stopTimers();
    },
  };
}

/** What each task on screen sends when the window is about to go. */
const flushers = new Map<string, () => Promise<void>>();

export function registerFlusher(taskId: string, flush: () => Promise<void>): () => void {
  flushers.set(taskId, flush);
  return () => {
    if (flushers.get(taskId) === flush) flushers.delete(taskId);
  };
}

/** Sends every copy that has not been sent, from every task on screen. */
export async function flushAll(): Promise<void> {
  await Promise.allSettled([...flushers.values()].map((flush) => flush()));
}

/**
 * Answers the core when the app is about to close: everything not sent yet is
 * sent, then the core is told, so the app can close without losing a keystroke.
 */
export function answerFlushes(): () => void {
  return core.onEvent((event) => {
    if (event.event !== 'unsaved.flush') return;
    const ticket = Number(event.data?.ticket);
    void flushAll().then(() => core.request('unsaved.flushed', { ticket }).catch(() => {}));
  });
}
