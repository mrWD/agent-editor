import { describe, expect, it } from 'vitest';
import {
  barShares,
  benchChange,
  benchForAgent,
  benchRatio,
  buildName,
  bytesWords,
  durationWords,
  listed,
  perfTrouble,
  placesIn,
  readPerf,
  readPerfRun,
  runFailed,
  runTimes,
  slowerFirst,
  sizeChange,
  sizeForAgent,
  sizeRows,
  timingWords,
  type BenchRow,
} from './perf';

const weight = (gzip: number, kinds: [string, number][]) => ({
  builtAt: 1000,
  files: kinds.length,
  raw: gzip * 3,
  gzip,
  kinds: kinds.map(([kind, packed]) => ({ kind, files: 1, raw: packed * 3, gzip: packed })),
  maps: 0,
  cut: false,
});

const answer = {
  base: { commit: 'abc1234', copied: 'abc1234', note: null },
  builds: [
    {
      id: 'build',
      folder: '',
      command: 'npm run build',
      out: 'dist',
      named: '',
      task: weight(62_000, [
        ['js', 55_000],
        ['css', 5_000],
        ['html', 2_000],
      ]),
      base: weight(47_000, [
        ['js', 40_000],
        ['css', 5_000],
        ['images', 2_000],
      ]),
      changes: [
        { name: 'assets/charts-*.js', kind: 'js', base: null, task: 12_000 },
        { name: 'assets/index-*.js', kind: 'js', base: 40_000, task: 43_000 },
      ],
      more: 1,
    },
    { folder: 'no id' },
  ],
  benches: [
    {
      id: 'bench::cargo',
      folder: '',
      command: 'cargo bench',
      taskAt: 5,
      baseAt: 4,
      rows: [
        { name: 'parse', unit: 'ns', base: 1000, task: 700, change: -30, verdict: 'faster' },
        { name: 'sort', unit: 'ops', base: 500, task: 400, change: 25, verdict: 'slower' },
        { name: 'odd', unit: 'furlongs', base: null, task: 5, change: null, verdict: 'better' },
      ],
    },
  ],
  own: '',
};

