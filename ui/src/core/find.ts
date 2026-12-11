import { createSignal } from 'solid-js';
import { createStore } from 'solid-js/store';
import { core } from './client';

/**
 * Find in the whole project: what the panel beside the code asks the core,
 * what it keeps per task, and how what was found is laid out as rows.
 *
 * The matching itself is the core's. Places on a line are counted the way
 * the editor counts them, in the units of a string here, from 0.
 */

// ----- what is asked and answered -----

/** A line with matches, or a piece of a very long one. */
export type FoundLine = {
  /** Line number, from 1. */
  line: number;
  /** The line, or the piece of it around the matches. */
  text: string;
  /** Where `text` starts on the line. */
  offset: number;
  /** The line goes on after `text`. */
  more: boolean;
  /** Every match in `text`, as `[from, to]` on the whole line. */
  ranges: [number, number][];
};

export type FoundFile = {
  path: string;
  /** What the file was when it was searched. A replace sends it back, so a file that changed is left alone. */
  version: string;
  lines: FoundLine[];
};

export type Found = { files: FoundFile[]; matches: number; capped: boolean };

/** A box of the panel that holds a mistake, and the mistake in plain words. */
export type Unreadable = { field: 'query' | 'include' | 'exclude'; problem: string };

type FindAnswer = Found | { superseded: true } | { unreadable: Unreadable };

/** Everything that decides what a search finds. */
export type Asked = {
  query: string;
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string;
  exclude: string;
};

/** One match to replace: where the search found it. */
export type Place = { line: number; from: number; to: number };
export type FileToChange = { path: string; version: string; matches: Place[] };

/** What became of one file of a replace. */
export type FileChanged = { path: string; replaced: number; version?: string; problem?: string };
export type Replaced = { files: FileChanged[]; replaced: number; fileCount: number };

export function findInProject(taskId: string, asked: Asked) {
  return core.request<FindAnswer>('search.find', { taskId, ...asked });
}

export function replaceInProject(taskId: string, asked: Asked, replacement: string, files: FileToChange[]) {
  return core.request<Replaced>('search.replace', { taskId, ...asked, replacement, files });
}

// ----- the key, and what the search starts with -----

/** True for ⇧⌘F (Ctrl+Shift+F outside a Mac). The key is told by its place as well as by its letter. */
export function isFindKey(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  onMac: boolean,
): boolean {
  const mod = onMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || !event.shiftKey || event.altKey) return false;
  return event.code === 'KeyF' || event.key.toLowerCase() === 'f';
}

/** The longest selection that is taken for something to look for. */
const SEED_MAX = 200;

/**
 * What a selection gives the search to start with: itself, when it is on one
 * line. A selection over several lines is a piece of code, not a query.
 */
export function seedOf(selected: string): string | null {
  if (selected.trim() === '' || /[\r\n]/.test(selected) || selected.length > SEED_MAX) return null;
  return selected;
}

/** The glob that names one folder of the project and nothing else: "./src/api". */
export function folderGlob(folder: string): string {
  const clean = folder.replace(/^\/+|\/+$/g, '');
  // Signs that mean something in a glob are part of the name here.
  return clean === '' ? '' : `./${clean.replace(/[\\*?[\]{},!]/g, '\\$&')}`;
}

// ----- rows -----

/** One match, as a row of the list. */
export type MatchRow = {
  key: string;
  path: string;
  line: number;
  from: number;
  to: number;
  /** The line or the piece of it, see `FoundLine`. */
  text: string;
  offset: number;
  more: boolean;
};

/** A file with the matches that are shown of it. */
export type Group = { key: string; path: string; version: string; rows: MatchRow[] };

/** What the user took out of the list: whole files, and single matches. */
export type LeftOut = { files: string[]; matches: string[] };

export const fileKey = (path: string) => `f:${path}`;
export const matchKey = (path: string, line: number, from: number, to: number) => `m:${path}:${line}:${from}:${to}`;

