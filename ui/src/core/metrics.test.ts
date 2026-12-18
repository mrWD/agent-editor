import { describe, expect, it } from 'vitest';
import {
  beforeWords,
  bigChange,
  commandWords,
  deltaWords,
  differWords,
  metricsTrouble,
  numberShares,
  shapeChanged,
  tableWords,
  wayWords,
  type MetricRow,
  type TableFile,
  metricsForAgent,
  numberWords,
  readMetrics,
  runSaid,
  sameWords,
  shapeWords,
  statsWords,
  tableForAgent,
  type ColumnStats,
} from './metrics';

const stats = (over: Partial<ColumnStats>): ColumnStats => ({
  empty: 0,
  numbers: false,
  min: null,
  max: null,
  mean: null,
  distinct: null,
  ...over,
});

const answer = {
  metrics: [
    {
      path: 'metrics.json',
      change: 'modified',
      rows: [
        { name: 'eval.accuracy', base: 0.9, task: 0.93, verdict: 'better', line: 3 },
        { name: 'eval.loss', base: 0.3, task: 0.35, verdict: 'worse', line: 4 },
        { name: 'rows', base: 100, task: 120, verdict: 'changed', line: null },
        { name: 'val.f1', base: null, task: 0.6, verdict: null, line: 'seven' },
        { base: 1 },
      ],
      same: 1,
    },
    { path: 'results/baseline.yaml', change: null, rows: [], same: 2 },
    { rows: [] },
  ],
  tables: [
    {
      path: 'data/predictions.csv',
      change: 'modified',
      base: { rows: 3, columns: 3, cut: false },
      task: { rows: 4, columns: 4, cut: false },
      columns: [
        {
          name: 'id',
          base: stats({ numbers: true, min: 1, max: 3, mean: 2 }),
          task: stats({ numbers: true, min: 1, max: 4, mean: 2.5 }),
          change: 'changed',
        },
        { name: 'label', base: stats({ distinct: 2 }), task: stats({ distinct: 2 }), change: null },
        {
          name: 'score',
          base: stats({ numbers: true, min: 0.4, max: 0.9, mean: 0.65, empty: 1 }),
          task: stats({ numbers: true, min: 0.6, max: 0.9, mean: 0.75 }),
          change: 'changed',
        },
        { name: 'model', base: null, task: stats({ distinct: 1 }), change: 'added' },
      ],
      names: ['id', 'label', 'score', 'model'],
      head: [
        ['1', 'cat', '0.9', 'small'],
        ['2', 'dog', 0.6, null],
      ],
    },
  ],
  note: null,
};

