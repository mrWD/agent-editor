import { describe, expect, it } from 'vitest';
import {
  bytesWords,
  catalogueForAgent,
  catalogueWords,
  countWords,
  dangers,
  locking,
  migrationWords,
  pickDatabase,
  planForAgent,
  planWords,
  rowsForAgent,
  selectAll,
  trialForAgent,
  trialVerdict,
  type Catalogue,
  type DbRows,
  type Migration,
  type PlanReading,
  type TaskDatabase,
  type Trial,
  type TrialStep,
  filledWords,
  backWords,
  lockHolds,
  lockStops,
  migrationForAgent,
  migrationVerdict,
  safeForAgent,
  shortCount,
  stepMarks,
  stepTable,
  touched,
  type DbTable,
  type MigrationStep,
  type PgLock,
} from './database';

const database = (over: Partial<TaskDatabase>): TaskDatabase => ({
  id: 'docker:db',
  name: 'db (postgres)',
  engine: 'postgres',
  via: 'docker',
  ready: true,
  note: null,
  shared: false,
  ...over,
});

const migration = (change: Migration['change'], risky = 0): Migration => ({
  path: `migrations/${change}.sql`,
  change,
  steps: [
    { text: 'Creates table `gifts`', danger: null, locks: null },
    ...Array.from({ length: risky }, () => ({
      text: 'Drops `orders.total`',
      danger: 'What it held is gone.',
      locks: null,
    })),
  ],
  wayBack: null,
});

const step = (name: TrialStep['name'], ok = true, output = ''): TrialStep => ({
  name,
  command: `make ${name}`,
  ok,
  output,
  took: 40,
});

const trial = (over: Partial<Trial>): Trial => ({
  database: 'app.db',
  steps: [step('up'), step('down'), step('up again')],
  does: ['Table `gifts` is new, with 2 columns'],
  back: 'same',
  left: [],
  again: true,
  ...over,
});

describe('the databases of a task', () => {
  it('opens on the one picked before, else on the first that can be asked', () => {
    const all = [database({ id: 'docker:db', ready: false }), database({ id: 'file:app.db', engine: 'sqlite' })];
    expect(pickDatabase(all, 'docker:db')?.id).toBe('docker:db');
    expect(pickDatabase(all, 'gone')?.id).toBe('file:app.db');
    expect(pickDatabase([all[0]!], '')?.id).toBe('docker:db');
    expect(pickDatabase([], '')).toBeNull();
  });

  it('writes the name of a table the way each database wants it', () => {
    expect(selectAll('postgres', 'Order Lines')).toBe('select * from "Order Lines" limit 50');
    expect(selectAll('sqlite', 'a"b')).toBe('select * from "a""b" limit 50');
    expect(selectAll('mysql', 'orders')).toBe('select * from `orders` limit 50');
  });
});

describe('the migrations of a task', () => {
  it('are counted by what the task did to them, and by the steps to look at twice', () => {
    expect(migrationWords([])).toBe('This task has no migrations of its own');
    const all = [migration('added', 2), migration('added'), migration('modified', 1), migration('deleted')];
    expect(migrationWords(all)).toBe('2 added, 1 changed, 1 removed');
    expect(dangers(all)).toBe(3);
  });
});

