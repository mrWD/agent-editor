/**
 * The Database view of the Preview: what the core says about a task's
 * migrations and databases, and the words made of it. Nothing here asks the core.
 */

export type MigrationStep = {
  text: string;
  danger: string | null;
  /** How the step stops its table while it runs, when it does. That matters on a large table only. */
  locks: string | null;
};

export type Migration = {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  steps: MigrationStep[];
  /** Whether it says how to take itself back. `null` when its text does not tell. */
  wayBack: boolean | null;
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
