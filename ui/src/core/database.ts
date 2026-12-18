/**
 * The Database view of the Preview: what the core says about a task's
 * migrations and databases, and the words made of it. Nothing here asks the core.
 */

/**
 * The lock PostgreSQL takes on a table for a step, by the name of its mode: what waits while it is
 * held, and for how long, as its documentation gives them for each sort of statement.
 */
export type PgLock = {
  mode: string;
  /** "everything": reads and writes wait; "writes": reads go on; "nothing": both go on. */
  stops: 'everything' | 'writes' | 'nothing';
  /** A moment (the catalogue alone), or while every row is read, the table rewritten, an index built, or the rows changed. */
  holds: 'moment' | 'reads' | 'rewrites' | 'builds' | 'rows';
  /** How the same is had without holding it so long, when PostgreSQL has a way. */
  instead: string | null;
};

export type MigrationStep = {
  text: string;
  danger: string | null;
  /** How the step stops its table while it runs, when it does. That matters on a large table only. */
  locks: string | null;
  /** What sort of change it is: "create-index", "retype", "drop-column" and so on. */
  kind?: string;
  /** The table it works on, as the migration names it. */
  table?: string | null;
  /** The line of the file it is written on, from 1. */
  line?: number | null;
  /** What is written there for it, on one line. */
  code?: string;
  /** The lock PostgreSQL takes for it. `null` when it takes none on a table that is there, or that is not known. */
  pg?: PgLock | null;
  /** Which danger it is. */
  risk?: 'loses' | 'renames' | 'fails' | 'retypes' | 'by-hand' | null;
};

/** The way back of a migration: the file it is in when that is another, the line it starts on, what it does. */
export type MigrationBack = { path: string | null; line: number | null; steps: MigrationStep[] };

export type Migration = {
  path: string;
  /** What it is called: its file, or its folder, without the ending. */
  name?: string;
  change: 'added' | 'modified' | 'deleted' | 'unchanged';
  steps: MigrationStep[];
  /** Whether it says how to take itself back. `null` when its text does not tell. */
  wayBack: boolean | null;
  back?: MigrationBack | null;
};

/** One migration of the project, as it is listed beside the tables, in the order the tool runs them. */
export type ListedMigration = {
  path: string;
  name: string;
  /** How the task changed it; `null` for one it left alone. */
  change: 'added' | 'modified' | 'deleted' | null;
  /** The one it runs after, by its path, when that is known. */
  after: string | null;
};

export type MigrationTool = { kind: string; name: string; folder: string; up: string; down: string };

export type TaskDatabase = {
  id: string;
  name: string;
  engine: 'postgres' | 'mysql' | 'sqlite' | 'other';
  via: 'docker' | 'address' | 'file';
  ready: boolean;
  note: string | null;
  /** Whether other tasks may keep their rows in it too. */
  shared: boolean;
};

export type DbState = {
  tool: MigrationTool | null;
  /** The command that runs the migrations, and the one that takes them back. Empty when none is known. */
  up: string;
  down: string;
  migrations: Migration[];
  /** Every migration of the project, in the order the tool runs them. */
  listed?: ListedMigration[];
  /** The branch the task's branch started from, when it is known. */
  base?: string | null;
  note: string | null;
  databases: TaskDatabase[];
  /** The snapshot of data the project keeps. `null` when no place is given for one. */
  snapshot: DbSnapshot | null;
  /** The files of the project's test setup that erase what a database holds, each with what does it. */
  erasers: string[];
  settings: { up: string; down: string; snapshot: string; snapshotOnStart?: boolean };
  /** What was done about the snapshot when this task was first started, for a project that says to. */
  filled?: DbFilled | null;
};

/** What came of putting the snapshot into a task's new database by itself. */
export type DbFilled = {
  at: number;
  /** The database it was about, as it is named. */
  database: string;
  /** Whether the snapshot is in it. */
  put: boolean;
  /** False when something went wrong. A database left alone for having tables is not that. */
  ok: boolean;
  note: string | null;
};

/**
 * What was done about the snapshot at the first start of a task, in a sentence, and whether it
 * went wrong. `when` is "4 min ago" for when it was done.
 */