/** The files and matches that are shown: what was found, without what was left out. */
export function groupsOf(found: Found | null, left: LeftOut): Group[] {
  if (!found) return [];
  const files = new Set(left.files);
  const matches = new Set(left.matches);
  const groups: Group[] = [];
  for (const file of found.files) {
    if (files.has(file.path)) continue;
    const rows: MatchRow[] = [];
    for (const line of file.lines) {
      for (const [from, to] of line.ranges) {
        const key = matchKey(file.path, line.line, from, to);
        if (matches.has(key)) continue;
        rows.push({
          key,
          path: file.path,
          line: line.line,
          from,
          to,
          text: line.text,
          offset: line.offset,
          more: line.more,
        });
      }
    }
    if (rows.length > 0) groups.push({ key: fileKey(file.path), path: file.path, version: file.version, rows });
  }
  return groups;
}

/**
 * `next`, with every file and match that is as it was in `previous` given back
 * as the very object it was there. A list drawn from it keeps the rows it has
 * for them, so asking again for the same thing moves nothing on screen and
 * leaves the keyboard on the row it was on.
 */
export function keepRows(previous: Group[], next: Group[]): Group[] {
  const before = new Map(previous.map((group) => [group.key, group]));
  return next.map((group) => {
    const was = before.get(group.key);
    if (!was) return group;
    const rowsBefore = new Map(was.rows.map((row) => [row.key, row]));
    const rows = group.rows.map((row) => {
      const same = rowsBefore.get(row.key);
      return same && same.text === row.text && same.offset === row.offset && same.more === row.more ? same : row;
    });
    const unchanged =
      was.version === group.version && rows.length === was.rows.length && rows.every((row, at) => row === was.rows[at]);
    return unchanged ? was : { ...group, rows };
  });
}

export const countOf = (groups: Group[]): number => groups.reduce((sum, group) => sum + group.rows.length, 0);

/** "14 results in 3 files". */
export function summaryOf(matches: number, files: number): string {
  return `${matches} ${matches === 1 ? 'result' : 'results'} in ${files} ${files === 1 ? 'file' : 'files'}`;
}

/** How much of a line is shown before its match, so the match is never pushed out of a narrow pane. */
const LEAD = 16;
/** How much is shown after it. The pane cuts the rest. */
const TAIL = 160;

/**
 * A match as it is shown: the text before it, the match, the text after it.
 * The indentation is dropped and a long lead is cut, with "…" where
 * something was left out.
 */
export function previewOf(row: Pick<MatchRow, 'text' | 'offset' | 'more' | 'from' | 'to'>): {
  before: string;
  match: string;
  after: string;
} {
  const start = Math.max(0, Math.min(row.from - row.offset, row.text.length));
  const end = Math.max(start, Math.min(row.to - row.offset, row.text.length));
  let before = row.text.slice(0, start);
  let cut = row.offset > 0;
  if (!cut) before = before.replace(/^\s+/, '');
  if (before.length > LEAD) {
    const from = before.length - LEAD;
    // From the start of a word, when one starts nearby: a little earlier for choice, else a little later.
    const earlier = before.lastIndexOf(' ', from);
    const later = before.indexOf(' ', from);
    const word = earlier >= 0 && from - earlier <= 7 ? earlier + 1 : later >= 0 && later < from + 8 ? later + 1 : from;
    before = before.slice(word);
    cut = true;
  }
  const rest = row.text.slice(end);
  const after = rest.length > TAIL ? rest.slice(0, TAIL) : rest;
  return {
    before: `${cut ? '…' : ''}${before}`,
    match: row.text.slice(start, end),
    after: `${after}${row.more || after.length < rest.length ? '…' : ''}`,
  };
}

/** The most of a line that is read aloud for one match. */
const SPOKEN = 200;

/**
 * A match as a screen reader says it: where it is, and its line. The line is
 * said whole, not cut to the width of the pane: nobody has to see it fit.
 */
export function spokenOf(row: Pick<MatchRow, 'line' | 'from' | 'text' | 'offset' | 'more'>): string {
  const text = row.offset > 0 ? row.text : row.text.trim();
  const cut = text.length > SPOKEN;
  return `Line ${row.line}, column ${row.from + 1}: ${row.offset > 0 ? '…' : ''}${cut ? text.slice(0, SPOKEN) : text}${cut || row.more ? '…' : ''}`;
}

/** The keys of the rows the keyboard walks through, from the top: a folded file hides its matches. */
export function walkOf(groups: Group[], folded: Record<string, boolean | undefined>): string[] {
  const keys: string[] = [];
  for (const group of groups) {
    keys.push(group.key);
    if (!folded[group.path]) for (const row of group.rows) keys.push(row.key);
  }
  return keys;
}

