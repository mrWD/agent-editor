/**
 * The numbers and the tables a task changes, beside those of the base: the
 * types the core answers in, and the words for what is said about them.
 */

/** One number of a file of metrics on both sides. */
export type MetricRow = {
  /** Where it stands in the file: "eval.accuracy". */
  name: string;
  base: number | null;
  task: number | null;
  /** "better" or "worse" when its name says which way is good, "changed" when it does not. */
  verdict: 'better' | 'worse' | 'changed' | null;
  /**
   * The line of the task's file its key is written on, from 1. `null` for a number the task does
   * not have, and for one whose line the core could not tell for sure.
   */
  line: number | null;
};

export type MetricFile = {
  path: string;
  change: 'added' | 'modified' | 'deleted' | null;
  /** Where the numbers of the base come from: git, or a run of the command on the base. */
  before: 'git' | 'run' | null;
  /** The numbers that differ, or stand on one side only. */
  rows: MetricRow[];
  /** How many numbers are the same on both sides. */
  same: number;
  /** Why the file as the task has it does not read, when it does not. */
  unread: Unread | null;
};

/** Where the reader of a file of metrics stopped, what it said, and the lines around that place. */
export type Unread = {
  /** What the file was read as: "JSON" or "YAML". */
  language: string;
  line: number;
  column: number;
  said: string;
  around: { line: number; text: string }[];
};

/** What one column of a table holds. */
export type ColumnStats = {
  empty: number;
  numbers: boolean;
  min: number | null;
  max: number | null;
  mean: number | null;
  /** How many different values it has, when it is not numbers and they could be told apart. */
  distinct: number | null;
};

export type TableColumn = {
  name: string;
  base: ColumnStats | null;
  task: ColumnStats | null;
  change: 'added' | 'removed' | 'changed' | null;
};

export type Shape = { rows: number; columns: number; cut: boolean };

export type TableFile = {
  path: string;
  change: 'added' | 'modified' | 'deleted' | null;
  base: Shape | null;
  task: Shape | null;
  columns: TableColumn[];
  /** The names of the task's columns and its first rows, cell by cell. */
  names: string[];
  head: string[][];
};

/** One run of the command that writes the numbers, on one side. */
export type MetricsRun = {
  command: string;
  /** When it was started, in milliseconds. */
  at: number;
  /** The code it ended with. `null` while it runs, and for one that was stopped. */
  exit: number | null;
};

/** The command that writes the numbers, and its last run on each side. */
export type MetricsCommand = {
  /** The command that would run: the project's own, or the one found in it. `null` when there is none. */
  command: string | null;
  /** The one the project named itself, or "". */
  own: string;
  /** The one found in the project, with where. */
  found: { command: string; from: string } | null;
  task: MetricsRun | null;
  base: MetricsRun | null;
  /** Whether the numbers of the base are those a run on the base wrote. */
  beforeFromRun: boolean;
  /** The commit the base is, in short. `null` for a task without a base. */
  commit: string | null;
};

export type MetricsState = {
  metrics: MetricFile[];
  tables: TableFile[];
  note: string | null;
  run: MetricsCommand;
};

export type Side = 'task' | 'base';

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const maybe = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const count = (value: unknown) => (typeof value === 'number' && value > 0 ? Math.floor(value) : 0);
const list = (value: unknown): Record<string, unknown>[] =>
  (Array.isArray(value) ? value : []).filter(
    (one): one is Record<string, unknown> => one !== null && typeof one === 'object',
  );
const changeOf = (value: unknown): MetricFile['change'] =>
  value === 'added' || value === 'modified' || value === 'deleted' ? value : null;

