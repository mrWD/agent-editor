import { createStore, produce } from 'solid-js/store';
import { checksWord, type AlignedRow, type Entrant, type Taken, type Versus } from './race';
import type { GitFile } from './store';

/** The four ways of looking at a race's results. */
export type CompareTab = 'results' | 'files' | 'file' | 'agent';

/** A part of a file in a mix: its number, as `race.versus` gave it, and the result it is taken from. */
export type MixPart = { index: number; from: string };

/**
 * One file in a mix: taken whole from another result, or in parts, each from any of the results
 * the kept file was set `against` when `race.versus` numbered them.
 */
export type MixEntry = { whole: string } | { parts: MixPart[]; against: string[]; fingerprint: string };

/** The result that is kept, and what is taken into it from the others, file by file. */
export type Mix = { base: string; files: Record<string, MixEntry> };

/** How the Compare view of one race is set, for as long as the window is open. */
export type CompareState = {
  tab: CompareTab;
  /** The file shown in By file, and selected in By agent. */
  file: string | null;
  /** The result shown in By agent. */
  agent: string | null;
  /** The results left out of By file, and the ones whose marks are left out of By agent. */
  hidden: string[];
  /** By file: every result against the base, or two against each other. */
  against: 'base' | 'other';
  /** Against each other: the one result set against the kept one, or `null` for all the others. */
  other: string | null;
  /** Files: all of them, those every result changed, or those one changed alone. */
  filter: 'all' | 'shared' | 'alone';
  /** Files: as a list instead of a tree. */
  list: boolean;
  mix: Mix | null;
};

const fresh = (): CompareState => ({
  tab: 'results',
  file: null,
  agent: null,
  hidden: [],
  against: 'base',
  other: null,
  filter: 'all',
  list: false,
  mix: null,
});

const [views, setViews] = createStore<Record<string, CompareState>>({});

/** How the Compare view of a race is set. */
export function compareOf(raceId: string): CompareState {
  return views[raceId] ?? fresh();
}

/** Changes how the Compare view of a race is set. */
export function setCompare(raceId: string, change: Partial<CompareState>) {
  if (!views[raceId]) setViews(raceId, fresh());
  setViews(raceId, change);
}

/** Puts a file into the mix whose base is `base`, from another result, or takes it out (`entry` null). */
export function mixFile(raceId: string, base: string, path: string, entry: MixEntry | null) {
  if (!views[raceId]) setViews(raceId, fresh());
  setViews(
    raceId,
    produce((view) => {
      // A mix on another base is a mix of another result: it starts again.
      if (!view.mix || view.mix.base !== base) view.mix = { base, files: {} };
      if (entry) view.mix.files[path] = entry;
      else delete view.mix.files[path];
      if (Object.keys(view.mix.files).length === 0) view.mix = null;
    }),
  );
}

/** The results a file of the mix takes from, in the order of its parts. */
export function sourcesOf(entry: MixEntry): string[] {
  return 'whole' in entry ? [entry.whole] : [...new Set(entry.parts.map((part) => part.from))];
}

/** What the mix sends to the core: every file, whole or in parts, one entry for each result its parts come from. */
export function takenOf(mix: Mix): Taken[] {
  return Object.entries(mix.files).flatMap(([path, entry]): Taken[] =>
    'whole' in entry
      ? [{ path, from: entry.whole }]
      : sourcesOf(entry).map((from) => ({
          path,
          from,
          parts: entry.parts.filter((part) => part.from === from).map((part) => part.index),
          against: [...entry.against],
          fingerprint: entry.fingerprint,
        })),
  );
}

/**
 * The parts of one file the mix takes, by their numbers, as a comparison of the kept file against
 * `against` numbers them: a file taken whole from one of those results has every part that
 * result has its own way taken from it. `null` when the mix holds the file in a way this
 * comparison cannot show: whole from a result not in it, or in parts numbered against other
 * results or on files that have changed since.
 */