export function filledWords(filled: DbFilled, when: string): { text: string; bad: boolean } {
  if (filled.put && filled.ok)
    return { text: `It was put into ${filled.database} when this task was first started, ${when}.`, bad: false };
  return { text: filled.note ?? `It was not put into ${filled.database}.`, bad: !filled.ok };
}

/** A snapshot as it stands on the disk. */
export type DbSnapshot = { path: string; there: boolean; bytes: number; at: number };

/** How large a table is and how it was read, as the database's own catalogue has it. */
export type TableSize = {
  name: string;
  rows: number;
  bytes: number;
  tableBytes: number;
  readWhole: number;
  readByIndex: number;
};

export type CatalogueFinding = { kind: string; table: string; text: string; fix: string | null };

export type Catalogue = { tables: TableSize[]; findings: CatalogueFinding[] };

/** The plan of a query as the database means to run it, read: its steps and what they show. */
export type PlanReading = {
  lines: { depth: number; text: string }[];
  findings: string[];
  /** The query was run for real: the lines have what came beside what was expected. */
  analyzed: boolean;
  /** The plan is the one for values that are not known: the query came without them. */
  generic: boolean;
  took: number | null;
  database: string;
};

/** What putting a snapshot back did: the migrations that ran over it. */
export type Restored = { database: string; ok: boolean; steps: TrialStep[] };

export type DbColumn = { name: string; kind: string; nullable: boolean; default: string };
export type DbTable = { name: string; columns: DbColumn[]; indexes: { name: string; on: string; unique: boolean }[] };

export type DbRows = { columns: string[]; rows: string[][]; more: boolean; said: string | null; took: number };

export type TrialStep = {
  name: 'up' | 'down' | 'up again';
  command: string;
  ok: boolean;
  output: string;
  took: number;
};

export type Trial = {
  database: string | null;
  steps: TrialStep[];
  /** What the migrations did to the tables. `null` when no database could be looked at. */
  does: string[] | null;
  /** Whether taking them back left the tables as they were. */
  back: 'same' | 'differs' | 'unknown' | null;
  /** What taking them back left behind. */
  left: string[];
  /** Whether running them again gave the same tables as the first time. */
  again: boolean | null;
};

/** What stands for "nothing" in a cell, as the core writes it. */
export const NOTHING = '∅';

/** The database a view opens on: the one picked before if it is still there, else the first that can be asked. */
export function pickDatabase(databases: TaskDatabase[], picked: string): TaskDatabase | null {
  return databases.find((one) => one.id === picked) ?? databases.find((one) => one.ready) ?? databases[0] ?? null;
}

/**
 * The type of a column as people write it: PostgreSQL's catalogue spells its types out
 * ("timestamp with time zone", "character varying(20)"); these are the same types by their short names.
 */
export function shortKind(kind: string): string {
  return kind
    .replace(/^timestamp with time zone$/, 'timestamptz')
    .replace(/^timestamp without time zone$/, 'timestamp')
    .replace(/^time with time zone$/, 'timetz')
    .replace(/^time without time zone$/, 'time')
    .replace(/^character varying/, 'varchar')
    .replace(/^character\b/, 'char');
}

/** A query that shows the start of a table, with the name written the way the database wants it. */
export function selectAll(engine: TaskDatabase['engine'], table: string): string {
  const name = engine === 'mysql' ? `\`${table.replace(/`/g, '``')}\`` : `"${table.replace(/"/g, '""')}"`;
  return `select * from ${name} limit 50`;
}

