import { describe, expect, it } from 'vitest';
import { fateOf, laterFrom, linesWords, pointDetail, sideBySide, thenLines } from './lookback';
import type { Checkpoint, FeedItem, FileDiff } from './store';

function point(n: number, change: Partial<Checkpoint> = {}): Checkpoint {
  return {
    n,
    at: 1000 * n,
    kind: 'message',
    label: `Message ${n}`,
    seq: n * 10,
    who: 'agent',
    files: 1,
    added: 1,
    removed: 1,
    paths: ['a.ts'],
    sameAsNow: false,
    ...change,
  };
}

/** A file whose line 2 was "b" at the point and is "B" now, with a line "c2" put in after line 3 since. */
const sinceThen: FileDiff = {
  path: 'a.ts',
  kind: 'modified',
  binary: false,
  added: 1,
  removed: 2,
  // As "checkpoint:<n>" gives it: from now (old) to the point (new).
  hunks: [
    {
      index: 0,
      fromLine: 1,
      toLine: 4,
      who: null,
      lines: [
        { kind: 'context', oldNo: 1, newNo: 1, text: 'a' },
        { kind: 'remove', oldNo: 2, newNo: null, text: 'B' },
        { kind: 'add', oldNo: null, newNo: 2, text: 'b' },
        { kind: 'context', oldNo: 3, newNo: 3, text: 'c' },
        { kind: 'remove', oldNo: 4, newNo: null, text: 'c2' },
        { kind: 'context', oldNo: 5, newNo: 4, text: 'd' },
      ],
    },
  ],
};

describe('looking back at a task', () => {
  it('names the code at each point by what came right after it', () => {
    expect(pointDetail(point(1, { kind: 'start' }))).toBe('the code before your first message');
    expect(pointDetail(point(2, { label: 'Fix the limit' }))).toBe('the code before “Fix the limit”');
    expect(pointDetail(point(3, { kind: 'edit' }))).toBe('the code before your edit by hand');
    expect(pointDetail(point(4, { kind: 'rewind' }))).toBe('the code before going back');
  });

  it('says what going back to a point does to the work after each point', () => {
    const to = point(2);
    expect(fateOf(point(1), to, true)).toBeNull();
    expect(fateOf(point(2), to, true)).toBe('undone');
    expect(fateOf(point(3, { files: 0 }), to, true)).toBeNull();
    expect(fateOf(point(4, { who: 'you' }), to, true)).toBe('stays');
    expect(fateOf(point(4, { who: 'you' }), to, false)).toBe('undone');
    expect(fateOf(point(4), undefined, true)).toBeNull();
  });

  it('sets the code then beside the code now, row for row', () => {
    const [hunk] = sideBySide(sinceThen, 'new');
    expect(hunk!.left).toEqual([1, 4]);
    expect(hunk!.right).toEqual([1, 5]);
    expect(
      hunk!.rows.map((row) => [
        row.left.kind,
        row.left.no,
        row.left.text,
        row.right.kind,
        row.right.no,
        row.right.text,
      ]),
    ).toEqual([
      ['same', 1, 'a', 'same', 1, 'a'],
      // What was there then and is gone stands on the left, level with what took its place.
      ['gone', 2, 'b', 'new', 2, 'B'],
      ['same', 3, 'c', 'same', 3, 'c'],
      // A line put in since has room left for it on the other side.
      ['blank', null, '', 'new', 4, 'c2'],
      ['same', 4, 'd', 'same', 5, 'd'],
    ]);
    expect(linesWords(hunk!.left)).toBe('Lines 1–4');
    expect(linesWords([7, 7])).toBe('Line 7');
    expect(linesWords(null)).toBe('No lines');
  });

  it('reads a diff from an earlier point to a later one the other way round', () => {
    // The same change as git gives it "between:<a>:<b>": from the earlier moment (old) to the later (new).
    const forward: FileDiff = {
      ...sinceThen,
      hunks: sinceThen.hunks.map((hunk) => ({
        ...hunk,
        lines: hunk.lines.map((line) => ({
          ...line,
          kind: line.kind === 'add' ? 'remove' : line.kind === 'remove' ? 'add' : 'context',
          oldNo: line.newNo,
          newNo: line.oldNo,
        })),
      })),
    };
    expect(sideBySide(forward, 'old')).toEqual(sideBySide(sinceThen, 'new'));
  });

  it('cuts the conversation into the lines that are read, each where its event was', () => {
    const feed: FeedItem[] = [
      { kind: 'user', text: 'Describe it', edited: [], images: [], attached: [], at: 100, seq: 1 },
      { kind: 'agent', text: 'Reading', at: 110, seq: 2 },
      {
        kind: 'tool',
        id: 't',
        title: 'Read a.ts',
        toolKind: 'read',
        status: 'completed',
        path: 'a.ts',
        diff: null,
        lines: [],
        ended: null,
        at: 120,
        seq: 3,
      },
      { kind: 'agent', text: '**It** limits logins.\nMore words.', at: 130, seq: 4 },
      { kind: 'user', text: 'Fix it', edited: [], images: [], attached: [], at: 200, seq: 6 },
      {
        kind: 'tool',
        id: 'u',
        title: 'Edit a.ts',
        toolKind: 'edit',
        status: 'completed',
        path: 'a.ts',
        diff: null,
        lines: [],
        ended: null,
        at: 210,
        seq: 7,
      },
      { kind: 'edit', path: 'src/a.ts', at: 300, seq: 9 },
      {
        kind: 'rewound',
        label: 'Fix it',
        toAt: 200,
        files: 1,
        kept: [],
        droppedMessages: false,
        undo: 5,
        at: 400,
        seq: 11,
      },
    ];
    const lines = thenLines(feed);
    expect(lines.map((line) => [line.kind, line.seq])).toEqual([
      ['asked', 1],
      ['answer', 4],
      ['asked', 6],
      ['answer', 7],
      ['edit', 9],
      ['back', 11],
    ]);
    // The last word of a turn, as words; a turn with nothing said says what was done.
    expect(lines[1]).toMatchObject({ text: 'It limits logins.' });
    expect(lines[3]).toMatchObject({ text: 'Worked · 1 step' });

    // A point before the second message falls right before it; one before the edit, before that.
    expect(laterFrom(lines, { seq: 5, at: 150 })).toBe(2);
    expect(laterFrom(lines, { seq: 8, at: 250 })).toBe(4);
    expect(laterFrom(lines, { seq: 20, at: 500 })).toBe(lines.length);
    // A line without a number is placed by its time.
    expect(laterFrom([{ kind: 'edit', path: 'a.ts', at: 300 }], { seq: 8, at: 250 })).toBe(0);
  });
});