export function partsTaken(
  entry: MixEntry | undefined,
  versus: Pick<Versus, 'pieces' | 'fingerprint'>,
  against: string[],
): Map<number, string> | null {
  const taken = new Map<number, string>();
  if (!entry) return taken;
  if ('whole' in entry) {
    if (!against.includes(entry.whole)) return null;
    for (const piece of versus.pieces) {
      if (piece.kind === 'part' && piece.versions.some((version) => version.by.includes(entry.whole))) {
        taken.set(piece.index, entry.whole);
      }
    }
    return taken;
  }
  const same = entry.against.length === against.length && entry.against.every((id, at) => id === against[at]);
  if (!same || entry.fingerprint !== versus.fingerprint) return null;
  for (const part of entry.parts) taken.set(part.index, part.from);
  return taken;
}

/**
 * A file's entry in the mix with part `index` taken from `from`, or with it as the kept file has
 * it (`from` null). A part is taken from one result at most: taking it from another one takes it
 * from that one instead. What the comparison cannot show of the entry starts again. `null` when
 * no part is left.
 */
export function choosePart(
  entry: MixEntry | undefined,
  versus: Pick<Versus, 'pieces' | 'fingerprint'>,
  against: string[],
  index: number,
  from: string | null,
): MixEntry | null {
  if (!versus.fingerprint) return entry ?? null;
  const taken = partsTaken(entry, versus, against) ?? new Map<number, string>();
  if (from === null) taken.delete(index);
  else taken.set(index, from);
  if (taken.size === 0) return null;
  const parts = [...taken.entries()].sort(([a], [b]) => a - b).map(([at, by]) => ({ index: at, from: by }));
  return { parts, against: [...against], fingerprint: versus.fingerprint };
}

/** The mix in words: "Claude's result + 2 parts from Gemini + 1 file from Codex". */
export function mixWords(mix: Mix, nameOf: (taskId: string) => string): string {
  const from = new Map<string, { files: number; parts: number }>();
  const count = (taskId: string) => {
    const counted = from.get(taskId) ?? { files: 0, parts: 0 };
    from.set(taskId, counted);
    return counted;
  };
  for (const entry of Object.values(mix.files)) {
    if ('whole' in entry) count(entry.whole).files += 1;
    else for (const part of entry.parts) count(part.from).parts += 1;
  }
  const pieces = [...from.entries()].flatMap(([taskId, counted]) => {
    const said: string[] = [];
    if (counted.files > 0) said.push(`${counted.files} ${counted.files === 1 ? 'file' : 'files'}`);
    if (counted.parts > 0) said.push(`${counted.parts} ${counted.parts === 1 ? 'part' : 'parts'}`);
    return said.length > 0 ? [`${said.join(' and ')} from ${nameOf(taskId)}`] : [];
  });
  return [`${nameOf(mix.base)}'s result`, ...pieces].join(' + ');
}