/** "2 added, 1 changed": the migrations of a task, counted. */
export function migrationWords(migrations: Migration[]): string {
  const count = (change: Migration['change']) => migrations.filter((one) => one.change === change).length;
  const parts = [
    [count('added'), 'added'],
    [count('modified'), 'changed'],
    [count('deleted'), 'removed'],
  ] as const;
  const said = parts
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`)
    .join(', ');
  return said || 'This task has no migrations of its own';
}

/** How many steps of the task's migrations deserve a second look. */
export function dangers(migrations: Migration[]): number {
  return migrations.reduce((sum, one) => sum + one.steps.filter((step) => step.danger !== null).length, 0);
}

/** The step a trial stopped at, when one failed. */
export function failedStep(trial: Trial): TrialStep | null {
  return trial.steps.find((step) => !step.ok) ?? null;
}

/** What a trial came to, in a sentence, and how it stands. */
export function trialVerdict(trial: Trial): { text: string; tone: 'good' | 'bad' | 'plain' } {
  const failed = failedStep(trial);
  if (failed) {
    const where =
      failed.name === 'up'
        ? 'The migrations failed'
        : failed.name === 'down'
          ? 'Taking the migrations back failed'
          : 'Running the migrations a second time failed';
    const left =
      failed.name === 'down'
        ? ' The database is where the migrations left it.'
        : failed.name === 'up again'
          ? ' The database is where taking them back left it.'
          : '';
    return { text: `${where}.${left}`, tone: 'bad' };
  }
  if (trial.steps.length === 1)
    return { text: 'The migrations ran. There is no command to take them back, so that was not tried.', tone: 'plain' };
  if (trial.back === 'differs')
    return { text: 'The migrations ran, but taking them back did not leave the tables as they were.', tone: 'bad' };
  if (trial.again === false)
    return { text: 'Run a second time, the migrations gave other tables than the first time.', tone: 'bad' };
  if (trial.back === 'same') return { text: 'The migrations ran, came back cleanly and ran again.', tone: 'good' };
  if (trial.back === 'unknown')
    return {
      text: 'The migrations were in the database already. They were taken back and run again; whether the way back is clean shows only on a database without them.',
      tone: 'plain',
    };
  return {
    text: 'The migrations ran, were taken back and ran again. There was no database to look at the tables of.',
    tone: 'plain',
  };
}

const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - text.length));

/** How many rows go to the agent. More are said to be there. */
const ROWS_FOR_AGENT = 30;
const CELL_FOR_AGENT = 80;

/** Rows as a table of plain text, for the agent. */
export function rowsForAgent(sql: string, rows: DbRows, database: string): { title: string; text: string } {
  const title = `a query on ${database}`;
  if (rows.columns.length === 0) return { title, text: `${sql.trim()}\n\n${rows.said ?? 'It gave nothing.'}` };
  const cut = (cell: string) =>
    (cell.length > CELL_FOR_AGENT ? `${cell.slice(0, CELL_FOR_AGENT - 1)}…` : cell).replace(/\n/g, '⏎');
  const shown = rows.rows.slice(0, ROWS_FOR_AGENT).map((row) => row.map(cut));
  const widths = rows.columns.map((name, at) => Math.max(name.length, ...shown.map((row) => (row[at] ?? '').length)));
  const line = (cells: string[]) =>
    cells
      .map((cell, at) => pad(cell, widths[at] ?? 0))
      .join(' | ')
      .trimEnd();
  const rest = rows.rows.length - shown.length;
  const more =
    rest > 0 || rows.more
      ? [`… ${rest > 0 ? `${rest} more rows` : 'more rows'}${rows.more ? ', and more in the database' : ''}`]
      : [];
  const count = `${rows.rows.length}${rows.more ? '+' : ''} ${rows.rows.length === 1 ? 'row' : 'rows'}`;
  return {
    title,
    text: [
      sql.trim(),
      '',
      line(rows.columns),
      widths.map((width) => '-'.repeat(width)).join('-|-'),
      ...shown.map(line),
      ...more,
      '',
      count,
    ].join('\n'),
  };
}

/** A trial as text for the agent: what was run, what it printed where it failed, what it did to the tables. */
export function trialForAgent(trial: Trial): { title: string; text: string } {
  const verdict = trialVerdict(trial);
  const lines = [verdict.text, ''];
  for (const step of trial.steps) {
    lines.push(`${step.ok ? 'ok    ' : 'FAILED'} ${step.name}: ${step.command}`);
    if (!step.ok && step.output) lines.push(step.output, '');
  }
  if (trial.does && trial.does.length > 0)
    lines.push('', 'What the migrations did to the tables:', ...trial.does.map((one) => `- ${one}`));
  if (trial.does && trial.does.length === 0) lines.push('', 'The migrations changed nothing in the tables.');
  if (trial.left.length > 0)
    lines.push('', 'What taking them back left behind:', ...trial.left.map((one) => `- ${one}`));
  return {
    title: failedStep(trial) ? 'the trial of the migrations failed' : 'the trial of the migrations',
    text: lines.join('\n'),
  };
}

// ----- the catalogue, the plan of a query, the snapshot -----

/** How many steps of the task's migrations stop a table while they run. */
export function locking(migrations: Migration[]): number {
  return migrations.reduce((sum, one) => sum + one.steps.filter((step) => step.locks !== null).length, 0);
}

/** "1.1 MB": the size of a table, an index or a file. */
export function bytesWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.floor(bytes / 1024)} kB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** "120,000": a count of rows with its thousands apart. */
export const countWords = (count: number) => String(Math.round(count)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** "2 to mend, 1 to know": the findings of a catalogue, counted. An index nobody used here is only to know. */
export function catalogueWords(catalogue: Catalogue): string {
  if (catalogue.findings.length === 0) return 'Nothing stands out';
  const know = catalogue.findings.filter((one) => one.kind === 'unused-index').length;
  const mend = catalogue.findings.length - know;
  return [mend > 0 ? `${mend} to mend` : '', know > 0 ? `${know} to know` : ''].filter(Boolean).join(', ');
}

/** What a catalogue showed, as text for the agent: the findings, then the largest tables. */
export function catalogueForAgent(catalogue: Catalogue, database: string): { title: string; text: string } {
  const lines = [`What the catalogue of ${database} shows:`];
  for (const one of catalogue.findings)
    lines.push(`- ${one.text}.${one.fix ? ` It would be mended by: ${one.fix}` : ''}`);
  if (catalogue.findings.length === 0)
    lines.push('- Nothing stands out: every key has an index, and no index is there twice.');
  lines.push('', 'The tables, the largest first:');
  for (const table of catalogue.tables.slice(0, 15))
    lines.push(
      `- ${table.name}: about ${countWords(table.rows)} rows, ${bytesWords(table.bytes)} with its indexes; read whole ${countWords(table.readWhole)} times, through an index ${countWords(table.readByIndex)} times`,
    );
  if (catalogue.tables.length > 15) lines.push(`- and ${catalogue.tables.length - 15} more`);
  return { title: `The catalogue of ${database}: ${catalogueWords(catalogue).toLowerCase()}`, text: lines.join('\n') };
}

/** "The plan for any values, not run" and the like: how a plan was come by. */
export function planWords(reading: Pick<PlanReading, 'analyzed' | 'generic' | 'took'>): string {
  if (reading.analyzed)
    return `The query was run for real${reading.took === null ? '' : `, in ${reading.took < 10 ? reading.took.toFixed(1) : Math.round(reading.took)} ms`}: what came stands beside what was expected.`;
  return reading.generic
    ? 'The query came without its values, so this is the plan for any values. It was not run.'
    : 'The plan as the database means to run it. The query was not run.';
}

/** The plan of a query as text for the agent: the query, what is wrong with its plan, the plan. */
export function planForAgent(sql: string, reading: PlanReading): { title: string; text: string } {
  const lines = ['The plan of this query:', sql.trim(), '', planWords(reading)];
  if (reading.findings.length > 0) lines.push('', 'What the plan shows:', ...reading.findings.map((one) => `- ${one}`));
  else lines.push('', 'Nothing in the plan stands out.');
  lines.push(
    '',
    'The plan, the outermost step first:',
    ...reading.lines.map((line) => `${'  '.repeat(line.depth)}${line.text}`),
  );
  const short = sql.trim().replace(/\s+/g, ' ');
  const title = `The plan of "${short.length > 60 ? `${short.slice(0, 60)}…` : short}"`;
  return { title, text: lines.join('\n') };
}

// ----- a migration under review: the lock each step takes, and what that comes to -----

/** "2.4 M", "120 k", "940": a count of rows, short, for a narrow column. */
export function shortCount(count: number): string {
  if (count < 1000) return String(Math.round(count));
  if (count < 1_000_000) return `${count < 10_000 ? (count / 1000).toFixed(1) : Math.round(count / 1000)} k`;
  if (count < 1_000_000_000) return `${count < 10_000_000 ? (count / 1e6).toFixed(1) : Math.round(count / 1e6)} M`;
  return `${(count / 1e9).toFixed(1)} G`;
}

/** How large a table is, as the catalogue has it: rows as the planner counts them, and bytes with its indexes. */
export type Sized = { rows: number; bytes: number };

/** "about 2.4 M rows, 1.1 GB": a table's size in words. Rows the planner has not counted yet are left out. */
export function sizeWords(size: Sized): string {
  return [size.rows > 0 ? `about ${shortCount(size.rows)} rows` : '', bytesWords(size.bytes)]
    .filter(Boolean)
    .join(', ');
}

/** The table a step works on: the one it names, or for a dropped index the table that index is on now. */
export function stepTable(step: MigrationStep, tables: DbTable[] | null): string | null {
  if (step.table) return step.table;
  const index = /^Drops index `([^`]+)`/.exec(step.text)?.[1];
  if (!index) return null;
  return tables?.find((table) => table.indexes.some((one) => one.name === index))?.name ?? null;
}

/** "nothing can read or write it": what waits while a lock of PostgreSQL is held. */
export function lockStops(lock: PgLock): string {
  if (lock.stops === 'everything') return 'nothing can read or write it';
  if (lock.stops === 'writes') return 'reads go on, nothing can write';
  if (lock.holds === 'rows') return 'reads and other writes go on; the rows it changes wait';
  return 'reads and writes go on';
}

/** How long a lock is held, in words, with the size of the table where the catalogue gave it. */
export function lockHolds(lock: PgLock, table: string | null, size: Sized | null): string {
  const of = table ? ` of ${table}${size ? ` (${sizeWords(size)})` : ''}` : '';
  switch (lock.holds) {
    case 'moment':
      return lock.stops === 'everything'
        ? 'A moment, once the queries running on it end; new ones wait behind it'
        : 'A moment';
    case 'reads':
      return `While it reads every row${of}`;
    case 'rewrites':
      return `While it writes all${of} anew`;
    case 'builds':
      return `While it builds the index over every row${of}`;
    case 'rows':
      return 'While it works through the rows it changes';
  }
}

/** The sorts of change whose lock is not known from their words: no step of them is called safe. */
const UNREAD = new Set(['change-table', 'alter-column', 'add-constraint', 'by-hand', 'run-code']);

/** Whether a step holds a lock that stops reads or writes for longer than a moment. */
export function holdsLong(step: MigrationStep, engine: TaskDatabase['engine'] | null): boolean {
  if (engine === 'postgres' && step.pg) return step.pg.stops !== 'nothing' && step.pg.holds !== 'moment';
  return step.locks !== null;
}

/**
 * Whether a step writes its whole table anew. PostgreSQL's lock says so; for another database a
 * changed type is taken to, as the core says of it for every database.
 */
export function rewritesTable(step: MigrationStep, engine: TaskDatabase['engine'] | null): boolean {
  if (engine === 'postgres' && step.pg) return step.pg.holds === 'rewrites';
  return step.kind === 'retype' || step.kind === 'add-column-rewrites';
}

export type StepMark = { label: string; tone: 'good' | 'warn' | 'bad' | 'plain' };

/**
 * What a step comes to, as marks beside it: whether it holds a lock long, rewrites its table, loses
 * data, fails on rows, breaks old code. "Safe" only for a step whose lock is known to be a moment.
 */
export function stepMarks(step: MigrationStep, engine: TaskDatabase['engine'] | null): StepMark[] {
  const marks: StepMark[] = [];
  const pg = engine === 'postgres' ? step.pg : null;
  if (holdsLong(step, engine)) marks.push({ label: pg ? 'Takes a lock' : 'Stops the table', tone: 'warn' });
  const rewrites = rewritesTable(step, engine);
  if (rewrites) marks.push({ label: 'Rewrites the table', tone: 'warn' });
  if (step.risk === 'loses') marks.push({ label: 'Cannot be undone', tone: 'bad' });
  if (step.risk === 'fails')
    marks.push({
      label: step.kind === 'set-not-null' ? 'Fails if a row is empty' : 'Fails on a table with rows',
      tone: 'bad',
    });
  if (step.risk === 'renames') marks.push({ label: 'Breaks code that uses the old name', tone: 'warn' });
  if (step.risk === 'retypes' && !rewrites) marks.push({ label: 'Values may not fit', tone: 'warn' });
  if (step.risk === 'by-hand') marks.push({ label: 'Written by hand', tone: 'plain' });
  const known = step.kind !== undefined && !UNREAD.has(step.kind);
  if (marks.length === 0 && known && (engine !== 'postgres' || step.pg !== undefined))
    marks.push({ label: 'Safe', tone: 'good' });
  return marks;
}

/** One of the four cells of the verdict on a migration: how many of its steps, and what they work on. */
export type VerdictCell = { key: 'safe' | 'lock' | 'rewrite' | 'undo'; label: string; steps: MigrationStep[] };

export type MigrationVerdict = {
  tone: 'good' | 'warn' | 'bad' | 'plain';
  /** One sentence: what the migration does to the tables that matters while they are in use. */
  headline: string;
  /** Who waits while it runs, and how many of its steps can do without the lock. */
  more: string;
  cells: VerdictCell[];
  /** Whether the size of a table from the catalogue went into what is said. */
  sized: boolean;
};

const joinWords = (parts: string[]) =>
  parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
const unique = <T>(items: T[]) => [...new Set(items)];

/**
 * The verdict on a migration: safe, takes a lock, rewrites the table, cannot be undone, from what
 * each step is and the lock it takes. `sizeOf` gives the size of a table from the catalogue.
 */
export function migrationVerdict(
  migration: Migration,
  engine: TaskDatabase['engine'] | null,
  tables: DbTable[] | null,
  sizeOf: (table: string) => Sized | null,
): MigrationVerdict {
  const steps = migration.steps;
  const tableOf = (step: MigrationStep) => stepTable(step, tables);
  const lock = steps.filter((step) => holdsLong(step, engine));
  const rewrite = steps.filter((step) => rewritesTable(step, engine));
  const undo = steps.filter((step) => step.risk === 'loses');
  const safe = steps.filter((step) => stepMarks(step, engine).some((mark) => mark.label === 'Safe'));
  const fails = steps.filter((step) => step.risk === 'fails');
  const cells: VerdictCell[] = [
    { key: 'safe', label: 'Safe', steps: safe },
    { key: 'lock', label: 'Takes a lock', steps: lock },
    { key: 'rewrite', label: 'Rewrites the table', steps: rewrite },
    { key: 'undo', label: 'Cannot be undone', steps: undo },
  ];
  const named = (list: MigrationStep[]) => unique(list.map(tableOf).filter((table): table is string => !!table));
  let sized = false;
  const withSize = (table: string) => {
    const size = sizeOf(table);
    if (size) sized = true;
    return size && size.rows > 0 ? `\`${table}\` (about ${shortCount(size.rows)} rows)` : `\`${table}\``;
  };
  const parts: string[] = [];
  // How a lock stops a table is known by PostgreSQL's modes; of another database only that it does.
  const known = engine === 'postgres';
  const everything = known ? named(lock.filter((step) => step.pg?.stops === 'everything')) : [];
  const writes = known ? named(lock).filter((table) => !everything.includes(table)) : [];
  const stopped = known ? [] : named(lock);
  if (everything.length > 0) parts.push(`stops reads and writes of ${joinWords(everything.map(withSize))}`);
  if (writes.length > 0) parts.push(`stops writes to ${joinWords(writes.map(withSize))}`);
  if (stopped.length > 0) parts.push(`stops ${joinWords(stopped.map(withSize))} while it runs`);
  if (lock.length > 0 && named(lock).length === 0) parts.push('stops a table while it runs');
  const rewritten = named(rewrite);
  if (rewritten.length > 0) parts.push(`rewrites ${joinWords(rewritten.map((table) => `\`${table}\``))}`);
  for (const table of named(fails)) {
    const size = sizeOf(table);
    if (size) sized = true;
    parts.push(
      size && size.rows > 0
        ? `fails on \`${table}\`, which has about ${shortCount(size.rows)} rows`
        : `fails on \`${table}\` if it has rows`,
    );
  }
  if (undo.length > 0) parts.push('loses what it drops for good');
  const said = joinWords(parts);
  const headline =
    steps.length === 0
      ? 'Nothing in it could be read as a change to the tables'
      : said
        ? `${said[0]!.toUpperCase()}${said.slice(1)}`
        : safe.length === steps.length
          ? 'Nothing in it stops a table or loses data'
          : 'Nothing in it is known to stop a table or lose data';
  const tone =
    undo.length > 0 || fails.length > 0
      ? 'bad'
      : lock.length > 0 || rewrite.length > 0 || steps.some((step) => step.risk)
        ? 'warn'
        : safe.length === steps.length && steps.length > 0
          ? 'good'
          : 'plain';
  const who = [
    ...everything.map((table) => `Nothing can read or write \`${table}\` while that runs.`),
    ...writes.map((table) => `Nothing can write to \`${table}\` while that runs; reads go on.`),
  ];
  const around = lock.filter((step) => engine === 'postgres' && step.pg?.instead).length;
  if (around > 0)
    who.push(
      around === lock.length
        ? `${around === 1 ? 'It' : 'Each'} can be done without holding the lock so long: the step says how.`
        : `${around} of ${lock.length} can be done without holding the lock so long: those steps say how.`,
    );
  return { tone, headline, more: who.join(' '), cells, sized };
}

