import { foldWords, gistOf } from './feed';
import type { Checkpoint, DiffLine, FeedItem, FileDiff } from './store';

/**
 * Looking back at a task: the words for its points, the code at a point beside the code at
 * another moment, and the conversation cut at a point. Nothing here reads or changes anything.
 */

/** What the code at a point is, after the word under it: "the code before “…”". */
export function pointDetail(point: Checkpoint): string {
  switch (point.kind) {
    case 'start':
      return 'the code before your first message';
    case 'message':
      return `the code before “${point.label}”`;
    case 'edit':
      return 'the code before your edit by hand';
    case 'rewind':
      return 'the code before going back';
  }
}

/** The word under a point on the line of points. */
export function pointWord(point: Checkpoint): string {
  switch (point.kind) {
    case 'start':
      return 'Start';
    case 'message':
      return 'Your message';
    case 'edit':
      return 'Edit by hand';
    case 'rewind':
      return 'Going back';
  }
}

/**
 * What going back to `to` does to the work after the point `one`: undoes it, or leaves it, when
 * it is the user's own edits and they are kept. `null` for work before `to`, and where nothing changed.
 */
export function fateOf(one: Checkpoint, to: Checkpoint | undefined, keepMine: boolean): 'undone' | 'stays' | null {
  if (!to || one.n < to.n || one.files === 0) return null;
  return one.who === 'you' && keepMine ? 'stays' : 'undone';
}

/** One line of code on one side, or the room left where the other side has a line this one has not. */
export type SideLine = { no: number | null; text: string; kind: 'same' | 'gone' | 'new' | 'blank' };
export type SideRow = { left: SideLine; right: SideLine };
/** A stretch of a file on both sides: the lines it covers on each, and its rows. */
export type SideHunk = { left: [number, number] | null; right: [number, number] | null; rows: SideRow[] };

const BLANK: SideLine = { no: null, text: '', kind: 'blank' };

function lineRange(numbers: (number | null)[]): [number, number] | null {
  const known = numbers.filter((no): no is number => no !== null);
  return known.length > 0 ? [Math.min(...known), Math.max(...known)] : null;
}

/**
 * One file's changes as two columns: the earlier moment on the left, the later on the right.
 * `earlier` says which side of the diff is the earlier moment: "checkpoint:<n>" compares now (old)
 * with the point (new), so its earlier side is `new`; "between:<a>:<b>" goes from old to new.
 * A line only the earlier moment has was taken out since (`gone`, on the left); one only the later
 * has was put in since (`new`, on the right). A run of each stands side by side, the shorter
 * padded with room, so the lines around them stay level.
 */
export function sideBySide(diff: FileDiff, earlier: 'old' | 'new'): SideHunk[] {
  const goneKind: DiffLine['kind'] = earlier === 'old' ? 'remove' : 'add';
  const leftNo = (line: DiffLine) => (earlier === 'old' ? line.oldNo : line.newNo);
  const rightNo = (line: DiffLine) => (earlier === 'old' ? line.newNo : line.oldNo);
  return diff.hunks.map((hunk) => {
    const rows: SideRow[] = [];
    let gone: SideLine[] = [];
    let put: SideLine[] = [];
    const flush = () => {
      for (let index = 0; index < Math.max(gone.length, put.length); index++) {
        rows.push({ left: gone[index] ?? BLANK, right: put[index] ?? BLANK });
      }
      gone = [];
      put = [];
    };
    for (const line of hunk.lines) {
      if (line.kind === 'context') {
        flush();
        rows.push({
          left: { no: leftNo(line), text: line.text, kind: 'same' },
          right: { no: rightNo(line), text: line.text, kind: 'same' },
        });
      } else if (line.kind === goneKind) gone.push({ no: leftNo(line), text: line.text, kind: 'gone' });
      else put.push({ no: rightNo(line), text: line.text, kind: 'new' });
    }
    flush();
    return {
      left: lineRange(rows.map((row) => row.left.no)),
      right: lineRange(rows.map((row) => row.right.no)),
      rows,
    };
  });
}

/** "Lines 2–3", "Line 4", or nothing for a side that has no line in the stretch. */
export function linesWords(range: [number, number] | null): string {
  if (!range) return 'No lines';
  return range[0] === range[1] ? `Line ${range[0]}` : `Lines ${range[0]}–${range[1]}`;
}

/** One line of the conversation as it is read while looking back: who said or did what, and when. */
export type ThenLine = { seq?: number; at: number } & (
  | { kind: 'asked'; text: string }
  /** The agent's last word in a turn, or how much it did when it said nothing. */
  | { kind: 'answer'; text: string }
  | { kind: 'edit'; path: string }
  | { kind: 'file'; action: string; path: string; to: string | null }
  | { kind: 'back'; toAt: number }
);

/**
 * The conversation in a few lines: each message of the user, what the agent said last in each turn
 * (or what it did, when it said nothing), and what the user did by hand. Every line keeps the
 * number of its event, so a point can be placed among them exactly.
 */
export function thenLines(feed: readonly FeedItem[]): ThenLine[] {
  // Where each turn's last word stands: the last thing the agent said, else its last step.
  const last = new Map<number, string>();
  let start = 0;
  const close = (end: number) => {
    const turn = feed.slice(start, end);
    const said = turn.findLastIndex((entry) => entry.kind === 'agent' && gistOf(entry.text) !== '');
    const saying = turn[said];
    if (saying?.kind === 'agent') {
      last.set(start + said, gistOf(saying.text));
      return;
    }
    const step = turn.findLastIndex((entry) => entry.kind === 'tool');
    if (step >= 0)
      last.set(
        start + step,
        foldWords(
          turn.filter((entry) => entry.kind !== 'user'),
          true,
        ),
      );
  };
  feed.forEach((entry, index) => {
    if (entry.kind === 'user') {
      close(index);
      start = index;
    }
  });
  close(feed.length);

  const lines: ThenLine[] = [];
  feed.forEach((entry, index) => {
    const when = { seq: entry.seq, at: entry.at };
    switch (entry.kind) {
      case 'user':
        lines.push({ ...when, kind: 'asked', text: entry.text });
        break;
      case 'edit':
        lines.push({ ...when, kind: 'edit', path: entry.path });
        break;
      case 'file':
        lines.push({ ...when, kind: 'file', action: entry.action, path: entry.path, to: entry.to });
        break;
      case 'rewound':
        lines.push({ ...when, kind: 'back', toAt: entry.toAt });
        break;
      default: {
        const word = last.get(index);
        if (word) lines.push({ ...when, kind: 'answer', text: word });
      }
    }
  });
  return lines;
}

/**
 * Where a point falls among the lines: the index of the first line that came after it. A line is
 * placed by the number of its event; one without a number, by its time.
 */
export function laterFrom(lines: readonly ThenLine[], point: { seq: number; at: number }): number {
  const after = lines.findIndex((line) => (line.seq !== undefined ? line.seq > point.seq : line.at > point.at));
  return after < 0 ? lines.length : after;
}