describe('a trial of the migrations', () => {
  it('is summed up by where it stopped and by what the way back left', () => {
    expect(trialVerdict(trial({}))).toEqual({
      text: 'The migrations ran, came back cleanly and ran again.',
      tone: 'good',
    });
    expect(trialVerdict(trial({ back: 'differs', left: ['Table `gifts` is new'] })).tone).toBe('bad');
    expect(trialVerdict(trial({ again: false })).text).toMatch(/^Run a second time/);
    expect(trialVerdict(trial({ back: 'unknown' })).text).toMatch(/^The migrations were in the database already/);
    expect(trialVerdict(trial({ steps: [step('up')], back: null, again: null })).text).toContain(
      'no command to take them back',
    );
    expect(trialVerdict(trial({ steps: [step('up', false)] })).text).toBe('The migrations failed.');
    expect(trialVerdict(trial({ steps: [step('up'), step('down', false)] })).text).toBe(
      'Taking the migrations back failed. The database is where the migrations left it.',
    );
    expect(trialVerdict(trial({ steps: [step('up'), step('down'), step('up again', false)] })).text).toContain(
      'a second time failed',
    );
    expect(trialVerdict(trial({ back: null, does: null, again: null })).text).toContain('no database to look at');
  });

  it('goes to the agent with what failed and what it printed', () => {
    const failed = trialForAgent(
      trial({ steps: [step('up'), step('down', false, 'column "total" does not exist')], does: null, back: null }),
    );
    expect(failed.title).toBe('the trial of the migrations failed');
    expect(failed.text).toBe(
      [
        'Taking the migrations back failed. The database is where the migrations left it.',
        '',
        'ok     up: make up',
        'FAILED down: make down',
        'column "total" does not exist',
        '',
      ].join('\n'),
    );
    const fine = trialForAgent(trial({ back: 'differs', left: ['`orders.count` is new: integer'] }));
    expect(fine.text).toContain('What the migrations did to the tables:\n- Table `gifts` is new, with 2 columns');
    expect(fine.text).toContain('What taking them back left behind:\n- `orders.count` is new: integer');
  });
});

describe('rows', () => {
  const rows = (over: Partial<DbRows> = {}): DbRows => ({
    columns: ['id', 'note'],
    rows: [
      ['1', 'tea'],
      ['2', '∅'],
    ],
    more: false,
    said: null,
    took: 3,
    ...over,
  });

  it('go to the agent as a table of plain text under the query that gave them', () => {
    expect(rowsForAgent(' select id, note from orders ', rows(), 'app.db')).toEqual({
      title: 'a query on app.db',
      text: ['select id, note from orders', '', 'id | note', '---|-----', '1  | tea', '2  | ∅', '', '2 rows'].join(
        '\n',
      ),
    });
  });

  it('are cut for the agent, and what is left out is said', () => {
    const many = rows({ rows: Array.from({ length: 45 }, (_, n) => [String(n), 'x'.repeat(200)]), more: true });
    const made = rowsForAgent('select 1', many, 'db');
    expect(made.text).toContain('… 15 more rows, and more in the database');
    expect(made.text).toContain('45+ rows');
    expect(Math.max(...made.text.split('\n').map((line) => line.length))).toBeLessThan(90);
    expect(rowsForAgent('update x', rows({ columns: [], rows: [], said: 'Done. 2 rows changed.' }), 'db').text).toBe(
      'update x\n\nDone. 2 rows changed.',
    );
  });
});

