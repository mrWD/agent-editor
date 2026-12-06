import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test, unique, writeIn, type App, type Project } from './support/fixtures';

/** The migration the task writes: a new table, a new column, and a column that goes. */
const GIFTS = [
  'create table gifts (id integer primary key, name text);',
  'alter table orders add column count integer not null default 1;',
  'alter table orders drop column note;',
  '',
].join('\n');

/** The same taken back, as the project's own command would do it. */
const BACK = 'drop table gifts; alter table orders drop column count; alter table orders add column note text;';

/** A shop that keeps its rows in a file of SQLite and its migrations as files of SQL. */
function withMigrations(shop: Project) {
  shop.write(
    'migrations/0001_start.sql',
    'create table orders (id integer primary key, sku text not null, note text);\n',
  );
  shop.write('.env', 'DATABASE_URL=sqlite:///app.db\n');
  shop.write('.gitignore', 'app.db\n');
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'Keep the migrations']);
}

/**
 * A task with the task's own database made, its own migration written, and the Database of the Preview on show.
 * `more` are further files of the task, written before the view opens: nothing tells the view about a file
 * that is written past the editor, so one written after it would be seen only by chance.
 */
async function openDatabase(app: App, shop: Project, more: Record<string, string> = {}) {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
  const folder = await app.folderOf(taskId);
  const sql =
    "create table orders (id integer primary key, sku text not null, note text); insert into orders (sku, note) values ('tea-1', 'fragile'), ('cup-2', null);";
  execFileSync('sqlite3', [path.join(folder, 'app.db'), sql]);
  writeIn(folder, 'migrations/0002_gifts.sql', GIFTS);
  for (const [file, text] of Object.entries(more)) writeIn(folder, file, text);
  await app.showView('Preview');
  const view = app.page.getByRole('region', { name: 'Preview', exact: true });
  await view
    .getByRole('group', { name: 'What to preview on' })
    .getByRole('button', { name: 'Database', exact: true })
    .click();
  return { view, folder };
}