/** The row an arrow key goes to from `from`. It stops at both ends; from nowhere it is the first or the last. */
export function stepTo(walk: string[], from: string | null, by: 1 | -1): string | null {
  if (walk.length === 0) return null;
  const at = from === null ? -1 : walk.indexOf(from);
  if (at < 0) return by === 1 ? walk[0]! : walk[walk.length - 1]!;
  return walk[Math.max(0, Math.min(walk.length - 1, at + by))]!;
}

// ----- replacing -----

/** What a replace is about to change. */
export type Plan = {
  files: FileToChange[];
  /** How many matches `files` hold. */
  count: number;
  /** Files that are open with edits that are not saved: replacing on disk would lose track of them. */
  unsaved: string[];
};

/** Lays out a replace of the given files' matches. Files with unsaved edits are set aside, not changed. */
export function planOf(groups: Group[], unsaved: string[]): Plan {
  const dirty = new Set(unsaved);
  const plan: Plan = { files: [], count: 0, unsaved: [] };
  for (const group of groups) {
    if (group.rows.length === 0) continue;
    if (dirty.has(group.path)) {
      plan.unsaved.push(group.path);
      continue;
    }
    plan.files.push({
      path: group.path,
      version: group.version,
      matches: group.rows.map((row) => ({ line: row.line, from: row.from, to: row.to })),
    });
    plan.count += group.rows.length;
  }
  return plan;
}

/** A replace that touches more than one file asks first. */
export const asksFirst = (plan: Plan): boolean => plan.files.length > 1;

/** "Replace 14 matches in 3 files?" */
export function questionOf(plan: Plan): string {
  const files = plan.files.length;
  return `Replace ${plan.count} ${plan.count === 1 ? 'match' : 'matches'} in ${files} ${files === 1 ? 'file' : 'files'}?`;
}

/** What a replace did, and what it left as it was and why, each in a sentence. */
export function outcomeOf(done: Replaced | null, unsaved: string[]): { done: string | null; left: string[] } {
  const left = unsaved.map(
    (path) => `${path} has edits that are not saved, so it was left as it is. Save it and replace again.`,
  );
  if (!done) return { done: null, left };
  for (const file of done.files) {
    if (file.problem) left.push(`${file.path} was left as it is. ${file.problem}`);
  }
  const said =
    done.replaced === 0
      ? null
      : `Replaced ${done.replaced} ${done.replaced === 1 ? 'match' : 'matches'} in ${done.fileCount} ${done.fileCount === 1 ? 'file' : 'files'}.`;
  return { done: said, left };
}

// ----- what is kept per task -----

/** The search of one task, as it stands. It is kept while the task is away from the screen. */
export type FindState = Asked & {
  /** The search stands beside the code, in place of the tree. */
  open: boolean;
  /** The box "Replace with" is shown. */
  replacing: boolean;
  replacement: string;
  /** The boxes that name files are shown. */
  naming: boolean;
  /** What the results on screen were asked with. `null` before the first answer. */
  asked: Asked | null;
  found: Found | null;
  searching: boolean;
  unreadable: Unreadable | null;
  /** The core could not be asked. */
  failure: string | null;
  /** Files whose matches are folded away, by path. */
  folded: Record<string, boolean | undefined>;
  left: LeftOut;
};

const fresh = (): FindState => ({
  query: '',
  matchCase: false,
  wholeWord: false,
  regex: false,
  include: '',
  exclude: '',
  open: false,
  replacing: false,
  replacement: '',
  naming: false,
  asked: null,
  found: null,
  searching: false,
  unreadable: null,
  failure: null,
  folded: {},
  left: { files: [], matches: [] },
});

const [finds, setFinds] = createStore<Record<string, FindState>>({});
const nothing = fresh();

export function findOf(taskId: string): FindState {
  return finds[taskId] ?? nothing;
}

export function setFind(taskId: string, change: Partial<FindState>) {
  if (!finds[taskId]) setFinds(taskId, fresh());
  setFinds(taskId, change);
}

