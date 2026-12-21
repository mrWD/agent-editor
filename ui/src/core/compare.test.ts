import { describe, expect, it } from 'vitest';
import {
  bestOf,
  choosePart,
  filesOf,
  linesWord,
  longTime,
  mixWords,
  money,
  othersOn,
  partsTaken,
  sectionsOf,
  takenOf,
  treeOf,
  whoWord,
  type Mix,
} from './compare';
import type { AlignedRow, Entrant, Versus } from './race';
import type { GitFile } from './store';

const file = (path: string, added: number, removed: number, kind: GitFile['kind'] = 'modified'): GitFile => ({
  path,
  kind,
  added,
  removed,
  binary: false,
  changes: 1,
});

const entrant = (taskId: string, over: Partial<Entrant> = {}): Entrant => ({
  taskId,
  agentId: taskId,
  agentName: taskId,
  short: null,
  state: 'idle',
  startedAt: 0,
  endedAt: 1000,
  ms: 1000,
  said: null,
  added: 0,
  removed: 0,
  files: [],
  checks: null,
  tests: null,
  cost: null,
  dependencies: { added: [], unread: [] },
  archived: false,
  reviews: [],
  problem: null,
  ...over,
});

describe('the best result in each row of the table', () => {
  it('is marked only where results have a value and are not all as good', () => {
    const claude = entrant('claude', {
      files: [file('a.ts', 140, 8)],
      added: 140,
      removed: 8,
      checks: { done: 3, total: 3, failed: 0, running: 0 },
      tests: { passed: 214, failed: 0 },
      cost: 0.94,
      ms: 552_000,
    });
    const codex = entrant('codex', {
      files: [file('b.ts', 88, 3)],
      added: 88,
      removed: 3,
      checks: { done: 2, total: 3, failed: 1, running: 0 },
      tests: { passed: 207, failed: 3 },
      cost: 0.61,
      ms: 400_000,
    });
    const gemini = entrant('gemini', {
      files: [file('c.ts', 231, 19), file('pyproject.toml', 1, 0)],
      added: 232,
      removed: 19,
      checks: { done: 3, total: 3, failed: 0, running: 0 },
      tests: { passed: 212, failed: 0 },
      dependencies: { added: [{ name: 'slowapi', file: 'pyproject.toml' }], unread: [] },
      cost: 0.22,
      ms: 690_000,
    });
    const best = bestOf([claude, codex, gemini]);
    expect(best.checks).toEqual(['claude', 'gemini']);
    expect(best.tests).toEqual(['claude']);
    expect(best.lines).toEqual(['codex']);
    expect(best.dependencies).toEqual(['claude', 'codex']);
    expect(best.time).toEqual(['codex']);
    expect(best.cost).toEqual(['gemini']);
    // Two that took the same seconds, two that cost nothing, one that changed nothing: no best.
    const same = bestOf([entrant('a', { ms: 1200, cost: 0 }), entrant('b', { ms: 900, cost: 0 })]);
    expect(same.time).toEqual([]);
    expect(same.cost).toEqual([]);
    expect(bestOf([claude, entrant('idle')]).lines).toEqual([]);
    // One still at work has no time yet.
    expect(bestOf([claude, entrant('busy', { state: 'running', ms: 10 })]).time).toEqual([]);
  });

  it('says how long a result took and what it cost, as it was reported', () => {
    expect(longTime(400)).toBe('1 s');
    expect(longTime(552_000)).toBe('9 min 12 s');
    expect(longTime(600_000)).toBe('10 min');
    expect(longTime(3_900_000)).toBe('1 h 5 min');
    expect(money(0.94)).toBe('$0.94');
    expect(money(0)).toBe('$0.00');
    expect(money(0.001)).toBe('under $0.01');
  });
});

describe('the files of every result', () => {
  it('are listed once each, as a tree with its folders first or as a list', () => {
    const lines = filesOf([
      entrant('claude', { files: [file('app/auth/router.py', 5, 2), file('tests/conftest.py', 7, 6)] }),
      entrant('gemini', {
        files: [file('app/auth/router.py', 6, 1), file('app/main.py', 16, 14), file('pyproject.toml', 1, 0)],
      }),
    ]);
    expect(lines.map((line) => line.path)).toEqual([
      'app/auth/router.py',
      'app/main.py',
      'pyproject.toml',
      'tests/conftest.py',
    ]);
    expect(Object.keys(lines[0]!.by)).toEqual(['claude', 'gemini']);
    const tree = treeOf(lines, false).map((row) => `${'  '.repeat(row.depth)}${row.name}`);
    expect(tree).toEqual([
      'app/',
      '  auth/',
      '    router.py',
      '  main.py',
      'tests/',
      '  conftest.py',
      'pyproject.toml',
    ]);
    expect(treeOf(lines, true).map((row) => row.name)).toEqual(lines.map((line) => line.path));
  });
});

