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
};

export type MetricFile = {
  path: string;
  change: 'added' | 'modified' | 'deleted' | null;
  /** The numbers that differ, or stand on one side only. */
  rows: MetricRow[];
  /** How many numbers are the same on both sides. */
  same: number;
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

export type MetricsState = { metrics: MetricFile[]; tables: TableFile[]; note: string | null };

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

function readShape(raw: unknown): Shape | null {
  if (raw === null || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  return { rows: count(data.rows), columns: count(data.columns), cut: data.cut === true };
}

export function readMetrics(raw: unknown): MetricsState {
  const data = (raw ?? {}) as Record<string, unknown>;
  const metrics = list(data.metrics)
    .filter((one) => text(one.path))
    .map((one): MetricFile => ({
      path: text(one.path),
      change: changeOf(one.change),
      rows: list(one.rows)
        .filter((row) => text(row.name))
        .map((row): MetricRow => ({
          name: text(row.name),
          base: maybe(row.base),
          task: maybe(row.task),
          verdict:
            row.verdict === 'better' || row.verdict === 'worse' || row.verdict === 'changed' ? row.verdict : null,
        })),
      same: count(one.same),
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
  return { metrics, tables, note: text(data.note) || null };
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
    `The numbers in ${file.path}${file.change ? ` (${fileChangeWord[file.change]})` : ''}, where this branch left its base and now. Read from the file; nothing was run.`,
    '',
  ];
  for (const row of file.rows) {
    const was = row.base === null ? null : `${numberWords(row.base)} before`;
    const now = row.task === null ? null : `${numberWords(row.task)} now`;
    const delta = deltaWords(row.base, row.task);
    const verdict = row.verdict && row.verdict !== 'changed' ? `, ${verdictWord[row.verdict]}` : '';
    lines.push(`- ${row.name}: ${[was, now].filter(Boolean).join(', ')}${delta ? ` (${delta}${verdict})` : ''}`);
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