/** "orders.total" and "orders.export_status": the columns and indexes of a table the task's migrations touch. */
export type Touched = { tables: Set<string>; changed: Set<string>; added: Set<string>; indexes: Set<string> };

/**
 * What the task's own migrations do to the tables, read from their steps: the tables they work on,
 * the columns they change and add, the indexes they add. Columns are named `table.column`.
 */
export function touched(migrations: Migration[]): Touched {
  const found: Touched = { tables: new Set(), changed: new Set(), added: new Set(), indexes: new Set() };
  for (const migration of migrations.filter((one) => one.change === 'added' || one.change === 'modified'))
    for (const step of migration.steps) {
      if (step.table) found.tables.add(step.table);
      const column = /`([^`.]+)\.([^`]+)`/.exec(step.text);
      const renamed = /^Renames `([^`.]+)\.[^`]+` to `([^`]+)`/.exec(step.text);
      if (renamed) found.changed.add(`${renamed[1]}.${renamed[2]}`);
      else if (column && (step.kind === 'add-column' || step.kind === 'add-column-rewrites'))
        found.added.add(`${column[1]}.${column[2]}`);
      else if (column && step.kind !== 'drop-column') found.changed.add(`${column[1]}.${column[2]}`);
      const index = /^Adds index `([^`]+)`/.exec(step.text)?.[1];
      if (index && step.table) found.indexes.add(`${step.table}.${index}`);
    }
  return found;
}

