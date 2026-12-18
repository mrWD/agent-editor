import { describe, expect, it } from 'vitest';
import {
  changedLines,
  endedWords,
  foldFailed,
  foldParts,
  foldWords,
  gistOf,
  keepRows,
  linesSaid,
  oneLine,
  rowsOf,
  tookWords,
  type Row,
} from './feed';
import type { FeedItem } from './store';

let clock = 0;
const at = () => (clock += 1000);
const user = (text: string): FeedItem => ({ kind: 'user', text, edited: [], images: [], attached: [], at: at() });
const agent = (text: string): FeedItem => ({ kind: 'agent', text, at: at() });
const thought = (text: string): FeedItem => ({ kind: 'thought', text, at: at() });
const tool = (toolKind: string, title: string, path: string | null = null, status = 'completed'): FeedItem => ({
  kind: 'tool',
  id: `${toolKind}-${title}`,
  title,
  toolKind,
  status,
  path,
  diff: null,
  lines: [],
  ended: null,
  at: at(),
});
const plan = (): FeedItem => ({ kind: 'plan', entries: [{ content: 'Read', status: 'completed' }], at: at() });
const asked = (answered: boolean): FeedItem => ({
  kind: 'permission',
  requestId: 'r1',
  title: 'Edit src/a.ts',
  toolKind: 'edit',
  diff: null,
  options: [],
  answered,
  chosen: answered ? 'allow' : null,
  at: at(),
});

/**
 * The rows in a few signs: an entry by its kind (with `*` where the agent's name stands), a fold by
 * what it holds, and a turn that is one line by what it opens to.
 */
const drawn = (rows: Row[]): string[] =>
  rows.map((row) =>
    row.kind === 'entry'
      ? `${row.entry.kind}${row.lead ? '*' : ''}`
      : row.kind === 'turn'
        ? `turn(${drawn(row.rows).join(', ')})`
        : `[${row.entries.map((entry) => entry.kind).join(' ')}]${row.whole ? ' whole' : ''}${row.live ? ' live' : ''}`,
  );