describe('the catalogue, the plan and what stops a table', () => {
  const catalogue = (): Catalogue => ({
    tables: [
      { name: 'lines', rows: 300000, bytes: 22446080, tableBytes: 15654912, readWhole: 1, readByIndex: 0 },
      { name: 'orders', rows: 120000, bytes: 14270464, tableBytes: 8183808, readWhole: 4, readByIndex: 300001 },
    ],
    findings: [
      {
        kind: 'key-without-index',
        table: 'lines',
        text: '`lines.order_id` points at `orders` and has no index',
        fix: 'create index on lines (order_id);',
      },
      { kind: 'unused-index', table: 'orders', text: '`ix_orders_sku` on `orders` was not used here', fix: null },
    ],
  });

  it('counts the steps that stop a table apart from the ones that lose data', () => {
    const stops: Migration = {
      ...migration('added', 1),
      steps: [
        { text: 'Adds index `ix` on `orders`', danger: null, locks: 'Nothing can write to the table.' },
        { text: 'Changes the type of `orders.total`', danger: 'It may fail.', locks: 'The table is rewritten.' },
        { text: 'Creates table `gifts`', danger: null, locks: null },
      ],
    };
    expect(locking([stops, migration('added', 2)])).toBe(2);
    expect(dangers([stops])).toBe(1);
  });

  it('writes sizes and counts the way they are read', () => {
    expect([512, 2048, 1114112, 3221225472].map(bytesWords)).toEqual(['512 B', '2 kB', '1.1 MB', '3.0 GB']);
    expect([7, 1000, 1234567].map(countWords)).toEqual(['7', '1,000', '1,234,567']);
  });

  it('says of a catalogue what is to mend and what is only to know, and hands it to the agent', () => {
    expect(catalogueWords(catalogue())).toBe('1 to mend, 1 to know');
    expect(catalogueWords({ tables: [], findings: [] })).toBe('Nothing stands out');
    const made = catalogueForAgent(catalogue(), 'shop at this computer');
    expect(made.title).toBe('The catalogue of shop at this computer: 1 to mend, 1 to know');
    expect(made.text.split('\n')).toEqual([
      'What the catalogue of shop at this computer shows:',
      '- `lines.order_id` points at `orders` and has no index. It would be mended by: create index on lines (order_id);',
      '- `ix_orders_sku` on `orders` was not used here.',
      '',
      'The tables, the largest first:',
      '- lines: about 300,000 rows, 21.4 MB with its indexes; read whole 1 times, through an index 0 times',
      '- orders: about 120,000 rows, 13.6 MB with its indexes; read whole 4 times, through an index 300,001 times',
    ]);
  });

  it('says how a plan was come by, and hands the plan to the agent with what it shows', () => {
    const reading: PlanReading = {
      lines: [
        { depth: 0, text: 'Sort, by made_at: about 60,000 rows' },
        { depth: 1, text: 'Seq Scan on orders, where (status = $1): about 60,000 rows' },
      ],
      findings: ['All of `orders` is read (about 120,000 rows)'],
      analyzed: false,
      generic: true,
      took: null,
      database: 'env:DATABASE_URL',
    };
    expect(planWords(reading)).toBe(
      'The query came without its values, so this is the plan for any values. It was not run.',
    );
    expect(planWords({ analyzed: false, generic: false, took: null })).toContain('The query was not run.');
    expect(planWords({ analyzed: true, generic: false, took: 412.5 })).toBe(
      'The query was run for real, in 413 ms: what came stands beside what was expected.',
    );
    const made = planForAgent('select *\n  from orders where status = ?', reading);
    expect(made.title).toBe('The plan of "select * from orders where status = ?"');
    expect(made.text.split('\n').slice(-6)).toEqual([
      'What the plan shows:',
      '- All of `orders` is read (about 120,000 rows)',
      '',
      'The plan, the outermost step first:',
      'Sort, by made_at: about 60,000 rows',
      '  Seq Scan on orders, where (status = $1): about 60,000 rows',
    ]);
    expect(planForAgent('select 1', { ...reading, findings: [] }).text).toContain('Nothing in the plan stands out.');
  });
});

describe('the snapshot put into the new database of a task by itself', () => {
  const filled = { at: 1, database: 'db (postgres)', put: true, ok: true, note: null };

  it('says where it went and when', () => {
    expect(filledWords(filled, '4 min ago')).toEqual({
      text: 'It was put into db (postgres) when this task was first started, 4 min ago.',
      bad: false,
    });
  });

  it('says why it was left alone, which is nothing wrong, and what went wrong when something did', () => {
    const left = {
      ...filled,
      put: false,
      note: 'db (postgres) has tables already, so the snapshot was not put into it.',
    };
    expect(filledWords(left, 'just now')).toEqual({ text: left.note, bad: false });
    const failed = { ...filled, put: false, ok: false, note: 'The snapshot was not put in: no such file.' };
    expect(filledWords(failed, 'just now').bad).toBe(true);
    // In, and the migrations over it failed: that is wrong, and said as it was.
    const half = { ...filled, ok: false, note: 'The snapshot is in, and the migrations over it failed: boom' };
    expect(filledWords(half, 'just now')).toEqual({ text: half.note, bad: true });
  });
});