/** A step for the agent: where it stands, what it does, the lock it takes and how to do without. */
function stepForAgent(
  step: MigrationStep,
  at: number,
  engine: TaskDatabase['engine'] | null,
  table: string | null,
  size: Sized | null,
): string[] {
  const lines = [`${at}. ${step.line ? `line ${step.line}: ` : ''}${step.text.replace(/`/g, '')}`];
  if (step.code) lines.push(`   ${step.code}`);
  const marks = stepMarks(step, engine)
    .map((mark) => mark.label)
    .join(', ');
  if (marks) lines.push(`   ${marks}.`);
  if (engine === 'postgres' && step.pg)
    lines.push(
      `   Lock: ${step.pg.mode}${table ? ` on ${table}` : ''}, ${lockStops(step.pg)}. ${lockHolds(step.pg, table, size)}.`,
    );
  else if (step.locks) lines.push(`   ${step.locks}`);
  if (step.danger) lines.push(`   ${step.danger}`);
  if (engine === 'postgres' && step.pg?.instead && holdsLong(step, engine))
    lines.push(`   Instead: ${step.pg.instead}`);
  return lines;
}

/** The way back of a migration in words: what it does, or that none is written. */
export function backWords(migration: Migration): string {
  if (migration.back && migration.back.steps.length > 0)
    return migration.back.steps.map((step, at) => (at === 0 ? step.text : lowerFirst(step.text))).join(', ');
  if (migration.wayBack === false) return 'No way back is written.';
  if (migration.back) return 'What its way back does could not be read.';
  return '';
}

const lowerFirst = (text: string) => (text.startsWith('`') ? text : `${text[0]!.toLowerCase()}${text.slice(1)}`);