describe('the conversation as it is read', () => {
  it('folds each run of three steps or more in the latest turn and leaves what the agent says open', () => {
    const feed = [
      user('Fix the limit'),
      plan(),
      thought('Where is it?'),
      tool('read', 'Read a.ts', 'src/a.ts'),
      tool('search', 'grep limit'),
      tool('execute', 'npm test'),
      agent('It is in a.ts.'),
      tool('edit', 'Edit a.ts', 'src/a.ts'),
      tool('execute', 'npm test'),
      agent('Done.'),
    ];
    expect(drawn(rowsOf(feed, false, false))).toEqual([
      'user',
      'plan',
      '[thought tool tool tool]',
      'agent*',
      'tool',
      'tool',
      'agent',
    ]);
  });

  it('shows one step or two as they are, and a thought only inside a fold', () => {
    const feed = [user('Look'), thought('Hm'), tool('read', 'Read a.ts', 'src/a.ts'), thought('I see'), agent('Here.')];
    expect(drawn(rowsOf(feed, false, false))).toEqual(['user', 'tool', 'agent*']);
    expect(drawn(rowsOf([user('Look'), thought('Hm'), agent('Here.')], false, false))).toEqual(['user', 'agent*']);
  });

  it('folds a turn that was answered since into one line, which opens on what was asked and the last word', () => {
    const feed = [
      user('First'),
      plan(),
      tool('read', 'Read a.ts', 'src/a.ts'),
      agent('Looking.'),
      asked(true),
      tool('edit', 'Edit a.ts', 'src/a.ts'),
      agent('Changed it.'),
      user('Second'),
      tool('execute', 'npm test'),
      agent('Green.'),
    ];
    const rows = rowsOf(feed, false, false);
    expect(drawn(rows)).toEqual([
      'turn(user, [plan tool agent permission tool] whole, agent*)',
      'user',
      'tool',
      'agent*',
    ]);
    // The line says what was asked and what the agent said last.
    const turn = rows[0]!;
    expect(turn.kind === 'turn' && [turn.asked.text, turn.answer?.text, turn.entries.length]).toEqual([
      'First',
      'Changed it.',
      6,
    ]);
  });

  it('leaves a turn without a message of the user as it was, and keeps out of a turn what the user did', () => {
    const edit: FeedItem = { kind: 'edit', path: 'src/a.ts', at: at() };
    const stopped: FeedItem = { kind: 'notice', text: 'You stopped this turn.', tone: 'muted', at: at() };
    const edited: FeedItem = { kind: 'edit', path: 'src/b.ts', at: at() };
    const feed = [edit, user('First'), tool('read', 'a', 'a'), edited, stopped, user('Second'), agent('Here.')];
    const rows = rowsOf(feed, false, false);
    // What the user did and what the editor said stand under the line of the turn, as they are.
    expect(drawn(rows)).toEqual(['edit', 'turn(user, tool)', 'edit', 'notice', 'user', 'agent*']);
    expect(rows[1]!.kind === 'turn' && rows[1]!.answer).toBeNull();
  });

  it('never folds what needs the user', () => {
    const notice: FeedItem = { kind: 'notice', text: 'The agent stopped', tone: 'danger', at: at() };
    const steps = [tool('read', 'a', 'a'), tool('read', 'b', 'b'), tool('read', 'c', 'c')];
    const feed = [user('First'), ...steps, asked(false), notice, user('Second')];
    // The turn is one line all the same; what needs the user stands under it.
    expect(drawn(rowsOf(feed, false, false))).toEqual([
      'turn(user, [tool tool tool] whole)',
      'permission',
      'notice',
      'user',
    ]);
  });

  it('says what the agent is at while the last fold is still growing', () => {
    const steps = [
      tool('execute', 'npm ci'),
      tool('execute', 'npm run build'),
      tool('execute', 'npm test', null, 'in_progress'),
    ];
    const feed = [user('Go'), ...steps];
    expect(drawn(rowsOf(feed, true, false))).toEqual(['user', '[tool tool tool] live']);
    expect(drawn(rowsOf(feed, false, false))).toEqual(['user', '[tool tool tool]']);
    // A fold that a message has closed is not the one being worked in.
    expect(drawn(rowsOf([...feed, agent('Tests run.')], true, false))).toEqual(['user', '[tool tool tool]', 'agent*']);
  });

  it('shows everything one under another when asked to, with the name once in a turn', () => {
    const feed = [
      user('Go'),
      thought('Hm'),
      tool('read', 'a', 'a'),
      agent('One.'),
      tool('read', 'b', 'b'),
      agent('Two.'),
    ];
    expect(drawn(rowsOf(feed, false, true))).toEqual(['user', 'thought', 'tool', 'agent*', 'tool', 'agent']);
  });

  it('keeps a row that did not change, so what is drawn for it stays', () => {
    const feed = [user('Go'), tool('read', 'a', 'a'), tool('read', 'b', 'b'), tool('read', 'c', 'c'), agent('One.')];
    const before = keepRows([], rowsOf(feed, true, false));
    const grown = [...feed, tool('execute', 'npm ci'), tool('execute', 'npm test'), tool('execute', 'npm run lint')];
    const after = keepRows(before, rowsOf(grown, true, false));
    expect(drawn(after)).toEqual(['user', '[tool tool tool]', 'agent*', '[tool tool tool] live']);
    expect(after.slice(0, 3).every((row, index) => row === before[index])).toBe(true);
    // The fold that grew is a new row under the same name: it stays open if it was.
    const more = keepRows(after, rowsOf([...grown, tool('execute', 'npm run build')], true, false));
    expect(more[3]).not.toBe(after[3]);
    expect(more[3]!.key).toBe(after[3]!.key);
  });

  it('keeps a turn that is one line while the next one grows, and what it opens to', () => {
    const feed = [user('First'), tool('read', 'a', 'a'), agent('One.'), user('Second')];
    const before = keepRows([], rowsOf(feed, true, false));
    const after = keepRows(before, rowsOf([...feed, tool('read', 'b', 'b')], true, false));
    expect(drawn(after)).toEqual(['turn(user, tool, agent*)', 'user', 'tool']);
    expect(after[0]).toBe(before[0]);
  });
});

describe('the first line of an answer', () => {
  it('reads as words, without the marks of Markdown', () => {
    expect(gistOf('## Done\n\nThe limit is five.')).toBe('Done');
    expect(gistOf('\n- **Five** attempts in `rateLimit.ts`, see [the docs](https://x.dev).')).toBe(
      'Five attempts in rateLimit.ts, see the docs.',
    );
    expect(gistOf('rate_limit_window is   kept')).toBe('rate_limit_window is kept');
    expect(gistOf('')).toBe('');
  });
});