test.describe('The database of a task', () => {
  test('DB-01 DB-02 the migrations a task wrote are read step by step, and a trial runs them, takes them back and runs them again', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withMigrations(shop);
    const { view, folder } = await openDatabase(app, shop);

    // The task's own migration is read from its text; what loses data is marked and said why.
    const migrations = view.getByRole('region', { name: 'Migrations of this task' });
    await expect(migrations.getByRole('heading', { level: 2 })).toHaveText('Migrations SQL files: 1 added');
    await expect(migrations).toContainText('1 to look at twice');
    const file = migrations.locator('.db-migrations > li');
    await expect(file).toHaveCount(1);
    await expect(file).toContainText('migrations/0002_gifts.sql');
    await expect(file.locator('.db-steps li')).toHaveText([
      'Creates table gifts',
      'Adds orders.count (integer not null default 1)',
      'Drops orders.note What it held is gone, and code that still reads it breaks.',
    ]);

    // Plain files of SQL have no command of their own: until one is given there is nothing to try.
    await expect(migrations.getByRole('button', { name: 'Try them' })).toHaveCount(0);
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the migrations are run' });
    await setup.getByLabel('Run the migrations').fill('sqlite3 app.db < migrations/0002_gifts.sql');
    await setup.getByLabel('Take them back').fill(`sqlite3 app.db "${BACK}"`);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);

    // A trial changes the database, so it is asked for twice.
    await migrations.getByRole('button', { name: 'Try them' }).click();
    await expect(migrations.getByRole('status')).toContainText('Rows the migrations drop are lost.');
    await expect(migrations.getByRole('status')).toContainText('the tables are looked at in app.db');
    await migrations.getByRole('button', { name: 'Run the trial' }).click();
    const trial = migrations.getByRole('region', { name: 'The trial of the migrations' });
    await expect(trial.locator('strong')).toHaveText('The migrations ran, came back cleanly and ran again.');
    await expect(trial.locator('.db-ran > li')).toHaveText([/^ok\s*up/, /^ok\s*down/, /^ok\s*up again/]);
    await expect(trial.locator('.db-steps li')).toHaveText([
      'Table gifts is new, with 2 columns',
      'orders.count is new: integer, never empty, 1 by default',
      'orders.note is gone',
    ]);
    // The database is left where the migrations lead.
    const tables = execFileSync('sqlite3', [path.join(folder, 'app.db'), '.tables'], { encoding: 'utf8' });
    expect(tables.split(/\s+/).filter(Boolean).sort()).toEqual(['gifts', 'orders']);

    // A way back that fails stops the trial there, with what the command printed, and it can be shown to the agent.
    await view.getByRole('button', { name: 'Set up' }).click();
    await setup.getByLabel('Take them back').fill('sqlite3 app.db "drop table nowhere"');
    await setup.getByRole('button', { name: 'Save' }).click();
    await migrations.getByRole('button', { name: 'Try them' }).click();
    await migrations.getByRole('button', { name: 'Run the trial' }).click();
    // The first step fails now: the migration is in the database already and cannot be run on top of itself.
    await expect(trial.locator('strong')).toHaveText('The migrations failed.');
    await expect(trial.locator('.db-ran > li')).toHaveCount(1);
    await expect(trial.locator('pre')).toContainText('already exists');
    await trial.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: the trial of the migrations failed' });
    await expect(card).toContainText('FAILED up: sqlite3 app.db < migrations/0002_gifts.sql');
  });

  test('DB-03 DB-04 the tables are listed, a table shows its rows, and a query changes nothing until changes are allowed', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withMigrations(shop);
    const { view } = await openDatabase(app, shop);
    await expect(view.getByLabel('Database')).toHaveValue('file:app.db');

    const tables = view.getByRole('region', { name: 'Tables' });
    await expect(tables.getByRole('heading')).toHaveText('Tables 1');
    const orders = tables.locator('details', { hasText: 'orders' });
    await expect(orders).toContainText('3 columns');
    await orders.locator('summary').click();
    await expect(orders.locator('tr')).toHaveText([
      /^id\s*integer\s*may be empty/,
      /^sku\s*text\s*never empty/,
      /^note\s*text\s*may be empty/,
    ]);

    // "Rows" writes the query for the table and runs it. Nothing is not an empty text.
    await orders.getByRole('button', { name: 'Look at the rows of orders' }).click();
    const query = view.getByRole('region', { name: 'Query', exact: true });
    await expect(query.getByLabel('A query in SQL')).toHaveValue('select * from "orders" limit 50');
    const rows = query.getByRole('region', { name: 'Rows', exact: true });
    await expect(rows).toContainText('2 rows');
    const grid = rows.getByRole('region', { name: 'The rows the query gave' });
    await expect(grid.locator('th')).toHaveText(['id', 'sku', 'note']);
    await expect(grid.locator('tbody tr')).toHaveText([/^1\s*tea-1\s*fragile$/, /^2\s*cup-2\s*∅$/]);

    // A query that writes is refused until it is allowed, and the refusal says how.
    await query.getByLabel('A query in SQL').fill("update orders set note = 'checked'");
    await expect(query).toContainText('The query is run for reading only.');
    await query.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(query.getByRole('alert')).toContainText('Allow changes to run one that writes.');
    await query.getByLabel('Allow changes').check();
    await expect(query).toContainText('The query may change and delete rows.');
    await query.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(rows).toContainText('Done. 2 rows changed.');
    await expect(query.getByRole('alert')).toHaveCount(0);

    // What a query gave goes to the agent as a table of text.
    await query.getByLabel('A query in SQL').fill('select sku, note from orders order by id');
    await query.getByLabel('A query in SQL').press('ControlOrMeta+Enter');
    await expect(grid.locator('tbody tr')).toHaveText([/^tea-1\s*checked$/, /^cup-2\s*checked$/]);
    await rows.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: a query on app.db' });
    await expect(card).toContainText('sku   | note');
    await expect(card).toContainText('tea-1 | checked');

    // A query the database cannot read says so in its own words.
    await query.getByLabel('A query in SQL').fill('select * from nowhere');
    await query.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(query.getByRole('alert')).toContainText('no such table: nowhere');
  });

  test('DB-05 a database that is not running says where to start it, and a project without migrations says so', async ({
    app,
    project,
  }) => {
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    await app.showView('Preview');
    const view = app.page.getByRole('region', { name: 'Preview', exact: true });
    await view
      .getByRole('group', { name: 'What to preview on' })
      .getByRole('button', { name: 'Database', exact: true })
      .click();
    // The compose file of the project has a Postgres that nobody started.
    await expect(view.getByLabel('Database')).toHaveValue('docker:db');
    await expect(view.getByRole('region', { name: 'Tables' })).toContainText('It is not running. Start it in Run.');
    await expect(
      view.getByRole('region', { name: 'Query', exact: true }).getByRole('button', { name: 'Run' }),
    ).toBeDisabled();
    const migrations = view.getByRole('region', { name: 'Migrations of this task' });
    await expect(migrations).toContainText('This task has no migrations of its own');
    await expect(migrations).toContainText('No migration tool was found in this project.');
    await expect(migrations.getByRole('button', { name: 'Try them' })).toHaveCount(0);
  });
  test('DB-09 a step that stops its table while it runs is marked apart from one that loses data', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withMigrations(shop);
    const { view } = await openDatabase(app, shop, {
      'migrations/0003_faster.sql':
        'create index ix_orders_sku on orders (sku);\ncreate index concurrently ix_orders_note on orders (note);\nalter table orders alter column sku type varchar(40);\n',
    });
    const migrations = view.getByRole('region', { name: 'Migrations of this task' });
    await expect(migrations.getByText('2 that stop a table')).toBeVisible();
    const steps = migrations.locator('.db-steps li');
    // The plain index stops writes; the one built concurrently stops nobody; the changed type does both.
    await expect(steps.filter({ hasText: 'ix_orders_sku' })).toContainText(
      'Nothing can write to the table until the index is built.',
    );
    await expect(steps.filter({ hasText: 'ix_orders_note' })).not.toContainText('Nothing can write');
    await expect(steps.filter({ hasText: 'Changes the type of' })).toContainText(
      'The table is rewritten, and nothing reads or writes it until that is done.',
    );
  });

  test('DB-12 a snapshot is kept outside the project, taken from the database of a task and put back with two presses', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withMigrations(shop);
    // The setup of the project's tests erases what a database holds.
    shop.write('tests/conftest.py', 'def db():\n    Base.metadata.drop_all(engine)\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Tests']);
    const { view, folder } = await openDatabase(app, shop);
    const snapshot = view.getByRole('region', { name: 'Snapshot of data' });
    await expect(snapshot).toContainText('Give a place for a snapshot under Set up, outside the project');
    await expect(snapshot.getByRole('note')).toContainText(
      'The tests of this project erase data (tests/conftest.py: drop_all()',
    );

    // A place inside the project is refused; one outside is kept.
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the migrations are run' });
    await setup.getByLabel('Where the snapshot is kept').fill(path.join(folder, 'data/shop.snapshot'));
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(view.getByRole('alert')).toContainText('keep it outside the project');
    const kept = path.join(mkdtempSync(path.join(os.tmpdir(), 'ae-snapshot-')), 'shop.sqlite');
    await setup.getByLabel('Where the snapshot is kept').fill(kept);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    await expect(snapshot.getByRole('heading')).toContainText('nothing is there yet');
    await expect(snapshot.getByRole('button', { name: 'Put it back' })).toBeDisabled();

    // The file of the task is the database on show already. Picking it again would read its tables
    // again, the page would move under the pointer, and the press below would land beside the button.
    await expect(view.getByLabel('Database', { exact: true })).toHaveValue('file:app.db');
    await expect(view.getByRole('region', { name: 'Tables' })).toContainText('orders');
    await snapshot.getByRole('button', { name: 'Take one from this database' }).click();
    await expect(snapshot.getByRole('status')).toContainText('Taken from app.db.');
    await expect(snapshot.getByRole('heading')).toContainText(/\d+ kB, taken/);
    expect(existsSync(kept)).toBe(true);

    // The database moves on: its rows are deleted.
    const query = view.getByRole('region', { name: 'Query' });
    await query.getByLabel('Allow changes').check();
    await query.getByLabel('A query in SQL').fill('delete from orders');
    await query.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(query.getByRole('region', { name: 'Rows' })).toContainText('Done. 2 rows changed.');

    // One press only asks; the second puts the snapshot back in place of everything.
    await snapshot.getByRole('button', { name: 'Put it back' }).click();
    const again = snapshot.getByRole('button', { name: 'Press again: it replaces everything' });
    await expect(again).toBeVisible();
    await again.click();
    await expect(snapshot.getByRole('status')).toContainText('The snapshot is in app.db.');
    const rows = execFileSync('sqlite3', [path.join(folder, 'app.db'), 'select count(*) from orders'], {
      encoding: 'utf8',
    });
    expect(rows.trim()).toBe('2');
    rmSync(path.dirname(kept), { recursive: true, force: true });
  });

  test('a project can say that its snapshot goes into the empty database of a task when the task is first started', async ({
    app,
    project,
  }) => {
    const shop = await project();
    shop.write('.env', 'DATABASE_URL=sqlite:///app.db\n');
    shop.write('.gitignore', 'app.db\n');
    shop.write('Procfile', 'web: exec sleep 60\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'A database and a service']);
    // The snapshot of the project: three orders, kept outside it.
    const kept = path.join(mkdtempSync(path.join(os.tmpdir(), 'ae-snapshot-')), 'shop.sqlite');
    execFileSync('sqlite3', [
      kept,
      "create table orders (id integer primary key, sku text); insert into orders (sku) values ('tea'), ('cup'), ('pot');",
    ]);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.showView('Preview');
    const view = app.page.getByRole('region', { name: 'Preview', exact: true });
    await view
      .getByRole('group', { name: 'What to preview on' })
      .getByRole('button', { name: 'Database', exact: true })
      .click();

    // Off until it is switched on, and the switch says what it does before it is ticked.
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the migrations are run' });
    await setup.getByLabel('Where the snapshot is kept').fill(kept);
    const onStart = setup.getByLabel('Put it into the empty database of a task when the task is first started');
    await expect(onStart).not.toBeChecked();
    await expect(setup.getByTitle(/Only into a database that has no tables/)).toBeVisible();
    await onStart.check();
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    expect(existsSync(path.join(folder, 'app.db'))).toBe(false);

    // The first start from Run puts it in, and then starts what was asked for.
    await app.showView('Code');
    await app.openBottom('Run');
    await app.bottom.getByRole('button', { name: 'Start all' }).click();
    await expect(app.service('web')).toContainText('running');
    const rows = () =>
      execFileSync('sqlite3', [path.join(folder, 'app.db'), 'select count(*) from orders'], {
        encoding: 'utf8',
      }).trim();
    expect(rows()).toBe('3');
    // The Database view says what was done, and the switch is still on when it is looked at again.
    await app.showView('Preview');
    await expect(view.getByRole('region', { name: 'Snapshot of data' }).locator('.db-filled')).toHaveText(
      /^It was put into app\.db when this task was first started, .+\.$/,
    );
    await view.getByRole('button', { name: 'Set up' }).click();
    await expect(onStart).toBeChecked();
    await app.showView('Code');

    // Once for a task: what the task does to its rows is not undone by another start.
    execFileSync('sqlite3', [path.join(folder, 'app.db'), 'delete from orders']);
    await app.bottom.getByRole('button', { name: 'Stop all' }).click();
    await expect(app.service('web')).toContainText('stopped');
    await app.bottom.getByRole('button', { name: 'Start all' }).click();
    await expect(app.service('web')).toContainText('running');
    expect(rows()).toBe('0');
    await app.bottom.getByRole('button', { name: 'Stop all' }).click();
    rmSync(path.dirname(kept), { recursive: true, force: true });
  });

  test('DB-10 DB-11 the catalogue of a real PostgreSQL is read, a mend goes into the query box, and the plan of a query is said in words', async ({
    app,
    project,
  }) => {
    // The questions are PostgreSQL's own to answer: without one to start there is nothing to show.
    const places = [...(process.env.PATH ?? '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin'];
    const bin = places.find((dir) => ['initdb', 'pg_ctl', 'psql'].every((name) => existsSync(path.join(dir, name))));
    test.skip(!bin, 'this computer has no initdb, pg_ctl and psql to start a PostgreSQL with');
    const data = mkdtempSync(path.join(os.tmpdir(), 'ae-pg-'));
    const port = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, '127.0.0.1', () => {
        const found = (probe.address() as { port: number }).port;
        probe.close(() => resolve(found));
      });
    });
    const pg = (name: string, args: string[]) => execFileSync(path.join(bin!, name), args, { stdio: 'pipe' });
    pg('initdb', ['-D', data, '-U', 'shop', '--auth=trust']);
    const options = `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off`;
    pg('pg_ctl', ['-D', data, '-l', path.join(data, 'log'), '-o', options, '-w', 'start']);
    try {
      const sql = (database: string, text: string) =>
        pg('psql', ['-h', '127.0.0.1', '-p', String(port), '-U', 'shop', '-d', database, '-X', '-q', '-c', text]);
      sql('postgres', 'create database shop');
      sql(
        'shop',
        `create table orders (id serial primary key, sku text not null, status text not null, made_at timestamptz default now());
         create table lines (id serial primary key, order_id integer not null references orders(id), n integer);
         create index ix_orders_sku on orders (sku);
         create index ix_orders_sku_again on orders (sku);
         insert into orders (sku, status) select 'sku-' || (g % 100), case when g % 2 = 0 then 'open' else 'done' end from generate_series(1, 40000) g;
         insert into lines (order_id, n) select 1 + (g % 40000), g % 5 from generate_series(1, 60000) g;
         analyze;`,
      );
      // The core is given the client of this computer, as a developer's own PATH would give it.
      for (const name of ['psql', 'pg_dump', 'pg_restore'])
        if (existsSync(path.join(bin!, name))) symlinkSync(path.join(bin!, name), path.join(app.core.toolsDir, name));

      const shop = await project();
      // No database in Docker here: the one the environment names is the task's.
      shop.git(['rm', '-q', 'compose.yaml']);
      shop.write('.env', `DATABASE_URL=postgresql://shop@127.0.0.1:${port}/shop\n`);
      shop.git(['add', '-f', '.env']);
      shop.git(['commit', '-q', '-m', 'A database of this computer']);
      await app.openHome();
      await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
      await app.showView('Preview');
      const view = app.page.getByRole('region', { name: 'Preview', exact: true });
      await view
        .getByRole('group', { name: 'What to preview on' })
        .getByRole('button', { name: 'Database', exact: true })
        .click();

      const catalogue = view.getByRole('region', { name: 'What the catalogue says' });
      await catalogue.getByRole('button', { name: 'Look at the catalogue' }).click();
      await expect(catalogue.getByRole('heading')).toContainText('2 to mend, 2 to know');
      const shown = catalogue.getByRole('list', { name: 'What the catalogue shows' }).getByRole('listitem');
      await expect(shown.nth(0)).toContainText(
        'lines.order_id points at orders and has no index: a delete in orders, or a join from it, reads all of lines (about 60,000 rows)',
      );
      await expect(shown.nth(1)).toContainText('ix_orders_sku and ix_orders_sku_again on orders index the same thing');
      await expect(shown.nth(2)).toContainText('was not used here');
      await expect(catalogue.getByRole('table').locator('tbody tr').first()).toContainText(/lines\s*60,000/);

      // What would mend a finding goes into the query box, for the user to look at and run.
      await shown
        .nth(0)
        .getByRole('button', { name: 'Put it in the query: create index on lines (order_id);' })
        .click();
      const query = view.getByRole('region', { name: 'Query' });
      await expect(query.getByLabel('A query in SQL')).toHaveValue('create index on lines (order_id);');

      // A query as a trace gives it, without its values: planned, never run.
      await query.getByLabel('A query in SQL').fill('select * from orders where status = ? order by made_at');
      await query.getByRole('button', { name: 'Explain' }).click();
      const plan = query.getByRole('region', { name: 'The plan of the query' });
      await expect(plan).toContainText('The query came without its values, so this is the plan for any values.');
      await expect(plan.getByRole('list', { name: 'What the plan shows' })).toContainText(
        'All of orders is read (about 40,000 rows) to find the rows where (status = $1): no index serves that',
      );
      await expect(
        plan
          .getByRole('list', { name: /The steps of the plan/ })
          .getByRole('listitem')
          .first(),
      ).toContainText('Sort, by made_at');
      // Run for real, with its values: what came stands beside what was expected.
      await query.getByLabel('A query in SQL').fill("select count(*) from orders where status = 'open'");
      await query.getByLabel('Run it for real').check();
      await query.getByRole('button', { name: 'Explain' }).click();
      await expect(plan).toContainText('The query was run for real');
      await expect(plan).toContainText(/expected \d+ rows, got \d+/);
    } finally {
      try {
        pg('pg_ctl', ['-D', data, '-m', 'immediate', 'stop']);
      } catch {
        // It was never started, or is gone already.
      }
      rmSync(data, { recursive: true, force: true });
    }
  });
});