describe('the size and the speed of a task', () => {
  it('reads what the core measured, and nothing it did not say', () => {
    const state = readPerf(answer);
    expect(state.builds).toHaveLength(1);
    expect(state.builds[0]!.task!.kinds.map((one) => one.kind)).toEqual(['js', 'css', 'html']);
    expect(state.benches[0]!.rows[2]).toEqual({
      name: 'odd',
      unit: 'ns',
      base: null,
      task: 5,
      change: null,
      verdict: null,
    });
    expect(readPerf(null)).toEqual({
      base: { commit: null, copied: null, note: null },
      builds: [],
      benches: [],
      own: '',
    });
    const bare = readPerf({ builds: [{ id: 'build', task: null, base: 'no' }] }).builds[0]!;
    expect([bare.task, bare.base, bare.out, bare.changes]).toEqual([null, null, null, []]);
  });

  it('says a weight in the unit it is read in', () => {
    expect(bytesWords(0)).toBe('0 B');
    expect(bytesWords(340)).toBe('340 B');
    expect(bytesWords(12_600)).toBe('12.3 KB');
    expect(bytesWords(340_000)).toBe('332 KB');
    expect(bytesWords(2_420_000)).toBe('2.31 MB');
  });

  it('says how a weight changed, and whether it grew', () => {
    expect(sizeChange(40_000, 43_000)).toEqual({ text: '+2.9 KB (+7.5%)', tone: 'grew' });
    expect(sizeChange(40_000, 52_000)).toEqual({ text: '+11.7 KB (+30%)', tone: 'grew' });
    expect(sizeChange(40_000, 30_000)).toEqual({ text: '−9.8 KB (−25%)', tone: 'shrank' });
    expect(sizeChange(5_000, 5_000)).toEqual({ text: 'the same', tone: 'plain' });
    expect(sizeChange(null, 12_000)).toEqual({ text: 'new', tone: 'grew' });
    expect(sizeChange(2_000, null)).toEqual({ text: 'gone', tone: 'shrank' });
    expect(sizeChange(0, 500)).toEqual({ text: '+500 B', tone: 'grew' });
    expect(sizeChange(null, null)).toEqual({ text: '', tone: 'plain' });
  });

  it('lays a build out kind by kind for both sides, a kind one side lacks as nothing', () => {
    const build = readPerf(answer).builds[0]!;
    expect(sizeRows(build)).toEqual([
      { label: 'Scripts', base: 40_000, task: 55_000 },
      { label: 'Styles', base: 5_000, task: 5_000 },
      { label: 'Pages', base: 0, task: 2_000 },
      { label: 'Pictures', base: 2_000, task: 0 },
      { label: 'All of it', base: 47_000, task: 62_000 },
    ]);
    // A side that was not built has no numbers at all, not zeros.
    expect(sizeRows({ ...build, base: null }).map((row) => row.base)).toEqual([null, null, null, null]);
    expect(sizeRows({ ...build, base: null, task: null })).toEqual([{ label: 'All of it', base: null, task: null }]);
    expect([buildName(build), buildName({ ...build, folder: 'ui' })]).toEqual(['the build', 'the build of ui']);
  });

  it('says a time and a rate in words', () => {
    expect(timingWords(0.9, 'ns')).toBe('0.9 ns');
    expect(timingWords(1234, 'ns')).toBe('1.23 µs');
    expect(timingWords(12_300_000, 'ns')).toBe('12.3 ms');
    expect(timingWords(1_204_000_000, 'ns')).toBe('1.20 s');
    expect(timingWords(1_234_567.89, 'ops')).toBe('1,234,568 a second');
    expect(timingWords(8.456, 'ops')).toBe('8.46 a second');
  });

  it('calls a benchmark faster or slower only as the core judged it', () => {
    const row = (change: number | null, verdict: BenchRow['verdict'], sides: [number | null, number | null] = [1, 1]) =>
      benchChange({ name: 'x', unit: 'ns', base: sides[0], task: sides[1], change, verdict });
    expect(row(-30, 'faster')).toEqual({ text: '30% less time', tone: 'good' });
    expect(row(25.4, 'slower')).toEqual({ text: '25% more time', tone: 'bad' });
    expect(row(5, 'same')).toEqual({ text: 'about the same (+5%)', tone: 'plain' });
    expect(row(-2.5, 'same')).toEqual({ text: 'about the same (−2.5%)', tone: 'plain' });
    expect(row(0, 'same')).toEqual({ text: 'the same', tone: 'plain' });
    expect(row(null, null, [null, 5])).toEqual({ text: 'new', tone: 'plain' });
    expect(row(null, null, [5, null])).toEqual({ text: 'gone', tone: 'plain' });
  });

  it('says both to the agent in words', () => {
    const state = readPerf(answer);
    expect(sizeForAgent(state.builds[0]!, 'abc1234')).toEqual({
      title: 'the size of the build',
      text: [
        'The size of the build (`npm run build`, which writes dist), as its files weigh packed with gzip.',
        '',
        'The task against the commit this branch left its base at (abc1234):',
        '- Scripts: 39.1 KB before, 53.7 KB now (+14.6 KB (+38%))',
        '- Styles: 4.9 KB before, 4.9 KB now (the same)',
        '- Pages: 0 B before, 2.0 KB now (+2.0 KB)',
        '- Pictures: 2.0 KB before, 0 B now (−2.0 KB (−100%))',
        '- All of it: 45.9 KB before, 60.5 KB now (+14.6 KB (+32%))',
        '',
        'What differs most (a * stands for the mark a build puts into a name):',
        '- assets/charts-*.js: not there before, 11.7 KB now',
        '- assets/index-*.js: 39.1 KB before, 42.0 KB now',
        '- and 1 more',
      ].join('\n'),
    });
    expect(sizeForAgent({ ...state.builds[0]!, base: null, changes: [] }, null).text).toContain(
      'Only the task was built. It weighs 60.5 KB.',
    );
    expect(sizeForAgent({ ...state.builds[0]!, base: null, task: null, changes: [] }, null).text).toContain(
      'The task was not built yet',
    );
    expect(benchForAgent(state.benches[0]!, 'abc1234')).toEqual({
      title: 'the benchmark cargo bench',
      text: [
        'The benchmark `cargo bench`, run at the top of the project: the task against the commit this branch left its base at (abc1234).',
        'One run of each; a difference of less than a tenth is not called one.',
        '',
        '- parse: 1.00 µs before, 700 ns now (30% less time)',
        '- sort: 500 a second before, 400 a second now (25% more time)',
        '- odd: 5 ns now (new)',
      ].join('\n'),
    });
    expect(benchForAgent({ ...state.benches[0]!, rows: [] }, null).text).toContain(
      'No numbers were read from what it printed.',
    );
  });
});