/** What the boxes and switches of a task ask for right now. */
export function askedOf(state: FindState): Asked {
  const { query, matchCase, wholeWord, regex, include, exclude } = state;
  return { query, matchCase, wholeWord, regex, include, exclude };
}

export const sameAsked = (a: Asked | null, b: Asked | null): boolean =>
  a !== null &&
  b !== null &&
  a.query === b.query &&
  a.matchCase === b.matchCase &&
  a.wholeWord === b.wholeWord &&
  a.regex === b.regex &&
  a.include === b.include &&
  a.exclude === b.exclude;

export function setFolded(taskId: string, path: string, folded: boolean) {
  setFind(taskId, {});
  setFinds(taskId, 'folded', path, folded || undefined);
}

/** Takes a file, or one match, out of the list. It comes back with the next search for something else. */
export function leaveOut(taskId: string, what: { file: string } | { match: string }) {
  const left = findOf(taskId).left;
  setFind(taskId, {
    left:
      'file' in what
        ? { files: [...left.files, what.file], matches: left.matches }
        : { files: left.files, matches: [...left.matches, what.match] },
  });
}

/** How long after the last key the core is asked. */
export const TYPING_PAUSE = 250;

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** The number of the newest search of each task: an answer to an older one is dropped. */
const runs = new Map<string, number>();

/**
 * Asks the core for what the boxes of a task say now. An answer that a newer
 * question overtook is dropped. Asking again for the same thing (after a
 * replace, or when files changed) keeps what was folded and left out.
 */
export async function searchNow(taskId: string, ask: typeof findInProject = findInProject): Promise<void> {
  clearTimeout(timers.get(taskId));
  timers.delete(taskId);
  const run = (runs.get(taskId) ?? 0) + 1;
  runs.set(taskId, run);
  const state = findOf(taskId);
  const asked = askedOf(state);
  const again = sameAsked(asked, state.asked);
  if (asked.query === '') {
    setFind(taskId, {
      asked: null,
      found: null,
      searching: false,
      unreadable: null,
      failure: null,
      folded: {},
      left: { files: [], matches: [] },
    });
    return;
  }
  setFind(taskId, { searching: true });
  let change: Partial<FindState>;
  try {
    const answer = await ask(taskId, asked);
    if (runs.get(taskId) !== run) return;
    if ('superseded' in answer) {
      // The core let go of this search for a newer one of the same window: one of another task.
      // What is shown stays; the panel asks again when this task is looked at next.
      setFind(taskId, { searching: false });
      return;
    }
    if ('unreadable' in answer) change = { unreadable: answer.unreadable, found: null, asked, failure: null };
    else change = { found: answer, asked, unreadable: null, failure: null };
  } catch (error) {
    if (runs.get(taskId) !== run) return;
    change = { failure: error instanceof Error ? error.message : String(error), found: null, asked, unreadable: null };
  }
  // Another search starts with everything unfolded and nothing left out.
  setFind(taskId, { ...change, searching: false, ...(again ? {} : { folded: {}, left: { files: [], matches: [] } }) });
}

/** Asks a moment later, unless asked again meanwhile: for typing. */
export function searchSoon(taskId: string, pause = TYPING_PAUSE) {
  clearTimeout(timers.get(taskId));
  timers.set(
    taskId,
    setTimeout(() => void searchNow(taskId), pause),
  );
}

// ----- opening the search from elsewhere -----

/** A request to show the search of a task, from a key or a menu. */
export type FindRequest = {
  taskId: string;
  /** What to look for. Without it the selection in the editor is taken, if there is one on one line. */
  query?: string;
  /** The folder to look in. */
  include?: string;
  nonce: number;
};

const [findRequest, setFindRequest] = createSignal<FindRequest | null>(null);
export { findRequest };

let nonce = 0;
export function showFind(taskId: string, what: { query?: string; include?: string } = {}) {
  setFindRequest({ taskId, ...what, nonce: ++nonce });
}

let taken = 0;
/**
 * Gives the request for a task's search, once. The view of a task is made
 * anew when the user comes back to the task, and must not answer again what
 * was answered the last time.
 */
export function takeFindRequest(taskId: string): FindRequest | null {
  const request = findRequest();
  if (!request || request.taskId !== taskId || request.nonce === taken) return null;
  taken = request.nonce;
  return request;
}
