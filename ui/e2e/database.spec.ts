import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Locator } from '@playwright/test';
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

/** The left of the view: the migrations and the tables. */
const schemaOf = (view: Locator) => view.getByRole('complementary', { name: 'Schema' });
/** The tabs of the workbench: the query, and what is open beside it. */
const tabsOf = (view: Locator) => view.getByRole('navigation', { name: 'Open in the workbench' });

test.describe('The database of a task', () => {
  test('DB-01 DB-02 the migrations a task wrote are read step by step, and a trial runs them, takes them back and runs them again', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withMigrations(shop);
    const { view, folder } = await openDatabase(app, shop);

    // Every migration of the project is listed, the task's own first and marked.
    const migrations = schemaOf(view).getByRole('region', { name: 'Migrations' });
    await expect(migrations.getByRole('heading')).toHaveText('Migrations');
    await expect(migrations.locator('.db-tree-count')).toHaveText('SQL files · 2');
    await expect(migrations.getByRole('listitem')).toHaveText([
      /^0002_gifts\s*new, loses data or fails$/,
      /^0001_start$/,
    ]);

    // Opened, it is read from its text step by step, each step with its line; what loses data is marked and said why.
    await migrations.getByRole('button', { name: /^0002_gifts/ }).click();
    await expect(tabsOf(view).getByRole('button', { name: '0002_gifts', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const review = view.getByRole('region', { name: 'Migration 0002_gifts' });
    await expect(review).toContainText('migrations/0002_gifts.sql');
    const steps = review.locator('.db-step');
    await expect(steps.locator('.db-step-text')).toHaveText([
      'Creates table gifts',
      'Adds orders.count (integer not null default 1)',
      'Drops orders.note',
    ]);
    await expect(steps.nth(2)).toContainText('Cannot be undone');
    await expect(steps.nth(2)).toContainText('What it held is gone, and code that still reads it breaks.');
    await expect(steps.nth(2).getByRole('button', { name: 'Open the migration file at line 3' })).toBeVisible();
    await expect(review.getByRole('heading', { level: 2 })).toHaveText('Loses what it drops for good');

    // Plain files of SQL have no command of their own: until one is given there is nothing to try.
    await expect(review.getByRole('button', { name: 'Try up, down and up again' })).toHaveCount(0);
    await expect(review).toContainText('Give the command that runs the migrations under Set up to try them here.');
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the migrations are run' });
    await setup.getByLabel('Run the migrations').fill('sqlite3 app.db < migrations/0002_gifts.sql');
    await setup.getByLabel('Take them back').fill(`sqlite3 app.db "${BACK}"`);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);

    // A trial changes the database, so it is asked for twice.
    await review.getByRole('button', { name: 'Try up, down and up again' }).click();
    await expect(review.getByRole('status')).toContainText('Rows the migrations drop are lost.');
    await expect(review.getByRole('status')).toContainText('the tables are looked at in app.db');
    await review.getByRole('button', { name: 'Run the trial' }).click();
    // It opens in a tab of its own.
    const trial = view.getByRole('region', { name: 'The trial of the migrations' });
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

    await expect(schemaOf(view).getByRole('button', { name: /^Trial/ })).toHaveText(/clean both ways/);

    // A way back that fails stops the trial there, with what the command printed, and it can be shown to the agent.
    await view.getByRole('button', { name: 'Set up' }).click();
    await setup.getByLabel('Take them back').fill('sqlite3 app.db "drop table nowhere"');
    await setup.getByRole('button', { name: 'Save' }).click();
    await trial.getByRole('button', { name: 'Try again' }).click();
    await trial.getByRole('button', { name: 'Run the trial' }).click();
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

    const tables = schemaOf(view).getByRole('region', { name: 'Tables' });
    await expect(tables.getByRole('heading')).toHaveText('Tables');
    await expect(tables.locator('.db-tree-count')).toHaveText('1');
    const orders = tables.getByRole('button', { name: /^orders/ });
    await expect(orders).toContainText('3 columns');
    await expect(orders).toHaveAttribute('aria-expanded', 'false');
    await orders.click();
    await expect(tables.getByRole('list', { name: 'The columns of orders' }).getByRole('listitem')).toHaveText([
      /^id\s*integer\s*, may be empty$/,
      /^sku\s*text\s*, never empty$/,
      /^note\s*text\s*, may be empty$/,
    ]);
    await expect(tables.getByRole('listitem').filter({ hasText: /^sku/ })).toHaveAttribute('title', 'Never empty');

    // "Rows" writes the query for the table and runs it. Nothing is not an empty text.
    await tables.getByRole('button', { name: 'Look at the rows of orders' }).click();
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
    await expect(schemaOf(view).getByRole('region', { name: 'Tables' })).toContainText(
      'It is not running. Start it in Run.',
    );
    await expect(view.locator('.db-state')).toHaveText('PostgreSQL. It is not running. Start it in Run.');
    await expect(
      view.getByRole('region', { name: 'Query', exact: true }).getByRole('button', { name: 'Run', exact: true }),
    ).toBeDisabled();
    const migrations = schemaOf(view).getByRole('region', { name: 'Migrations' });
    await expect(migrations).toContainText('No migration tool was found in this project.');
    await expect(migrations.getByRole('listitem')).toHaveCount(0);
    // With nothing to run the migrations, there is no trial to open.
    await expect(schemaOf(view).getByRole('button', { name: /^Trial/ })).toHaveCount(0);
  });
  test("DB-14 every migration of the project is listed, the task's own first, and any of them opens in a tab of its own", async ({
    app,
    project,
  }) => {
    const shop = await project();
    withMigrations(shop);
    for (const [at, name] of ['0002_customers', '0003_refunds', '0004_coupons', '0005_lines'].entries())
      shop.write(`migrations/${name}.sql`, `create table ${name.slice(5)} (id integer primary key);\n-- ${at}\n`);
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'More migrations']);
    const { view } = await openDatabase(app, shop, { 'migrations/0006_gifts.sql': GIFTS });
    // 0002_gifts of the task's is written by openDatabase as well.
    const migrations = schemaOf(view).getByRole('region', { name: 'Migrations' });
    await expect(migrations.locator('.db-tree-count')).toHaveText('SQL files · 7');
    await expect(migrations.getByRole('listitem')).toHaveText([
      /^0002_gifts\s*new, loses data or fails$/,
      /^0006_gifts\s*new, loses data or fails$/,
      /^0005_lines$/,
      /^0004_coupons$/,
      /^0003_refunds$/,
      '2 more, all on main',
    ]);
    await migrations.getByRole('button', { name: '2 more, all on main' }).click();
    await expect(migrations.getByRole('listitem')).toHaveText([
      /^0002_gifts/,
      /^0006_gifts/,
      /^0005_lines$/,
      /^0004_coupons$/,
      /^0003_refunds$/,
      /^0002_customers$/,
      /^0001_start$/,
      'Fewer',
    ]);

    // The filter is over the migrations and the tables both.
    const filter = schemaOf(view).getByRole('searchbox', { name: 'Filter tables and migrations' });
    await filter.fill('custom');
    await expect(migrations.getByRole('listitem')).toHaveText([/^0002_customers$/]);
    await expect(schemaOf(view).getByRole('region', { name: 'Tables' }).getByRole('listitem')).toHaveCount(0);

    // One the task left alone is read when it is opened, and says what it comes after.
    await migrations.getByRole('button', { name: '0002_customers' }).click();
    const review = view.getByRole('region', { name: 'Migration 0002_customers' });
    await expect(review).toContainText('SQL files, comes after 0001_start');
    await expect(review.locator('.db-step-text')).toHaveText(['Creates table customers']);
    await expect(review.locator('.db-step-code')).toHaveText(['create table customers (id integer primary key)']);
    // Nothing to make safe, and the trial is the task's: neither is offered here.
    await expect(review.getByRole('button', { name: 'Ask agent to make it safe' })).toHaveCount(0);
    await expect(review.getByRole('heading', { level: 2 })).toHaveText('Nothing in it stops a table or loses data');

    // The task's own opens beside it; closing a tab shows the one before it, and the last one the query.
    await filter.fill('');
    await migrations.getByRole('button', { name: /^0006_gifts/ }).click();
    const tabs = tabsOf(view);
    // Each tab has its button and the one that closes it, which is named but shows a cross.
    await expect(tabs.getByRole('button')).toHaveText(['Query', '0002_customers', '', '0006_gifts', '']);
    await tabs.getByRole('button', { name: 'Close 0006_gifts' }).click();
    await expect(view.getByRole('region', { name: 'Migration 0002_customers' })).toBeVisible();
    await tabs.getByRole('button', { name: 'Close 0002_customers' }).click();
    await expect(view.getByRole('region', { name: 'Query', exact: true })).toBeVisible();
    await expect(tabs.getByRole('button')).toHaveText(['Query']);

    // The file opens at the line of a step.
    await migrations.getByRole('button', { name: /^0006_gifts/ }).click();
    await view
      .getByRole('region', { name: 'Migration 0006_gifts' })
      .getByRole('button', { name: 'Open the migration file at line 3' })
      .click();
    await expect(app.tab('0006_gifts.sql')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 3, column 1')).toBeVisible();
  });

  test('DB-09 DB-16 a step that stops its table while it runs is marked apart from one that loses data, and the agent is asked to make it safe', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withMigrations(shop);
    const { view } = await openDatabase(app, shop, {
      'migrations/0003_faster.sql':
        'create index ix_orders_sku on orders (sku);\ncreate index concurrently ix_orders_note on orders (note);\nalter table orders alter column sku type varchar(40);\n',
    });
    const migrations = schemaOf(view).getByRole('region', { name: 'Migrations' });
    await migrations.getByRole('button', { name: /^0003_faster/ }).click();
    const review = view.getByRole('region', { name: 'Migration 0003_faster' });
    // Of three steps one stops nobody, two stop the table, one of them rewrites it; nothing is lost.
    await expect(review.getByRole('list', { name: 'What its steps come to' }).getByRole('listitem')).toHaveText([
      /^\W?Safe\s*1 of 3: adds index ix_orders_note on orders$/,
      /^\W?Takes a lock\s*2 of 3: orders$/,
      /^\W?Rewrites the table\s*1 of 3: orders$/,
      /^\W?Cannot be undone\s*0 of 3$/,
    ]);
    await expect(review.getByRole('heading', { level: 2 })).toHaveText(
      'Stops orders while it runs and rewrites orders',
    );
    const steps = review.locator('.db-step');
    // The plain index stops writes; the one built concurrently stops nobody; the changed type does both.
    await expect(steps.filter({ hasText: 'ix_orders_sku' })).toContainText(
      'Nothing can write to the table until the index is built.',
    );
    await expect(steps.filter({ hasText: 'ix_orders_note' })).not.toContainText('Nothing can write');
    await expect(steps.filter({ hasText: 'Changes the type of' })).toContainText(
      'The table is rewritten, and nothing reads or writes it until that is done.',
    );
    // This database is not PostgreSQL: no lock is named by a mode of PostgreSQL's.
    await expect(review).not.toContainText('SHARE');

    // The review goes to the agent as it stands; asked to make it safe, the agent gets the file with it.
    await review.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(review.getByRole('status')).toHaveText('It goes along with your next message.');
    await expect(
      app.conversation.getByRole('region', { name: 'From the preview: the migration 0003_faster' }),
    ).toContainText('1. line 1: Adds index ix_orders_sku on orders');
    await review.getByRole('button', { name: 'Ask agent to make it safe' }).click();
    await expect(app.messageBox).toBeFocused();
    await expect(app.conversation.getByRole('list', { name: 'Goes with your message' })).toContainText(
      'migrations/0003_faster.sql',
    );
    await expect(
      app.conversation.getByRole('region', { name: 'From the preview: make 0003_faster safe' }),
    ).toContainText('Make migrations/0003_faster.sql safe to run on a database that is in use');
  });

  test('DB-17 the code of a long step wraps in its box: none of it is hidden under a scroll bar', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withMigrations(shop);
    const columns = Array.from({ length: 30 }, (_, at) => `note_${at} varchar(200) not null default ''`).join(', ');
    const { view } = await openDatabase(app, shop, {
      'migrations/0003_wide.sql': `create table order_notes (id integer primary key, ${columns});\n`,
    });
    await schemaOf(view)
      .getByRole('region', { name: 'Migrations' })
      .getByRole('button', { name: /^0003_wide/ })
      .click();
    const code = view.getByRole('region', { name: 'Migration 0003_wide' }).locator('.db-step-code');
    await expect(code).toContainText('note_8 varchar(200)');
    const box = await code.evaluate((pre) => ({
      sideways: pre.scrollWidth - pre.clientWidth,
      lines: Math.round(pre.clientHeight / 18),
    }));
    // Nothing runs off to the side, and the line is wrapped over several, not cut to one.
    expect(box.sideways).toBeLessThanOrEqual(0);
    expect(box.lines).toBeGreaterThan(2);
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
    await expect(schemaOf(view).getByRole('button', { name: /^Snapshot/ })).toHaveText(/no place given/);
    await schemaOf(view)
      .getByRole('button', { name: /^Snapshot/ })
      .click();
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
    await expect(schemaOf(view).getByRole('region', { name: 'Tables' })).toContainText('orders');
    await snapshot.getByRole('button', { name: 'Take one from this database' }).click();
    await expect(snapshot.getByRole('status')).toContainText('Taken from app.db.');
    await expect(snapshot.getByRole('heading')).toContainText(/\d+ kB, taken/);
    await expect(schemaOf(view).getByRole('button', { name: /^Snapshot/ })).toHaveText(/old · \d+ kB/);
    expect(existsSync(kept)).toBe(true);

    // The database moves on: its rows are deleted.
    await tabsOf(view).getByRole('button', { name: 'Query', exact: true }).click();
    const query = view.getByRole('region', { name: 'Query' });
    await query.getByLabel('Allow changes').check();
    await query.getByLabel('A query in SQL').fill('delete from orders');
    await query.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(query.getByRole('region', { name: 'Rows' })).toContainText('Done. 2 rows changed.');

    // One press only asks; the second puts the snapshot back in place of everything.
    await tabsOf(view).getByRole('button', { name: 'Snapshot', exact: true }).click();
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
    await schemaOf(view)
      .getByRole('button', { name: /^Snapshot/ })
      .click();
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

  test('DB-10 DB-11 DB-15 the catalogue of a real PostgreSQL is read, a mend goes into the query box, the plan of a query is said in words, and a migration is reviewed with the locks PostgreSQL takes', async ({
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
      const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
      // The task writes a migration of plain SQL: an index, a changed type and a new column on the orders.
      const folder = await app.folderOf(taskId);
      mkdirSync(path.join(folder, 'migrations'));
      writeIn(
        folder,
        'migrations/0002_month.sql',
        'create index ix_orders_made on orders (made_at);\nalter table orders alter column status type varchar(20);\nalter table orders add column note text;\n',
      );
      await app.showView('Preview');
      const view = app.page.getByRole('region', { name: 'Preview', exact: true });
      await view
        .getByRole('group', { name: 'What to preview on' })
        .getByRole('button', { name: 'Database', exact: true })
        .click();

      // The tables come with their size from the catalogue, the largest first in the catalogue itself.
      const tables = schemaOf(view).getByRole('region', { name: 'Tables' });
      await expect(tables.getByRole('button', { name: /^orders/ })).toContainText(/40 k · [\d.]+ (MB|kB)/);
      await expect(schemaOf(view).getByRole('button', { name: /^Catalogue/ })).toHaveText(/not asked yet/);
      await schemaOf(view)
        .getByRole('button', { name: /^Catalogue/ })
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
      await expect(schemaOf(view).getByRole('button', { name: /^Catalogue/ })).toHaveText(/2 to mend, 2 to know/);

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

      // DB-15: the task's migration, reviewed against this database: the lock PostgreSQL takes for each
      // statement, by its own name for it, and the size of the table from its catalogue.
      await expect(tables.getByRole('button', { name: /^orders/ }).getByRole('img')).toHaveAccessibleName(
        "Changed by this task's migrations",
      );
      await schemaOf(view)
        .getByRole('region', { name: 'Migrations' })
        .getByRole('button', { name: /^0002_month/ })
        .click();
      const review = view.getByRole('region', { name: 'Migration 0002_month' });
      await expect(review.getByRole('heading', { level: 2 })).toHaveText(
        'Stops reads and writes of orders (about 40 k rows) and rewrites orders',
      );
      await expect(review.getByTitle('From the catalogue of shop at 127.0.0.1 (DATABASE_URL)')).toHaveText(
        'Sizes from the catalogue',
      );
      await expect(review.getByRole('list', { name: 'What its steps come to' }).getByRole('listitem')).toHaveText([
        /^\W?Safe\s*1 of 3: adds orders\.note \(text\)$/,
        /^\W?Takes a lock\s*2 of 3: orders, about 40 k rows, [\d.]+ (MB|kB)$/,
        /^\W?Rewrites the table\s*1 of 3: orders, about 40 k rows, [\d.]+ (MB|kB)$/,
        /^\W?Cannot be undone\s*0 of 3$/,
      ]);
      const steps = review.locator('.db-step');
      await expect(steps.nth(0)).toContainText('SHARE on orders: reads go on, nothing can write');
      await expect(steps.nth(0)).toContainText(
        /While it builds the index over every row of orders \(about 40 k rows, [\d.]+ (MB|kB)\)/,
      );
      await expect(steps.nth(0)).toContainText('Without the lock: Build it CONCURRENTLY, outside a transaction');
      await expect(steps.nth(1)).toContainText('ACCESS EXCLUSIVE on orders: nothing can read or write it');
      await expect(steps.nth(1).locator('.db-chip')).toHaveText(['Takes a lock', 'Rewrites the table']);
      await expect(steps.nth(2)).toContainText('ACCESS EXCLUSIVE on orders: nothing can read or write it');
      await expect(steps.nth(2)).toContainText('A moment, once the queries running on it end');
      await expect(steps.nth(2).locator('.db-chip')).toHaveText(['Safe']);
      // Each step opens the file at its line.
      await steps.nth(1).getByRole('button', { name: 'Open the migration file at line 2' }).click();
      await expect(app.tab('0002_month.sql')).toHaveAttribute('aria-selected', 'true');
      await expect(app.page.getByText('Line 2, column 1')).toBeVisible();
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