describe('a migration under review', () => {
  const lock = (
    mode: string,
    stops: PgLock['stops'],
    holds: PgLock['holds'],
    instead: string | null = null,
  ): PgLock => ({
    mode,
    stops,
    holds,
    instead,
  });
  const index: MigrationStep = {
    text: 'Adds index `ix_orders_month` on `orders`',
    danger: null,
    locks: 'Nothing can write to the table until the index is built. On a large table, build it concurrently.',
    kind: 'create-index',
    table: 'orders',
    line: 20,
    code: 'CREATE INDEX ix_orders_month ON orders (created_at)',
    pg: lock(
      'SHARE',
      'writes',
      'builds',
      'Build it CONCURRENTLY, outside a transaction: reads and writes go on meanwhile.',
    ),
    risk: null,
  };
  const retype: MigrationStep = {
    text: 'Changes the type of `orders.total` to numeric(12, 2)',
    danger: 'The table may be rewritten, and values that do not fit the new type make it fail.',
    locks: 'The table is rewritten, and nothing reads or writes it until that is done.',
    kind: 'retype',
    table: 'orders',
    line: 24,
    code: 'ALTER TABLE orders ALTER COLUMN total TYPE numeric(12, 2)',
    pg: lock('ACCESS EXCLUSIVE', 'everything', 'rewrites', 'Add a column of the new type, fill it in batches.'),
    risk: 'retypes',
  };
  const add: MigrationStep = {
    text: 'Adds `orders.export_status` (text)',
    danger: null,
    locks: null,
    kind: 'add-column',
    table: 'orders',
    line: 25,
    code: 'ALTER TABLE orders ADD COLUMN export_status text',
    pg: lock('ACCESS EXCLUSIVE', 'everything', 'moment'),
    risk: null,
  };
  const drop: MigrationStep = {
    text: 'Drops `orders.note`',
    danger: 'What it held is gone, and code that still reads it breaks.',
    locks: null,
    kind: 'drop-column',
    table: 'orders',
    line: 26,
    code: 'ALTER TABLE orders DROP COLUMN note',
    pg: lock('ACCESS EXCLUSIVE', 'everything', 'moment'),
    risk: 'loses',
  };
  const month: Migration = {
    path: 'migrations/versions/0042_orders_month.py',
    name: '0042_orders_month',
    change: 'added',
    steps: [index, retype, add],
    wayBack: true,
    back: { path: null, line: 28, steps: [{ ...drop, text: 'Drops `orders.export_status`', line: 29 }] },
  };
  const orders = { rows: 2_400_000, bytes: 1.1 * 1024 ** 3 };
  const sizeOf = (table: string) => (table === 'orders' ? orders : null);

  it('says the lock of each step in the words of PostgreSQL, and how long it is held', () => {
    expect(lockStops(index.pg!)).toBe('reads go on, nothing can write');
    expect(lockStops(retype.pg!)).toBe('nothing can read or write it');
    expect(lockStops(lock('ROW EXCLUSIVE', 'nothing', 'rows'))).toBe(
      'reads and other writes go on; the rows it changes wait',
    );
    expect(lockHolds(index.pg!, 'orders', orders)).toBe(
      'While it builds the index over every row of orders (about 2.4 M rows, 1.1 GB)',
    );
    expect(lockHolds(add.pg!, 'orders', orders)).toBe(
      'A moment, once the queries running on it end; new ones wait behind it',
    );
    expect([940, 12_345, 2_400_000, 9_800_000].map(shortCount)).toEqual(['940', '12 k', '2.4 M', '9.8 M']);
  });

  it('marks each step, and calls safe only what is known to take a lock for a moment', () => {
    const labels = (one: MigrationStep, engine: TaskDatabase['engine'] = 'postgres') =>
      stepMarks(one, engine).map((mark) => mark.label);
    expect(labels(index)).toEqual(['Takes a lock']);
    expect(labels(retype)).toEqual(['Takes a lock', 'Rewrites the table']);
    expect(labels(add)).toEqual(['Safe']);
    expect(labels(drop)).toEqual(['Cannot be undone']);
    // Another database is not PostgreSQL: its lock is said as the core reads it, without a mode.
    expect(labels(index, 'sqlite')).toEqual(['Stops the table']);
    // What is written by hand is never called safe.
    expect(labels({ ...add, kind: 'by-hand', pg: null, risk: 'by-hand' })).toEqual(['Written by hand']);
    expect(labels({ ...add, kind: 'alter-column', pg: null })).toEqual([]);
  });

  it('comes to a verdict in four cells and a sentence, with the size of the table from the catalogue', () => {
    const verdict = migrationVerdict(month, 'postgres', null, sizeOf);
    expect(verdict.cells.map((cell) => [cell.label, cell.steps.length])).toEqual([
      ['Safe', 1],
      ['Takes a lock', 2],
      ['Rewrites the table', 1],
      ['Cannot be undone', 0],
    ]);
    expect(verdict.tone).toBe('warn');
    expect(verdict.headline).toBe('Stops reads and writes of `orders` (about 2.4 M rows) and rewrites `orders`');
    expect(verdict.more).toBe(
      'Nothing can read or write `orders` while that runs. Each can be done without holding the lock so long: the step says how.',
    );
    expect(verdict.sized).toBe(true);
    const losing = migrationVerdict({ ...month, steps: [add, drop] }, 'postgres', null, () => null);
    expect([losing.tone, losing.headline]).toEqual(['bad', 'Loses what it drops for good']);
    const fine = migrationVerdict({ ...month, steps: [add] }, 'postgres', null, () => null);
    expect([fine.tone, fine.headline]).toEqual(['good', 'Nothing in it stops a table or loses data']);
    const fails = migrationVerdict(
      { ...month, steps: [{ ...add, danger: 'It cannot be empty.', risk: 'fails' }] },
      'postgres',
      null,
      sizeOf,
    );
    expect([fails.tone, fails.headline]).toEqual(['bad', 'Fails on `orders`, which has about 2.4 M rows']);
  });

  it('finds the table of a dropped index among the tables there are', () => {
    const tables: DbTable[] = [
      { name: 'orders', columns: [], indexes: [{ name: 'ix_old', on: '(sku)', unique: false }] },
    ];
    expect(stepTable({ text: 'Drops index `ix_old`', danger: null, locks: null, table: null }, tables)).toBe('orders');
    expect(stepTable({ text: 'Drops index `ix_gone`', danger: null, locks: null, table: null }, tables)).toBeNull();
  });

  it("knows the columns and indexes the task's migrations add and change", () => {
    const renamed: MigrationStep = {
      ...add,
      text: 'Renames `orders.buyer` to `customer`',
      kind: 'rename-column',
      risk: 'renames',
    };
    const found = touched([month, { ...month, change: 'unchanged', steps: [drop] }, { ...month, steps: [renamed] }]);
    expect([...found.tables]).toEqual(['orders']);
    expect([...found.added]).toEqual(['orders.export_status']);
    expect([...found.changed].sort()).toEqual(['orders.customer', 'orders.total']);
    expect([...found.indexes]).toEqual(['orders.ix_orders_month']);
  });

  it('hands the review to the agent, and asks it to make the migration safe', () => {
    expect(backWords(month)).toBe('Drops `orders.export_status`');
    expect(backWords({ ...month, back: null, wayBack: false })).toBe('No way back is written.');
    const review = migrationForAgent(month, 'postgres', null, sizeOf);
    expect(review.title).toBe('the migration 0042_orders_month');
    expect(review.text.split('\n').slice(0, 8)).toEqual([
      'migrations/versions/0042_orders_month.py',
      '',
      'Stops reads and writes of orders (about 2.4 M rows) and rewrites orders.',
      'Nothing can read or write orders while that runs. Each can be done without holding the lock so long: the step says how.',
      '',
      'What it runs:',
      '1. line 20: Adds index ix_orders_month on orders',
      '   CREATE INDEX ix_orders_month ON orders (created_at)',
    ]);
    expect(review.text).toContain(
      '   Lock: SHARE on orders, reads go on, nothing can write. While it builds the index over every row of orders (about 2.4 M rows, 1.1 GB).',
    );
    expect(review.text).toContain(
      '   Instead: Build it CONCURRENTLY, outside a transaction: reads and writes go on meanwhile.',
    );
    expect(review.text).toContain('Its way back: Drops orders.export_status');
    const ask = safeForAgent(month, 'postgres', null, sizeOf);
    expect(ask.title).toBe('make 0042_orders_month safe');
    expect(ask.text).toMatch(
      /^Make migrations\/versions\/0042_orders_month.py safe to run on a database that is in use/,
    );
  });
});