describe('what Perf says when something is wrong', () => {
  const row = (change: Partial<BenchRow>): BenchRow => ({
    name: 'bench_list_orders',
    unit: 'ns',
    base: 41_000_000,
    task: 58_000_000,
    change: 41,
    verdict: 'slower',
    ...change,
  });

  it('says how many times faster or slower in large, and the time in words under it', () => {
    expect(benchRatio(row({}))).toEqual({ big: '1.4× slower', small: '41% more time', tone: 'bad' });
    expect(benchRatio(row({ base: 31.2e9, task: 0.84e9, change: -97.3, verdict: 'faster' }))).toEqual({
      big: '37× faster',
      small: '97% less time',
      tone: 'good',
    });
    expect(benchRatio(row({ change: 7, verdict: 'same' }))).toEqual({
      big: 'About the same',
      small: '(+7%)',
      tone: 'plain',
    });
    expect(benchRatio(row({ base: null, change: null, verdict: null })).big).toBe('New');
    expect(benchRatio(row({ task: null, change: null, verdict: null })).big).toBe('Gone');
  });

  it('draws each row to its own scale and puts the slower ones first', () => {
    expect(barShares(row({ base: 40, task: 20 }))).toEqual({ base: 1, task: 0.5 });
    expect(barShares(row({ base: null, task: 0 }))).toEqual({ base: 0, task: 0 });
    const rows = [row({ name: 'a', verdict: 'faster' }), row({ name: 'b' }), row({ name: 'c', verdict: 'same' })];
    expect(slowerFirst(rows).map((one) => one.name)).toEqual(['b', 'a', 'c']);
  });

  it('puts what is wrong in one sentence: the builds that fail, then what got slower', () => {
    const state = readPerf({
      base: { commit: 'a41c9e2' },
      builds: [{ id: 'build:admin', folder: 'admin', command: 'npm run build' }],
      benches: [
        { id: 'bench', command: 'pytest', rows: [row({}), row({ name: 'fast', verdict: 'faster', change: -50 })] },
      ],
    });
    const parts = perfTrouble(state, [{ id: 'build:admin', side: 'task' }]);
    expect(parts).toEqual([
      'The build of admin fails on the task',
      'bench_list_orders takes 41% more time than on the base',
    ]);
    expect(listed(parts)).toBe(
      'The build of admin fails on the task and bench_list_orders takes 41% more time than on the base',
    );
    expect(listed(['a', 'b', 'c'])).toBe('a, b and c');
    expect(perfTrouble(state, [])).toHaveLength(1);
  });

  it('tells the places in files a build printed apart, so each opens at its line', () => {
    const line = "src/orders/OrderRow.tsx:42:26 - error TS2339: Property 'toFixed' does not exist.";
    expect(placesIn(line)).toEqual([
      { text: 'src/orders/OrderRow.tsx:42:26', path: 'src/orders/OrderRow.tsx', line: 42, column: 26 },
      { text: " - error TS2339: Property 'toFixed' does not exist." },
    ]);
    expect(placesIn('Found 1 error in ./src/a.ts(7,3).')).toEqual([
      { text: 'Found 1 error in ' },
      { text: './src/a.ts(7,3)', path: 'src/a.ts', line: 7, column: 3 },
      { text: '.' },
    ]);
    // An address or a time of day is no place in a file; an absolute path is not the project's.
    expect(placesIn('Serving at http://localhost:5173 at 12:30:45')).toEqual([
      { text: 'Serving at http://localhost:5173 at 12:30:45' },
    ]);
    expect(placesIn('/usr/lib/node.js:12')).toEqual([{ text: '/usr/lib/node.js:12' }]);
  });

  it('reads how long a run took as the core measured it, and says it in the unit that suits it', () => {
    const ended = readPerfRun({
      running: false,
      termId: null,
      exit: 2,
      output: 'error',
      startedAt: 1_734_500_000_000,
      tookMs: 6420,
    });
    expect(ended).toEqual({
      running: false,
      termId: null,
      exit: 2,
      output: 'error',
      startedAt: 1_734_500_000_000,
      tookMs: 6420,
    });
    expect(runFailed(ended)).toBe(true);
    // A core that says nothing of the time is taken at its word: no time is made up.
    expect(readPerfRun({ running: true, termId: 4, exit: null, output: null })).toEqual({
      running: true,
      termId: 4,
      exit: null,
      output: null,
      startedAt: null,
      tookMs: null,
    });
    expect(readPerfRun({ startedAt: 'soon', tookMs: -1 })).toMatchObject({ startedAt: null, tookMs: null });
    expect(runFailed({ ...ended, stopped: true })).toBe(false);
    expect(runFailed({ ...ended, exit: 0 })).toBe(false);
    expect(runFailed(null)).toBe(false);
    expect([durationWords(820), durationWords(6420), durationWords(125_000)]).toEqual(['820 ms', '6.4 s', '2 min 5 s']);
    const clock = () => '14:03';
    expect(runTimes(ended, clock)).toBe('ran 6.4 s · started 14:03');
    expect(runTimes(ended, clock, false)).toBe('ran 6.4 s');
    expect(runTimes({ ...ended, running: true, tookMs: null }, clock)).toBe('started 14:03');
    expect(runTimes({ ...ended, stopped: true }, clock)).toBe('started 14:03');
    expect(runTimes({ ...ended, startedAt: null, tookMs: null }, clock)).toBe('');
    expect(runTimes(null, clock)).toBe('');
  });
});