describe('a mix of results', () => {
  const mix: Mix = {
    base: 'claude',
    files: {
      'tests/test_limit.py': {
        parts: [
          { index: 2, from: 'gemini' },
          { index: 3, from: 'codex' },
          { index: 4, from: 'gemini' },
        ],
        against: ['gemini', 'codex'],
        fingerprint: 'f1',
      },
      'app/limiter.py': { whole: 'gemini' },
      'app/deps.py': { parts: [{ index: 0, from: 'codex' }], against: ['codex'], fingerprint: 'f2' },
    },
  };
  const names: Record<string, string> = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' };

  it('is said in words and sent as files, whole or in parts, the parts of one file from several results', () => {
    expect(mixWords(mix, (id) => names[id]!)).toBe(
      "Claude's result + 1 file and 2 parts from Gemini + 2 parts from Codex",
    );
    expect(takenOf(mix)).toEqual([
      { path: 'tests/test_limit.py', from: 'gemini', parts: [2, 4], against: ['gemini', 'codex'], fingerprint: 'f1' },
      { path: 'tests/test_limit.py', from: 'codex', parts: [3], against: ['gemini', 'codex'], fingerprint: 'f1' },
      { path: 'app/limiter.py', from: 'gemini' },
      { path: 'app/deps.py', from: 'codex', parts: [0], against: ['codex'], fingerprint: 'f2' },
    ]);
  });

  // The kept file against Gemini's and Codex's: only Gemini differs in part 0, both the same way
  // in part 1, and each its own way in part 2.
  const versus: Pick<Versus, 'pieces' | 'fingerprint'> = {
    fingerprint: 'now',
    pieces: [
      { kind: 'part', index: 0, a: { from: 1, lines: ['a'] }, versions: [{ by: ['gemini'], at: [1], lines: ['g'] }] },
      { kind: 'same', a: 2, lines: ['b'] },
      {
        kind: 'part',
        index: 1,
        a: { from: 3, lines: [] },
        versions: [{ by: ['gemini', 'codex'], at: [3, 3], lines: ['both'] }],
      },
      {
        kind: 'part',
        index: 2,
        a: { from: 3, lines: ['c'] },
        versions: [
          { by: ['gemini'], at: [4], lines: ['g2'] },
          { by: ['codex'], at: [4], lines: ['x2'] },
        ],
      },
    ],
  };
  const against = ['gemini', 'codex'];

  it('takes each part from one of the others, and of two that differ from one only', () => {
    let entry = choosePart(undefined, versus, against, 0, 'gemini');
    entry = choosePart(entry ?? undefined, versus, against, 2, 'codex');
    expect(entry).toEqual({
      parts: [
        { index: 0, from: 'gemini' },
        { index: 2, from: 'codex' },
      ],
      against,
      fingerprint: 'now',
    });
    // Taking part 2 from Gemini takes it from Gemini instead.
    entry = choosePart(entry ?? undefined, versus, against, 2, 'gemini');
    expect(partsTaken(entry ?? undefined, versus, against)).toEqual(
      new Map([
        [0, 'gemini'],
        [2, 'gemini'],
      ]),
    );
    // Put back as the kept file has them, and nothing is left.
    entry = choosePart(entry ?? undefined, versus, against, 0, null);
    expect(choosePart(entry ?? undefined, versus, against, 2, null)).toBeNull();
  });

  it('reads a file taken whole as every part that result has its own way, and starts again what it cannot show', () => {
    expect(partsTaken({ whole: 'codex' }, versus, against)).toEqual(
      new Map([
        [1, 'codex'],
        [2, 'codex'],
      ]),
    );
    // Whole from one result, then one part from the other: the rest stays as the first has it.
    expect(choosePart({ whole: 'codex' }, versus, against, 0, 'gemini')).toEqual({
      parts: [
        { index: 0, from: 'gemini' },
        { index: 1, from: 'codex' },
        { index: 2, from: 'codex' },
      ],
      against,
      fingerprint: 'now',
    });
    // Parts numbered against other results, or on files that changed since, are not shown here.
    const picked = { parts: [{ index: 0, from: 'gemini' }], against: ['gemini'], fingerprint: 'now' };
    expect(partsTaken(picked, versus, against)).toBeNull();
    expect(partsTaken({ ...picked, against, fingerprint: 'before' }, versus, against)).toBeNull();
    expect(partsTaken({ whole: 'claude' }, versus, against)).toBeNull();
    expect(choosePart(picked, versus, against, 1, 'codex')).toEqual({
      parts: [{ index: 1, from: 'codex' }],
      against,
      fingerprint: 'now',
    });
  });
});