describe('the numbers and the tables of a task', () => {
  it('reads what the core found, and nothing it did not say', () => {
    const state = readMetrics(answer);
    expect(state.metrics.map((file) => [file.path, file.rows.length, file.same])).toEqual([
      ['metrics.json', 4, 1],
      ['results/baseline.yaml', 0, 2],
    ]);
    expect(state.tables[0]!.head[1]).toEqual(['2', 'dog', '0.6', '']);
    // The line of a number's key, where the core could tell it; none where it could not.
    expect(state.metrics[0]!.rows.map((row) => row.line)).toEqual([3, 4, null, null]);
    expect(state.tables[0]!.columns[3]).toEqual({
      name: 'model',
      base: null,
      task: stats({ distinct: 1 }),
      change: 'added',
    });
    const none = { command: null, own: '', found: null, task: null, base: null, beforeFromRun: false, commit: null };
    expect(readMetrics(null)).toEqual({ metrics: [], tables: [], note: null, run: none });
    expect(state.metrics[0]!.before).toBeNull();
    expect(
      readMetrics({
        metrics: [
          { path: 'a.json', before: 'run' },
          { path: 'b.json', before: 'elsewhere' },
        ],
      }).metrics.map((file) => file.before),
    ).toEqual(['run', null]);
  });

  it('reads the command that writes the numbers and says where it is from and how it ran', () => {
    const clock = (at: number) => `t${at}`;
    const state = readMetrics({
      run: {
        command: 'npm run eval',
        own: '',
        found: { command: 'npm run eval', from: 'the script eval of package.json' },
        task: { command: 'npm run eval', at: 5, exit: 0 },
        base: { command: 'npm run eval', at: 7, exit: null, commit: 'abc' },
        beforeFromRun: false,
        commit: 'abc1234',
      },
    });
    expect(state.run.found).toEqual({ command: 'npm run eval', from: 'the script eval of package.json' });
    expect(commandWords(state.run)).toBe(
      'Found in the project: the script eval of package.json. Name another to use that instead.',
    );
    expect(commandWords({ ...state.run, own: 'sh eval.sh' })).toBe('The command this project names for it.');
    expect(commandWords(readMetrics(null).run)).toContain('No command was found in the project.');
    expect(runSaid(state.run.task, clock)).toBe('ran at t5 and ended well');
    expect(runSaid({ ...state.run.task!, exit: 4 }, clock)).toBe('ran at t5 and ended with code 4');
    expect(runSaid(state.run.base, clock)).toBe('started at t7, and has no end that is known');
    expect(runSaid(null, clock)).toBe('');
    // Where the "before" comes from is said once, above the files.
    expect(beforeWords(state)).toContain(
      'has no base to stand beside until the command that writes it has run on the base',
    );
    expect(beforeWords({ ...state, run: { ...state.run, beforeFromRun: true } })).toContain(
      'those the command wrote when it ran on the base',
    );
    expect(beforeWords({ ...state, note: 'This task has no base branch.' })).toBe('This task has no base branch.');
  });

  it('says a number the way it is read', () => {
    expect(numberWords(3)).toBe('3');
    expect(numberWords(120000)).toBe('120,000');
    expect(numberWords(0.93)).toBe('0.93');
    expect(numberWords(0.123456)).toBe('0.1235');
    expect(numberWords(1234.5678)).toBe('1235');
    expect(numberWords(0.00001234)).toBe('1.234e-5');
    expect(numberWords(-0.5)).toBe('-0.5');
  });

  it('says by how much a number changed, and nothing when it did not', () => {
    expect(deltaWords(0.9, 0.93)).toBe('+0.03 (+3.3%)');
    expect(deltaWords(100, 120)).toBe('+20 (+20%)');
    expect(deltaWords(0.3, 0.25)).toBe('−0.05 (−17%)');
    expect(deltaWords(0, 5)).toBe('+5');
    expect(deltaWords(5, 5)).toBe('');
    expect(deltaWords(null, 5)).toBe('');
    expect(deltaWords(5, null)).toBe('');
  });

  it('says what is the same, the shape of a table and what a column holds', () => {
    const state = readMetrics(answer);
    expect(sameWords(state.metrics[0]!)).toBe('1 more number is the same.');
    expect(sameWords(state.metrics[1]!)).toBe('Its 2 numbers are the same as in the base.');
    expect(sameWords({ ...state.metrics[1]!, same: 1 })).toBe('Its one number is the same as in the base.');
    expect(sameWords({ ...state.metrics[0]!, same: 0 })).toBe('');
    expect(shapeWords({ rows: 1, columns: 1, cut: false })).toBe('1 row, 1 column');
    expect(shapeWords({ rows: 200000, columns: 12, cut: true })).toBe('200,000 rows and more, 12 columns');
    expect(statsWords(stats({ numbers: true, min: 0.4, max: 0.9, mean: 0.65, empty: 1 }))).toBe(
      '0.4 to 0.9, mean 0.65, 1 empty',
    );
    expect(statsWords(stats({ numbers: true, min: 3, max: 3, mean: 3 }))).toBe('always 3');
    expect(statsWords(stats({ distinct: 2 }))).toBe('2 different values');
    expect(statsWords(stats({ distinct: 1, empty: 4 }))).toBe('1 value, 4 empty');
    expect(statsWords(stats({ distinct: null }))).toBe('many different values');
    expect(statsWords(stats({ distinct: 0, empty: 3 }))).toBe('nothing in it');
    expect(statsWords(null)).toBe('');
  });

  it('says the numbers of a file to the agent, with which way each went', () => {
    const state = readMetrics(answer);
    expect(metricsForAgent(state.metrics[0]!)).toEqual({
      title: 'the numbers in metrics.json',
      text: [
        'The numbers in metrics.json (changed by this task), where this branch left its base and now. Read from the file; nothing was run.',
        '',
        '- eval.accuracy (line 3): 0.9 before, 0.93 now (+0.03 (+3.3%), better)',
        '- eval.loss (line 4): 0.3 before, 0.35 now (+0.05 (+17%), worse)',
        '- rows: 100 before, 120 now (+20 (+20%))',
        '- val.f1: 0.6 now',
        '- 1 more number is the same.',
        '',
        '"Better" and "worse" are judged by the name of a number alone (accuracy up, loss down).',
      ].join('\n'),
    });
    expect(metricsForAgent(state.metrics[1]!).text).toContain('Its 2 numbers are the same as in the base.');
    expect(metricsForAgent({ ...state.metrics[0]!, before: 'run' }).text).toContain(
      'Those of the base are what the command that writes them wrote when it ran on a copy of the base.',
    );
  });

  it('says a table to the agent by its shape and the columns that differ', () => {
    const state = readMetrics(answer);
    expect(tableForAgent(state.tables[0]!)).toEqual({
      title: 'the table data/predictions.csv',
      text: [
        'The table data/predictions.csv (changed by this task), read from the file.',
        '',
        'Before: 3 rows, 3 columns.',
        'Now: 4 rows, 4 columns.',
        '',
        'Its columns that differ:',
        '- id: 1 to 3, mean 2 before; 1 to 4, mean 2.5 now',
        '- score: 0.4 to 0.9, mean 0.65, 1 empty before; 0.6 to 0.9, mean 0.75 now',
        '- model is new: 1 value',
      ].join('\n'),
    });
    const written = tableForAgent({
      ...state.tables[0]!,
      change: 'added',
      base: null,
      columns: state.tables[0]!.columns.map((column) => ({ ...column, base: null, change: null })),
    });
    expect(written.text).toContain('Its columns:\n- id: 1 to 4, mean 2.5');
    expect(written.text).not.toContain('Before:');
  });
});