function readStats(raw: unknown): ColumnStats | null {
  if (raw === null || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  return {
    empty: count(data.empty),
    numbers: data.numbers === true,
    min: maybe(data.min),
    max: maybe(data.max),
    mean: maybe(data.mean),
    distinct: maybe(data.distinct),
  };
}

function readUnread(raw: unknown): Unread | null {
  if (raw === null || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  return {
    language: text(data.language) || 'JSON',
    line: count(data.line) || 1,
    column: count(data.column),
    said: text(data.said),
    around: (Array.isArray(data.around) ? data.around : [])
      .filter((pair): pair is [unknown, unknown] => Array.isArray(pair) && pair.length === 2)
      .map(([line, said]) => ({ line: count(line), text: text(said) })),
  };
}

function readShape(raw: unknown): Shape | null {
  if (raw === null || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  return { rows: count(data.rows), columns: count(data.columns), cut: data.cut === true };
}

function readRun(raw: unknown): MetricsRun | null {
  if (raw === null || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  return { command: text(data.command), at: count(data.at), exit: maybe(data.exit) };
}

function readCommand(raw: unknown): MetricsCommand {
  const data = (raw ?? {}) as Record<string, unknown>;
  const found = (data.found ?? null) as Record<string, unknown> | null;
  return {
    command: text(data.command) || null,
    own: text(data.own),
    found: found && text(found.command) ? { command: text(found.command), from: text(found.from) } : null,
    task: readRun(data.task),
    base: readRun(data.base),
    beforeFromRun: data.beforeFromRun === true,
    commit: text(data.commit) || null,
  };
}

export function readMetrics(raw: unknown): MetricsState {
  const data = (raw ?? {}) as Record<string, unknown>;
  const metrics = list(data.metrics)
    .filter((one) => text(one.path))
    .map((one): MetricFile => ({
      path: text(one.path),
      change: changeOf(one.change),
      before: one.before === 'git' || one.before === 'run' ? one.before : null,
      rows: list(one.rows)
        .filter((row) => text(row.name))
        .map((row): MetricRow => ({
          name: text(row.name),
          base: maybe(row.base),
          task: maybe(row.task),
          verdict:
            row.verdict === 'better' || row.verdict === 'worse' || row.verdict === 'changed' ? row.verdict : null,
          line: count(row.line) || null,
        })),
      same: count(one.same),
      unread: readUnread(one.unread),
    }));
  const tables = list(data.tables)
    .filter((one) => text(one.path))
    .map((one): TableFile => ({
      path: text(one.path),
      change: changeOf(one.change),
      base: readShape(one.base),
      task: readShape(one.task),
      columns: list(one.columns)
        .filter((column) => text(column.name))
        .map((column): TableColumn => ({
          name: text(column.name),
          base: readStats(column.base),
          task: readStats(column.task),
          change:
            column.change === 'added' || column.change === 'removed' || column.change === 'changed'
              ? column.change
              : null,
        })),
      names: (Array.isArray(one.names) ? one.names : []).filter((name): name is string => typeof name === 'string'),
      head: (Array.isArray(one.head) ? one.head : [])
        .filter((row): row is unknown[] => Array.isArray(row))
        .map((row) => row.map((cell) => (typeof cell === 'string' ? cell : String(cell ?? '')))),
    }));
  return { metrics, tables, note: text(data.note) || null, run: readCommand(data.run) };
}

/** A number as it is read: whole when it is whole, otherwise with the four digits that say something. */
export function numberWords(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return value.toLocaleString('en-US');
  const size = Math.abs(value);
  if (size !== 0 && (size < 0.0001 || size >= 1e9)) return value.toExponential(3);
  return String(Number(value.toPrecision(4)));
}

/** By how much a number changed: "+0.03 (+3.3%)", "−20 (−17%)". Empty when a side is missing or nothing changed. */
export function deltaWords(base: number | null, task: number | null): string {
  if (base === null || task === null || base === task) return '';
  const by = task - base;
  const sign = by > 0 ? '+' : '−';
  const part = base !== 0 ? Math.abs((by / base) * 100) : null;
  const percent = part === null ? '' : ` (${sign}${part >= 10 ? Math.round(part) : Number(part.toPrecision(2))}%)`;
  return `${sign}${numberWords(Math.abs(by))}${percent}`;
}

/** What is said of a number that went one way or the other. */
export const verdictWord: Record<NonNullable<MetricRow['verdict']>, string> = {
  better: 'better',
  worse: 'worse',
  changed: 'changed',
};

/** What happened to a file, in a word. */
export const fileChangeWord: Record<NonNullable<MetricFile['change']>, string> = {
  added: 'written by this task',
  modified: 'changed by this task',
  deleted: 'removed by this task',
};

/** What is said of the command before it is run: which it is, and where it was found. */
export function commandWords(run: MetricsCommand): string {
  if (run.own) return 'The command this project names for it.';
  if (run.found) return `Found in the project: ${run.found.from}. Name another to use that instead.`;
  return 'No command was found in the project. Name the one that writes its numbers: what evaluates the model, or runs the query.';
}

/** How the last run on a side stands, in a few words. Empty when it never ran. */
export function runSaid(run: MetricsRun | null, clock: (at: number) => string): string {
  if (!run) return '';
  if (run.exit === null) return `started at ${clock(run.at)}, and has no end that is known`;
  return run.exit === 0
    ? `ran at ${clock(run.at)} and ended well`
    : `ran at ${clock(run.at)} and ended with code ${run.exit}`;
}

/** Where the numbers of the base come from, said once above the files. */
export function beforeWords(state: MetricsState): string {
  if (state.note) return state.note;
  if (state.run.beforeFromRun) {
    return 'The numbers of the base are those the command wrote when it ran on the base: a copy of the project as it was where this branch left it. The numbers of the task are what its folder holds now.';
  }
  return 'What the files hold where this branch left its base, and what they hold now. They are read as they are, so a number is as fresh as the run that wrote it. A file that is not kept in git has no base to stand beside until the command that writes it has run on the base.';
}

/** "3 of its numbers are the same": what is not listed of a file of metrics. */
export function sameWords(file: MetricFile): string {
  if (file.same === 0) return '';
  if (file.rows.length === 0) {
    return file.same === 1
      ? 'Its one number is the same as in the base.'
      : `Its ${file.same} numbers are the same as in the base.`;
  }
  return file.same === 1 ? '1 more number is the same.' : `${file.same} more numbers are the same.`;
}

/** "3 rows, 4 columns": the shape of a table. */
export function shapeWords(shape: Shape): string {
  const rows = `${shape.rows.toLocaleString('en-US')} ${shape.rows === 1 ? 'row' : 'rows'}`;
  const columns = `${shape.columns} ${shape.columns === 1 ? 'column' : 'columns'}`;
  return `${rows}${shape.cut ? ' and more' : ''}, ${columns}`;
}

/** What a column holds, in a line: "numbers from 0.4 to 0.9, about 0.65", "3 different values", with what is empty. */
export function statsWords(stats: ColumnStats | null): string {
  if (stats === null) return '';
  const empty = stats.empty > 0 ? `, ${stats.empty.toLocaleString('en-US')} empty` : '';
  if (stats.numbers && stats.min !== null && stats.max !== null) {
    const spread =
      stats.min === stats.max
        ? `always ${numberWords(stats.min)}`
        : `${numberWords(stats.min)} to ${numberWords(stats.max)}, mean ${numberWords(stats.mean ?? 0)}`;
    return `${spread}${empty}`;
  }
  if (stats.distinct === 0) return `nothing in it${empty ? '' : ''}`;
  const values =
    stats.distinct === null
      ? 'many different values'
      : stats.distinct === 1
        ? '1 value'
        : `${stats.distinct} different values`;
  return `${values}${empty}`;
}

/** The metrics of a file on both sides as text for the agent. */
export function metricsForAgent(file: MetricFile): { title: string; text: string } {
  const lines = [
    file.before === 'run'
      ? `The numbers in ${file.path}, in the base and in the task. Those of the base are what the command that writes them wrote when it ran on a copy of the base.`
      : `The numbers in ${file.path}${file.change ? ` (${fileChangeWord[file.change]})` : ''}, where this branch left its base and now. Read from the file; nothing was run.`,
    '',
  ];
  for (const row of file.rows) {
    const was = row.base === null ? null : `${numberWords(row.base)} before`;
    const now = row.task === null ? null : `${numberWords(row.task)} now`;
    const delta = deltaWords(row.base, row.task);
    const verdict = row.verdict && row.verdict !== 'changed' ? `, ${verdictWord[row.verdict]}` : '';
    const at = row.line === null ? '' : ` (line ${row.line})`;
    lines.push(`- ${row.name}${at}: ${[was, now].filter(Boolean).join(', ')}${delta ? ` (${delta}${verdict})` : ''}`);
  }
  const same = sameWords(file);
  if (same) lines.push(file.rows.length > 0 ? `- ${same}` : same);
  if (file.rows.some((row) => row.verdict === 'better' || row.verdict === 'worse')) {
    lines.push('', '"Better" and "worse" are judged by the name of a number alone (accuracy up, loss down).');
  }
  return { title: `the numbers in ${file.path}`, text: lines.join('\n') };
}

/** A table on both sides as text for the agent: its shape, and the columns that differ. */
export function tableForAgent(table: TableFile): { title: string; text: string } {
  const lines = [
    `The table ${table.path}${table.change ? ` (${fileChangeWord[table.change]})` : ''}, read from the file.`,
    '',
  ];
  if (table.base) lines.push(`Before: ${shapeWords(table.base)}.`);
  if (table.task) lines.push(`Now: ${shapeWords(table.task)}.`);
  const differ = table.columns.filter((column) => column.change !== null);
  if (differ.length > 0) lines.push('', 'Its columns that differ:');
  for (const column of differ) {
    if (column.change === 'added') lines.push(`- ${column.name} is new: ${statsWords(column.task)}`);
    else if (column.change === 'removed') lines.push(`- ${column.name} is gone (it held ${statsWords(column.base)})`);
    else lines.push(`- ${column.name}: ${statsWords(column.base)} before; ${statsWords(column.task)} now`);
  }
  if (differ.length === 0 && table.task && table.base) lines.push('', 'Every column holds what it held.');
  if (!table.base && table.task) {
    lines.push('', 'Its columns:');
    for (const column of table.columns) lines.push(`- ${column.name}: ${statsWords(column.task)}`);
  }
  return { title: `the table ${table.path}`, text: lines.join('\n') };
}

/** How much a number changed, in large ("+158%", or "+0.03" from nothing), and from what to what. */
export function bigChange(row: MetricRow): { big: string; small: string } {
  if (row.base === null) return { big: row.task === null ? '' : numberWords(row.task), small: 'new: not in the base' };
  if (row.task === null) return { big: numberWords(row.base), small: 'gone: not in the task' };
  const by = row.task - row.base;
  const sign = by > 0 ? '+' : by < 0 ? '−' : '';
  const small = `${numberWords(row.base)} → ${numberWords(row.task)}`;
  if (row.base === 0) return { big: `${sign}${numberWords(Math.abs(by))}`, small };
  const part = Math.abs((by / row.base) * 100);
  return { big: `${sign}${part >= 10 ? Math.round(part) : Number(part.toPrecision(2))}%`, small };
}

/** Which way is good for a number, as its verdict shows it. `null` when nothing can be said. */
export function wayWords(row: MetricRow): string | null {
  if (row.verdict === 'changed') return 'Its name does not say which way is good';
  if ((row.verdict !== 'better' && row.verdict !== 'worse') || row.base === null || row.task === null) return null;
  const up = row.task > row.base;
  return up === (row.verdict === 'better') ? 'Higher is better' : 'Lower is better';
}

/** How long each bar of a number is: the larger of the two is the whole bar. */
export function numberShares(row: MetricRow): { base: number; task: number } {
  const most = Math.max(Math.abs(row.base ?? 0), Math.abs(row.task ?? 0));
  if (most === 0) return { base: 0, task: 0 };
  return { base: Math.abs(row.base ?? 0) / most, task: Math.abs(row.task ?? 0) / most };
}

/** "4 numbers differ: 1 worse, 2 better, 1 changed": what the head of a file of metrics says. */
export function differWords(file: MetricFile): string {
  const kinds = (['worse', 'better', 'changed'] as const)
    .map((verdict) => [verdict, file.rows.filter((row) => row.verdict === verdict).length] as const)
    .filter(([, many]) => many > 0)
    .map(([verdict, many]) => `${many} ${verdict}`);
  const fresh = file.rows.filter((row) => row.verdict === null).length;
  if (fresh > 0) kinds.push(`${fresh} on one side only`);
  const differ = file.rows.length;
  const head = differ === 0 ? 'no number differs' : `${differ} ${differ === 1 ? 'number differs' : 'numbers differ'}`;
  const same = file.same > 0 ? `, ${file.same} the same` : '';
  return kinds.length > 0 ? `${head}: ${kinds.join(', ')}${same}` : `${head}${same}`;
}

export type ShapeChange = { column: TableColumn; how: 'gone' | 'now text' | 'now numbers' };

/** The columns of a table that changed its shape: gone, or holding another kind of value. */
export function shapeChanged(table: TableFile): ShapeChange[] {
  return table.columns.flatMap((column): ShapeChange[] => {
    if (column.change === 'removed') return [{ column, how: 'gone' }];
    if (column.change === 'changed' && column.base && column.task && column.base.numbers !== column.task.numbers) {
      return [{ column, how: column.task.numbers ? 'now numbers' : 'now text' }];
    }
    return [];
  });
}

/** "12 more rows · 1 column gone, 1 now text, 1 new": what the head of a table says. */
export function tableWords(table: TableFile): string {
  const parts: string[] = [];
  if (table.base && table.task && table.base.rows !== table.task.rows) {
    const by = table.task.rows - table.base.rows;
    parts.push(
      `${Math.abs(by).toLocaleString('en-US')} ${by > 0 ? 'more' : 'fewer'} ${Math.abs(by) === 1 ? 'row' : 'rows'}`,
    );
  } else if (!table.base && table.task) parts.push(shapeWords(table.task));
  const changed = shapeChanged(table);
  const counts = [
    [changed.filter((one) => one.how === 'gone').length, 'gone'],
    [changed.filter((one) => one.how === 'now text').length, 'now text'],
    [changed.filter((one) => one.how === 'now numbers').length, 'now numbers'],
    [table.base ? table.columns.filter((column) => column.change === 'added').length : 0, 'new'],
  ] as const;
  const columns = counts
    .filter(([many]) => many > 0)
    .map(([many, how], at) => `${many}${at === 0 ? ` ${many === 1 ? 'column' : 'columns'}` : ''} ${how}`);
  if (columns.length > 0) parts.push(columns.join(', '));
  return parts.join(' · ');
}

/** What is wrong with the numbers, for the one sentence over the view: worse numbers, unread files, changed tables. */
export function metricsTrouble(state: MetricsState): { what: string; how: string }[] {
  const name = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  const found: { what: string; how: string }[] = [];
  for (const file of state.metrics) {
    for (const row of file.rows.filter((one) => one.verdict === 'worse')) {
      const big = bigChange(row).big.replace(/^[+−]/, '');
      found.push({ what: row.name, how: big.endsWith('%') ? `got ${big} worse` : 'got worse' });
    }
    if (file.unread) found.push({ what: name(file.path), how: 'cannot be read' });
  }
  for (const table of state.tables) {
    if (shapeChanged(table).length > 0) found.push({ what: name(table.path), how: 'changed shape' });
  }
  return found;
}