describe('a file laid along the base', () => {
  // The base has five lines. Result 0 replaces line 2 and puts a line in after line 4; result 1
  // puts the same line in after line 4 and takes line 5 out; result 2 does not touch the file.
  const rows: AlignedRow[] = [
    {
      base: 1,
      text: 'a',
      cells: [
        { kind: 'same', no: 1 },
        { kind: 'same', no: 1 },
        { kind: 'same', no: 1 },
      ],
    },
    { base: 2, text: 'b', cells: [{ kind: 'removed' }, { kind: 'same', no: 2 }, { kind: 'same', no: 2 }] },
    { cells: [{ kind: 'added', no: 2, text: 'B' }, { kind: 'none' }, { kind: 'none' }] },
    {
      base: 3,
      text: 'c',
      cells: [
        { kind: 'same', no: 3 },
        { kind: 'same', no: 3 },
        { kind: 'same', no: 3 },
      ],
    },
    {
      base: 4,
      text: 'd',
      cells: [
        { kind: 'same', no: 4 },
        { kind: 'same', no: 4 },
        { kind: 'same', no: 4 },
      ],
    },
    { cells: [{ kind: 'added', no: 5, text: 'new' }, { kind: 'added', no: 5, text: 'new' }, { kind: 'none' }] },
    { base: 5, text: 'e', cells: [{ kind: 'same', no: 6 }, { kind: 'removed' }, { kind: 'same', no: 5 }] },
    ...[6, 7, 8, 9, 10, 11, 12, 13].map((base) => ({
      base,
      text: `line ${base}`,
      cells: [0, 1, 2].map(() => ({ kind: 'same' as const, no: base })),
    })),
  ];

  it('is cut into the changes, with lines around them, and the stretches nobody changed', () => {
    const sections = sectionsOf(rows, [0, 1, 2]);
    expect(sections.map((section) => section.kind)).toEqual(['change', 'same']);
    expect(sections[0]).toMatchObject({ first: 1, last: 8, who: [0, 1] });
    expect(linesWord(sections[0]!)).toBe('Lines 1 to 8');
    expect(linesWord(sections[1]!)).toBe('Lines 9 to 13');
    // Shown alone, the result that did nothing has nothing but the same lines.
    expect(sectionsOf(rows, [2]).map((section) => section.kind)).toEqual(['same']);
    expect(whoWord(['Claude', 'Gemini'], 3)).toBe('changed by Claude and Gemini');
    expect(whoWord(['Claude', 'Codex', 'Gemini'], 3)).toBe('changed by all three');
    expect(whoWord(['Gemini'], 3)).toBe('changed by Gemini only');
  });

  it('marks what the others did on the lines of one result', () => {
    // Line 2: result 0 replaced it; the others kept it.
    expect(othersOn(rows, 1, 0, [1, 2])).toEqual([]);
    // Line 4, from result 2's side: both others put a line in under it.
    expect(othersOn(rows, 4, 2, [0, 1])).toEqual([
      { at: 0, word: 'adds a line under it' },
      { at: 1, word: 'adds a line under it' },
    ]);
    // The line result 0 put in is the one result 1 put in there too.
    expect(othersOn(rows, 5, 0, [1, 2])).toEqual([{ at: 1, word: 'the same line' }]);
    // Line 5: result 1 took it out, result 0 kept it.
    expect(othersOn(rows, 6, 0, [1])).toEqual([{ at: 1, word: 'changes this line' }]);
  });
});