/** A migration under review as text for the agent: the verdict, then every step with its lock. */
export function migrationForAgent(
  migration: Migration,
  engine: TaskDatabase['engine'] | null,
  tables: DbTable[] | null,
  sizeOf: (table: string) => Sized | null,
): { title: string; text: string } {
  const verdict = migrationVerdict(migration, engine, tables, sizeOf);
  const lines = [`${migration.path}`, '', `${verdict.headline.replace(/`/g, '')}.`];
  if (verdict.more) lines.push(verdict.more.replace(/`/g, ''));
  lines.push('', 'What it runs:');
  migration.steps.forEach((step, at) => {
    const table = stepTable(step, tables);
    lines.push(...stepForAgent(step, at + 1, engine, table, table ? sizeOf(table) : null));
  });
  const back = backWords(migration);
  if (back) lines.push('', `Its way back: ${back.replace(/`/g, '')}`);
  if (engine === 'postgres') lines.push('', 'The locks are the ones PostgreSQL takes for each sort of statement.');
  return { title: `the migration ${migration.name ?? migration.path}`, text: lines.join('\n') };
}

/** What the agent is asked to do about a migration: make it safe on tables in use, step by step. */
export function safeForAgent(
  migration: Migration,
  engine: TaskDatabase['engine'] | null,
  tables: DbTable[] | null,
  sizeOf: (table: string) => Sized | null,
): { title: string; text: string } {
  const review = migrationForAgent(migration, engine, tables, sizeOf);
  const text = [
    `Make ${migration.path} safe to run on a database that is in use: no step should hold a lock that stops reads or writes for longer than a moment, and nothing should be lost that cannot be brought back. Keep what it does to the tables the same; split it into more migrations where that is the way. Where PostgreSQL has a way around a lock, the step below says it.`,
    '',
    review.text,
  ].join('\n');
  return { title: `make ${migration.name ?? migration.path} safe`, text };
}

// ----- the workbench: what is open beside the query -----

/** What can be open in the workbench beside the query, each in a tab of its own. */
export type DbTab =
  { kind: 'migration'; path: string } | { kind: 'trial' } | { kind: 'catalogue' } | { kind: 'snapshot' };

/** The name a tab goes by among the others. The query's is "query". */
export const tabKey = (tab: DbTab | 'query'): string =>
  tab === 'query' ? 'query' : tab.kind === 'migration' ? `migration:${tab.path}` : tab.kind;

/** How many of the migrations the task left alone are shown before "N more": the latest. */
export const LATEST_SHOWN = 3;

/**
 * The migrations as the list beside the tables shows them: the task's own first, in the order they
 * run, then the latest of the others, the newest first; all of them when asked for.
 */
export function migrationRows(
  listed: ListedMigration[],
  all: boolean,
  filter: string,
): { own: ListedMigration[]; others: ListedMigration[]; hidden: number } {
  const wanted = filter.trim().toLowerCase();
  const fits = (one: ListedMigration) => wanted === '' || one.path.toLowerCase().includes(wanted);
  const own = listed.filter((one) => one.change !== null && fits(one));
  const rest = listed.filter((one) => one.change === null && fits(one)).reverse();
  const shown = all || wanted !== '' ? rest : rest.slice(0, LATEST_SHOWN);
  return { own, others: shown, hidden: rest.length - shown.length };
}

/** A short word for how a trial ended, for the list beside the tables. */
export function trialShort(trial: Trial): string {
  const verdict = trialVerdict(trial);
  if (verdict.tone === 'bad') return failedStep(trial) ? `${failedStep(trial)!.name} failed` : 'not clean';
  if (verdict.tone === 'good') return 'clean both ways';
  return trial.steps.length === 1 ? 'ran, not taken back' : 'ran';
}