describe('the cards of Metrics, and what is wrong in one sentence', () => {
  const row = (change: Partial<MetricRow>): MetricRow => ({
    name: 'error_rate',
    base: 0.012,
    task: 0.031,
    verdict: 'worse',
    line: 4,
    ...change,
  });

  it('says a change in large, which way is good, and how long each bar is', () => {
    expect(bigChange(row({}))).toEqual({ big: '+158%', small: '0.012 → 0.031' });
    expect(bigChange(row({ base: 31200, task: 840, verdict: 'better' }))).toEqual({
      big: '−97%',
      small: '31,200 → 840',
    });
    expect(bigChange(row({ base: 0, task: 3 })).big).toBe('+3');
    expect(bigChange(row({ base: null, verdict: null }))).toEqual({ big: '0.031', small: 'new: not in the base' });
    expect(wayWords(row({}))).toBe('Lower is better');
    expect(wayWords(row({ base: 1000, task: 37100, verdict: 'better' }))).toBe('Higher is better');
    expect(wayWords(row({ verdict: 'changed' }))).toBe('Its name does not say which way is good');
    expect(wayWords(row({ base: null, verdict: null }))).toBeNull();
    expect(numberShares(row({ base: 40, task: -20 }))).toEqual({ base: 1, task: 0.5 });
  });

  it('counts what differs in a file of metrics', () => {
    const file = {
      path: 'reports/export_metrics.json',
      change: 'modified' as const,
      before: 'git' as const,
      rows: [row({}), row({ verdict: 'better' }), row({ verdict: 'better' }), row({ verdict: 'changed' })],
      same: 1,
      unread: null,
    };
    expect(differWords(file)).toBe('4 numbers differ: 1 worse, 2 better, 1 changed, 1 the same');
    expect(differWords({ ...file, rows: [row({ base: null, verdict: null })], same: 0 })).toBe(
      '1 number differs: 1 on one side only',
    );
  });

  it('tells a table that changed shape: a column gone, or holding text where it held numbers', () => {
    const table: TableFile = {
      path: 'reports/monthly_counts.csv',
      change: 'modified',
      base: { rows: 36, columns: 4, cut: false },
      task: { rows: 48, columns: 4, cut: false },
      columns: [
        { name: 'month', base: stats({}), task: stats({}), change: null },
        { name: 'revenue', base: stats({ numbers: true }), task: stats({ distinct: 48 }), change: 'changed' },
        { name: 'avg_order', base: stats({ numbers: true }), task: null, change: 'removed' },
        { name: 'refunds', base: null, task: stats({ numbers: true }), change: 'added' },
      ],
      names: [],
      head: [],
    };
    expect(shapeChanged(table).map((one) => `${one.column.name} ${one.how}`)).toEqual([
      'revenue now text',
      'avg_order gone',
    ]);
    expect(tableWords(table)).toBe('12 more rows · 1 column gone, 1 now text, 1 new');
    const state = readMetrics({
      metrics: [
        {
          path: 'reports/export_metrics.json',
          rows: [{ name: 'error_rate', base: 0.012, task: 0.031, verdict: 'worse' }],
        },
        {
          path: 'reports/queue_metrics.json',
          rows: [],
          unread: { language: 'JSON', line: 7, column: 18, said: 'expected value', around: [[7, '"wait": NaN,']] },
        },
      ],
      tables: [],
    });
    expect(state.metrics[1]!.unread).toEqual({
      language: 'JSON',
      line: 7,
      column: 18,
      said: 'expected value',
      around: [{ line: 7, text: '"wait": NaN,' }],
    });
    expect(metricsTrouble({ ...state, tables: [table] })).toEqual([
      { what: 'error_rate', how: 'got 158% worse' },
      { what: 'queue_metrics.json', how: 'cannot be read' },
      { what: 'monthly_counts.csv', how: 'changed shape' },
    ]);
  });
});