describe('the line a fold is closed to', () => {
  it('counts the steps by what they were, each file once', () => {
    const entries = [
      tool('execute', 'npm ci'),
      tool('execute', 'npm test'),
      tool('read', 'Read a.ts', 'src/a.ts'),
      tool('read', 'Read a.ts again', 'src/a.ts'),
      tool('read', 'Read b.ts', 'src/b.ts'),
      tool('edit', 'Edit a.ts', 'src/a.ts'),
      tool('search', 'grep'),
      tool('fetch', 'https://example.com'),
      tool('think', 'Plan'),
      thought('Hm'),
    ];
    expect(foldParts(entries)).toEqual([
      'ran 2 commands',
      'read 2 files',
      'edited 1 file',
      'searched 1 time',
      'fetched 1 page',
      '1 other step',
    ]);
    expect(foldWords(entries.slice(0, 5), false)).toBe('Ran 2 commands, read 2 files');
    expect(foldWords([thought('a'), thought('b')], false)).toBe('2 steps');
  });

  it('says of a whole turn how long it took and how much it was', () => {
    clock = 0;
    const entries = [tool('execute', 'npm ci'), agent('Installing.'), tool('execute', 'npm test', null, 'failed')];
    expect(foldWords(entries, true)).toBe('Worked for 2s · 2 steps, 1 message');
    expect(foldFailed(entries)).toBe(1);
    // A conversation that was brought in may give every entry the same moment.
    const sameMoment = entries.map((entry) => ({ ...entry, at: 5 }));
    expect(foldWords(sameMoment, true)).toBe('Worked · 2 steps, 1 message');
  });

  it('reads a time as a person says it', () => {
    expect([
      tookWords(45_400),
      tookWords(192_000),
      tookWords(180_000),
      tookWords(3_960_000),
      tookWords(7_200_000),
    ]).toEqual(['45s', '3m 12s', '3m', '1h 6m', '2h']);
  });

  it('cuts a long command to its first line, and leaves a short one alone', () => {
    expect(oneLine('npm test')).toBeNull();
    expect(oneLine('cd ~/app &&\n  npm test\n')).toBe('cd ~/app && …');
    expect(oneLine('x'.repeat(200))).toBe(`${'x'.repeat(95)}…`);
    expect(oneLine('\n\nnpm test\n')).toBeNull();
  });
});

describe('what a step came to', () => {
  const edit = (path: string | null, lines: { path: string; added: number; removed: number }[]) => ({
    ...(tool('edit', 'Edit', path) as Extract<FeedItem, { kind: 'tool' }>),
    lines,
  });

  it('shows the lines a change made to the file its step names, and nothing for a change of no line', () => {
    const counted = [
      { path: 'src/a.ts', added: 9, removed: 1 },
      { path: 'src/b.ts', added: 2, removed: 0 },
    ];
    expect(changedLines(edit('src/a.ts', counted))).toEqual({ path: 'src/a.ts', added: 9, removed: 1 });
    expect(changedLines(edit('src/b.ts', counted))).toEqual({ path: 'src/b.ts', added: 2, removed: 0 });
    expect(changedLines(edit('src/c.ts', counted))).toBeNull();
    expect(changedLines(edit(null, counted))).toBeNull();
    // Not counted, or counted to nothing: a rename, or a step whose agent sent nothing to count.
    expect(changedLines(edit('src/a.ts', []))).toBeNull();
    expect(changedLines(edit('src/a.ts', [{ path: 'src/a.ts', added: 0, removed: 0 }]))).toBeNull();
    // A file named by its name alone is the file of the step, when the step changed one file.
    expect(changedLines(edit('src/a.ts', [{ path: 'a.ts', added: 3, removed: 0 }]))).toMatchObject({ added: 3 });
    expect(changedLines(edit('src/a.ts', [{ path: 'a.ts', added: 3, removed: 0 }, counted[1]!]))).toBeNull();
  });

  it('reads the lines out in words, and says how a command ended', () => {
    expect(linesSaid({ path: 'a', added: 120, removed: 0 })).toBe('120 lines added');
    expect(linesSaid({ path: 'a', added: 9, removed: 1 })).toBe('9 lines added, 1 taken out');
    expect(linesSaid({ path: 'a', added: 0, removed: 1 })).toBe('1 line taken out');
    expect(endedWords({ passed: true, code: 0 })).toBe('passed');
    expect(endedWords({ passed: false, code: 1 })).toBe('failed · exit 1');
    expect(endedWords({ passed: false, code: null })).toBe('failed');
  });
});