/** How long a result took, with seconds under an hour: "12 s", "9 min 12 s", "1 h 5 min". */
export function longTime(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

/** An amount an agent reported, in dollars: "$0.94". Less than a cent that is not nothing says so. */
export function money(amount: number): string {
  if (amount > 0 && amount < 0.005) return 'under $0.01';
  return `$${amount.toFixed(2)}`;
}

// ---------- the best in each row ----------

export type Row = 'checks' | 'tests' | 'lines' | 'dependencies' | 'time' | 'cost';

/**
 * Which results are the best in each row of the table: every check passed, no test failed and
 * the most passed, the fewest lines changed, no new dependency, the least time, the least cost.
 * A row is marked only where at least two results have a value and they are not all as good.
 */
export function bestOf(entrants: Entrant[]): Record<Row, string[]> {
  const pick = (score: (one: Entrant) => number | null, lowest: boolean): string[] => {
    const scored = entrants
      .map((one) => ({ id: one.taskId, score: score(one) }))
      .filter((one): one is { id: string; score: number } => one.score !== null && Number.isFinite(one.score));
    if (scored.length < 2) return [];
    const values = scored.map((one) => one.score);
    const best = lowest ? Math.min(...values) : Math.max(...values);
    if (values.every((value) => value === best)) return [];
    return scored.filter((one) => one.score === best).map((one) => one.id);
  };
  const changed = (one: Entrant) => one.files.length > 0;
  return {
    checks: pick(
      (one) => (one.checks && one.checks.total > 0 ? (checksWord(one.checks).tone === 'good' ? 1 : 0) : null),
      false,
    ),
    tests: pick((one) => (one.tests ? (one.tests.failed > 0 ? -one.tests.failed : one.tests.passed) : null), false),
    // A result that changed nothing did not do the task: it is not the best at changing little.
    lines: pick((one) => (changed(one) ? one.added + one.removed : null), true),
    dependencies: pick(
      (one) => (changed(one) && one.dependencies.unread.length === 0 ? one.dependencies.added.length : null),
      true,
    ),
    // By the seconds that are shown: two results that both took "1 s" took as long.
    time: pick(
      (one) =>
        one.state === 'idle' || one.state === 'asleep' ? (one.ms === null ? null : Math.round(one.ms / 1000)) : null,
      true,
    ),
    cost: pick((one) => one.cost, true),
  };
}

// ---------- the files of every result ----------

/** One file some result changed, with what each result did to it. */
export type FileLine = { path: string; by: Record<string, GitFile> };

/** Every file any of the results changed, in the order of their paths. */
export function filesOf(entrants: Entrant[]): FileLine[] {
  const found = new Map<string, FileLine>();
  for (const one of entrants) {
    for (const file of one.files) {
      const line = found.get(file.path) ?? { path: file.path, by: {} };
      line.by[one.taskId] = file;
      found.set(file.path, line);
    }
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** A row of the Files table: a folder, or a file under it, each as deep as its folders go. */
export type TreeRow =
  | { kind: 'folder'; path: string; name: string; depth: number }
  | { kind: 'file'; line: FileLine; name: string; depth: number };

/** The files as a tree: every folder once, above the files and folders in it. As a list: the files alone, by path. */
export function treeOf(lines: FileLine[], list: boolean): TreeRow[] {
  if (list) return lines.map((line) => ({ kind: 'file', line, name: line.path, depth: 0 }));
  const rows: TreeRow[] = [];
  const opened = new Set<string>();
  // Folders before files at each level, the way a file tree lists them.
  const sorted = [...lines].sort((a, b) => {
    const pa = a.path.split('/');
    const pb = b.path.split('/');
    for (let at = 0; at < Math.min(pa.length, pb.length); at += 1) {
      const aFolder = at < pa.length - 1;
      const bFolder = at < pb.length - 1;
      if (pa[at] !== pb[at] || aFolder !== bFolder) {
        if (aFolder !== bFolder) return aFolder ? -1 : 1;
        return pa[at]!.localeCompare(pb[at]!);
      }
    }
    return pa.length - pb.length;
  });
  for (const line of sorted) {
    const parts = line.path.split('/');
    for (let at = 0; at < parts.length - 1; at += 1) {
      const folder = parts.slice(0, at + 1).join('/');
      if (!opened.has(folder)) {
        opened.add(folder);
        rows.push({ kind: 'folder', path: folder, name: `${parts[at]}/`, depth: at });
      }
    }
    rows.push({ kind: 'file', line, name: parts.at(-1)!, depth: parts.length - 1 });
  }
  return rows;
}

// ---------- one file, laid along the base ----------

/** How many lines around a change are shown with it. */
const AROUND = 3;

/** A stretch of a file laid along the base: one where somebody changed something, or one where nobody did. */
export type Section = {
  kind: 'change' | 'same';
  rows: AlignedRow[];
  /** The first and last line of the base in it; `null` when it holds none. */
  first: number | null;
  last: number | null;
  /** For a change: which of the results changed something in it, by their place in the rows. */
  who: number[];
};

/** Whether a row holds a change by the result at `at`. */
export const changedAt = (row: AlignedRow, at: number) =>
  row.cells[at]?.kind === 'added' || row.cells[at]?.kind === 'removed';

/**
 * Cuts a file laid along the base into stretches: every change by one of the results at `shown`,
 * with a few lines around it, and the stretches between, where none of them changed a line.
 */
export function sectionsOf(rows: AlignedRow[], shown: number[]): Section[] {
  const changed = rows.map((row) => shown.some((at) => changedAt(row, at)));
  const near = rows.map((_, index) => {
    for (let k = Math.max(0, index - AROUND); k <= Math.min(rows.length - 1, index + AROUND); k += 1) {
      if (changed[k]) return true;
    }
    return false;
  });
  const sections: Section[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const kind = near[index] ? 'change' : 'same';
    let section = sections.at(-1);
    if (!section || section.kind !== kind) {
      section = { kind, rows: [], first: null, last: null, who: [] };
      sections.push(section);
    }
    const row = rows[index]!;
    section.rows.push(row);
    if (row.base !== undefined) {
      section.first ??= row.base;
      section.last = row.base;
    }
    for (const at of shown) if (changedAt(row, at) && !section.who.includes(at)) section.who.push(at);
  }
  for (const section of sections) section.who.sort((a, b) => a - b);
  return sections;
}

/** "Lines 11 to 18", "Line 4", or "Lines put in at the end" for a stretch without the base's lines. */
export function linesWord(section: Pick<Section, 'first' | 'last'>): string {
  if (section.first === null || section.last === null) return 'New lines';
  return section.first === section.last ? `Line ${section.first}` : `Lines ${section.first} to ${section.last}`;
}

/** "changed by Claude only", "changed by Claude and Gemini", "changed by all three". */
export function whoWord(names: string[], of: number): string {
  if (names.length === 0) return '';
  if (names.length === 1) return of === 1 ? `changed by ${names[0]}` : `changed by ${names[0]} only`;
  if (names.length === of && of > 2) return `changed by all ${['', 'one', 'two', 'three', 'four'][of] ?? of}`;
  if (names.length === of) return 'changed by both';
  return `changed by ${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** What another result did on a row of one result's change. */
export type OtherMark = { at: number; word: string };

/**
 * What the other results did on the rows of the result at `me`: for a line of the base, whether
 * they took it out too, changed it while `me` kept it, or put a line in under it; for a line `me`
 * put in, whether one of them put in the same line there.
 */
export function othersOn(rows: AlignedRow[], index: number, me: number, others: number[]): OtherMark[] {
  const row = rows[index]!;
  const mine = row.cells[me];
  const marks: OtherMark[] = [];
  for (const at of others) {
    const theirs = row.cells[at];
    if (!mine || !theirs) continue;
    if (row.base !== undefined) {
      if (theirs.kind === 'removed')
        marks.push({ at, word: mine.kind === 'removed' ? 'takes it out too' : 'changes this line' });
      else {
        // The rows right under a line of the base hold what was put in after it.
        let next = index + 1;
        let puts = false;
        while (next < rows.length && rows[next]!.base === undefined) {
          if (rows[next]!.cells[at]?.kind === 'added') puts = true;
          next += 1;
        }
        const mineToo = rows.slice(index + 1, next).some((later) => later.cells[me]?.kind === 'added');
        if (puts && !mineToo) marks.push({ at, word: 'adds a line under it' });
      }
    } else if (mine.kind === 'added') {
      // Lines put in at the same place are matched by their text, wherever in that place they stand.
      let from = index;
      while (from > 0 && rows[from - 1]!.base === undefined) from -= 1;
      let to = index;
      while (to + 1 < rows.length && rows[to + 1]!.base === undefined) to += 1;
      const put = rows
        .slice(from, to + 1)
        .flatMap((one) => (one.cells[at]?.kind === 'added' ? [one.cells[at]!.text] : []));
      if (put.includes(mine.text)) marks.push({ at, word: 'the same line' });
      else if (put.length > 0 && theirs.kind === 'added') marks.push({ at, word: 'another line here' });
    }
  }
  return marks;
}
