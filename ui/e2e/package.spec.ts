import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, unique, writeIn, type App, type Project } from './support/fixtures';

const INDEX = [
  'export function total(list: number[]): number {',
  '  return list.length;',
  '}',
  '',
  'export function legacy(): void {}',
  '',
  'export const limit = 5;',
  '',
  'export interface Order {',
  '  id: number;',
  '}',
  '',
  'function helper() {}',
  '',
].join('\n');

const README = [
  '# Shop',
  '',
  '## Use',
  '',
  '```sh',
  'echo "orders: $(cat orders.txt)"',
  '```',
  '',
  '## Clean up',
  '',
  '```console',
  '$ rm -rf scratch',
  '$ echo cleaned',
  'cleaned',
  '```',
  '',
].join('\n');

/** A shop that is a small library with a README that shows how to use it. */
function asPackage(shop: Project) {
  shop.write('lib/index.ts', INDEX);
  shop.write('README.md', README);
  shop.write('orders.txt', '3\n');
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'A library']);
}

const kinds = (app: App) =>
  app.page.getByRole('region', { name: 'Preview', exact: true }).getByRole('group', { name: 'What to preview on' });

/** A task with the Package of the Preview on show. `change` is what the task did to its files before that. */
async function openPackage(app: App, shop: Project, change: (folder: string) => void = () => {}) {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
  const folder = await app.folderOf(taskId);
  change(folder);
  await app.showView('Preview');
  await kinds(app).getByRole('button', { name: 'Package', exact: true }).click();
  return { view: app.page.getByRole('region', { name: 'Preview', exact: true }), folder };
}

test.describe('A package: what it hands out, and the examples of its README', () => {
  test('PK-01 PK-02 what the task changed in what the code hands out is told by what it does to those who use it', async ({
    app,
    project,
  }) => {
    const shop = await project();
    asPackage(shop);
    const { view } = await openPackage(app, shop, (folder) => {
      // One function goes, another takes one more thing, a type changes, the constant moves to a file of
      // its own, a function is new; and what is handed out to nobody gets another body.
      writeIn(
        folder,
        'lib/index.ts',
        INDEX.replace('export function legacy(): void {}\n\n', '')
          .replace('total(list: number[])', 'total(list: number[], tax = 0)')
          .replace('export const limit = 5;\n\n', '')
          .replace('id: number;', 'id: string;')
          .replace(
            'function helper() {}',
            'function helper() { return 1; }\nexport function count(): number {\n  return 0;\n}',
          ),
      );
      writeIn(folder, 'lib/limits.ts', 'export const limit = 5;\n');
      writeIn(folder, 'lib/index.test.ts', 'export function onlyForTests() {}\n');
    });
    const surface = view.getByRole('region', { name: 'What the task changes in what the code hands out' });
    await expect(surface.getByRole('heading', { level: 2 })).toHaveText('What users get');
    await expect(surface).toContainText('2 files the task touched were read; tests and examples are left out.');
    await expect(surface.locator('.package-counts')).toHaveText('1 breaks users3 worth a look1 new');

    // What breaks comes first, then what deserves a look, then what is new.
    const rows = surface.getByRole('list', { name: 'What changed in what the code hands out' }).getByRole('listitem');
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(0)).toHaveText(
      /^−legacy\(\)Breaks usersfunction, was taken awaybaseexport function legacy\(\): voidtaskNot there: code that uses it stops workinglib\/index\.ts:5where it was, on the base$/,
    );
    // What was taken away is nowhere to go to; the rest is one press from where it is now.
    await expect(rows.nth(0).getByRole('button')).toHaveCount(0);
    const careful = rows.filter({ hasText: 'Worth a look' });
    await expect(careful).toHaveCount(3);
    await expect(careful.filter({ hasText: /^~limit/ })).toContainText('const, moved to lib/limits.ts');
    await expect(careful.filter({ hasText: /^~limit/ }).getByRole('button', { name: 'lib/limits.ts:1' })).toBeVisible();
    const total = careful.filter({ hasText: /^~total/ });
    await expect(total).toContainText('function, takes or gives something else');
    await expect(total.locator('.package-sign')).toHaveText([
      'export function total(list: number[]): number',
      'export function total(list: number[], tax = 0): number',
    ]);
    await expect(careful.filter({ hasText: /^~Order/ })).toContainText('export interface Order { id: string; }');
    const fresh = rows.filter({ hasText: 'New' });
    await expect(fresh).toHaveText([
      /^\+count\(\)Newfunction, is newbaseNot theretaskexport function count\(\): numberlib\/index\.ts:10$/,
    ]);
    // The helper and the test are handed out to nobody.
    await expect(surface).not.toContainText('helper');
    await expect(surface).not.toContainText('onlyForTests');

    await surface.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(surface).toContainText('It goes along with your next message.');
    const card = app.conversation.getByRole('region', {
      name: 'From the preview: what this task changes in what the code hands out',
    });
    await expect(card).toContainText('- lib/index.ts: function legacy was taken away');
    await expect(card).toContainText('now:    export function total(list: number[], tax = 0): number');
    await expect(card).toContainText('1 of these breaks the code that uses it.');

    // A name opens where it is defined.
    await fresh.getByRole('button', { name: 'count()' }).click();
    await expect(app.tab('index.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 10, column 1')).toBeVisible();
  });

  test('PK-03 PK-04 an example of the README runs as a reader would run it, and one that removes files is asked for twice', async ({
    app,
    project,
  }) => {
    const shop = await project();
    asPackage(shop);
    const { view, folder } = await openPackage(app, shop, (folder) => {
      writeIn(folder, 'orders.txt', '7\n');
      mkdirSync(path.join(folder, 'scratch'));
      writeIn(folder, 'scratch/left.txt', 'left over\n');
      writeIn(folder, 'README.md', `${README}\n## Check\n\n\`\`\`sh\necho checking; exit 3\n\`\`\`\n`);
    });
    const examples = view.getByRole('region', { name: 'The examples of the README' });
    const rows = examples.getByRole('listitem');
    await expect(rows).toHaveCount(3);
    // The one the task wrote says so; of a block that shows what a command prints, only the commands are kept.
    await expect(rows.nth(2)).toContainText('written by this task');
    await expect(rows.nth(0)).not.toContainText('written by this task');
    await expect(rows.nth(1).getByLabel(/^The commands of the example/)).toHaveText('rm -rf scratch\necho cleaned');

    // It runs at the top of the task's folder, on the files as the task left them.
    await rows
      .nth(0)
      .getByRole('button', { name: /^Run: echo/ })
      .click();
    const ran = rows.nth(0).getByRole('region', { name: /^The run of echo/ });
    await expect(rows.nth(0)).toContainText('Ended well');
    await expect(ran.getByLabel(/printed$/)).toHaveText('orders: 7');

    // One that removes files is not run by one press.
    await expect(rows.nth(1)).toContainText('It removes files. It runs only when you ask for it twice.');
    await rows.nth(1).getByRole('button', { name: 'Run: rm -rf scratch' }).click();
    const sure = rows.nth(1).getByRole('button', { name: 'Run it all the same: rm -rf scratch' });
    await expect(sure).toBeVisible();
    expect(existsSync(path.join(folder, 'scratch', 'left.txt'))).toBe(true);
    await sure.click();
    await expect(
      rows
        .nth(1)
        .getByRole('region', { name: /^The run of rm/ })
        .getByLabel(/printed$/),
    ).toHaveText('cleaned');
    expect(existsSync(path.join(folder, 'scratch'))).toBe(false);

    // One that fails says how it ended, and goes to the agent with what it printed.
    await rows
      .nth(2)
      .getByRole('button', { name: /^Run: echo checking/ })
      .click();
    const failed = rows.nth(2).getByRole('region', { name: /^The run of echo checking/ });
    await expect(rows.nth(2)).toContainText('Ended with code 3');
    await failed.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: the example echo checking; exit 3' });
    await expect(card).toContainText('An example of README.md, under "Check"');
    await expect(card).toContainText('It ended with code 3.');
    await expect(card).toContainText('checking');
  });

  test('PK-07 the package is named with its version, and its files, its names and a failed example are one press away', async ({
    app,
    project,
  }) => {
    const shop = await project();
    asPackage(shop);
    shop.write('package.json', JSON.stringify({ name: 'shop-client', version: '1.4.2' }, null, 2) + '\n');
    shop.write('CHANGELOG.md', '# Changelog\n\n## 1.4.2\n\n- Totals.\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Its manifest and its changelog']);
    const { view } = await openPackage(app, shop, (folder) => {
      writeIn(folder, 'lib/index.ts', INDEX.replace('export function legacy(): void {}\n\n', ''));
      writeIn(folder, 'README.md', `${README}\n## Check\n\n\`\`\`sh\necho checking; exit 3\n\`\`\`\n`);
    });

    // What the package is, and its files.
    const bar = view.getByRole('navigation', { name: 'The files of the package' });
    await expect(bar).toContainText('shop-client 1.4.2 · npm package');
    await bar.getByRole('button', { name: 'Open package.json' }).click();
    await expect(app.tab('package.json')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 3, column 1')).toBeVisible();
    await app.showView('Preview');
    await bar.getByRole('button', { name: 'Open CHANGELOG.md' }).click();
    await expect(app.tab('CHANGELOG.md')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 3, column 1')).toBeVisible();
    await app.showView('Preview');

    // Before it goes out: it takes something away, so the first number goes up, and the changelog says nothing yet.
    const out = view.getByRole('region', { name: 'Before it goes out' });
    await expect(out).toContainText(
      'It takes something away from its users, so the next version is 2.0.0, not 1.4.3. CHANGELOG.md has nothing from this task yet.',
    );

    // A failed example says where it is in the README, and the agent is asked to make it work again.
    const examples = view.getByRole('region', { name: 'The examples of the README' });
    const check = examples.getByRole('listitem').filter({ hasText: 'echo checking' });
    await check.getByRole('button', { name: /^Run: echo checking/ }).click();
    await expect(check).toContainText('Ended with code 3');
    await expect(check.getByRole('button', { name: 'README.md:20' })).toBeVisible();
    await check.getByRole('button', { name: 'Ask agent to fix it' }).click();
    await expect(check.getByRole('status')).toHaveText('Asked. The answer comes in the conversation.');
    await expect(app.conversation).toContainText('Make the example work again');
    await check.getByRole('button', { name: 'README.md:20' }).click();
    await expect(app.tab('README.md')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 20, column 1')).toBeVisible();
  });

  test('PK-08 what goes into the package and its use in a fresh project are run, every example runs in turn, and the agent is asked for the version and the changelog', async ({
    app,
    project,
  }) => {
    const shop = await project();
    asPackage(shop);
    // What its users load: a plain file of CommonJS, so that nothing has to be built first.
    shop.write('lib/main.js', 'exports.total = (list) => list.length;\nexports.limit = 5;\n');
    shop.write(
      'package.json',
      JSON.stringify({ name: 'shop-client', version: '1.4.2', main: 'lib/main.js', files: ['lib'] }, null, 2) + '\n',
    );
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Its manifest']);
    const { view } = await openPackage(app, shop, (folder) => {
      writeIn(
        folder,
        'lib/index.ts',
        INDEX.replace('function helper() {}', 'export function count(): number {\n  return 0;\n}'),
      );
      writeIn(folder, 'README.md', `${README}\n## Check\n\n\`\`\`sh\necho checking; exit 3\n\`\`\`\n`);
    });

    // Every example that needs no second press, one after another; the one that removes files is left alone.
    const examples = view.getByRole('region', { name: 'The examples of the README' });
    await expect(examples.locator('.package-counts')).toHaveText('3 not run');
    await examples.getByRole('button', { name: 'Run all' }).click();
    await expect(examples.locator('.package-counts')).toHaveText('1 failed1 ended well1 not run', { timeout: 30_000 });
    await expect(examples.getByRole('listitem').filter({ hasText: 'rm -rf scratch' })).toContainText('Not run');

    // What goes into the package, as npm packs it: nothing is published.
    const out = view.getByRole('region', { name: 'Before it goes out' });
    await expect(out).toContainText('It adds to what its users get, so the next version is 1.5.0, not 1.4.3.');
    await out.getByRole('button', { name: 'See what goes in the package' }).click();
    const packed = out.getByRole('region', { name: 'The run of See what goes in the package' });
    await expect(out.locator('.package-command').first()).toContainText('Ended well', { timeout: 60_000 });
    await expect(packed.getByLabel(/printed$/)).toContainText('lib/main.js');

    // Packed, installed into a project of its own and loaded there, as its users load it.
    await out.getByRole('button', { name: 'Try it in a fresh project' }).click();
    const tried = out.getByRole('region', { name: 'The run of Try it in a fresh project' });
    await expect(out.locator('.package-command').nth(1)).toContainText('Ended well', { timeout: 120_000 });
    await expect(tried.getByLabel(/printed$/)).toContainText('It loads, and hands out: total, limit');

    // The agent is asked to raise the version and write the changelog, with what the task changes for the users.
    await out.getByRole('button', { name: 'Ask agent to raise it to 1.5.0 and write the changelog' }).click();
    await expect(out.getByRole('status')).toHaveText('Asked. The answer comes in the conversation.');
    await expect(app.conversation).toContainText(
      'Raise the version of shop-client in package.json from 1.4.2 to 1.5.0, and start a CHANGELOG.md',
    );
  });

  test('PK-05 a project with nothing to show is offered the view once the task changes what is handed out', async ({
    app,
    project,
  }) => {
    const plain = await project();
    plain.write('lib/total.ts', 'export function total(): number {\n  return 0;\n}\n');
    plain.git(['add', '.']);
    plain.git(['commit', '-q', '-m', 'A function']);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    const folder = await app.folderOf(taskId);
    await app.showView('Preview');
    await expect(kinds(app).getByRole('button', { name: 'Infra', exact: true })).toBeVisible();
    await expect(kinds(app).getByRole('button', { name: 'Package', exact: true })).toHaveCount(0);

    writeIn(folder, 'lib/total.ts', 'export function total(tax: number): number {\n  return tax;\n}\n');
    await app.showView('Code');
    await app.showView('Preview');
    await kinds(app).getByRole('button', { name: 'Package', exact: true }).click();
    const view = app.page.getByRole('region', { name: 'Preview', exact: true });
    const rows = view.getByRole('list', { name: 'What changed in what the code hands out' }).getByRole('listitem');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('Worth a look');
    await expect(view.getByRole('region', { name: 'The examples of the README' })).toContainText(
      'The README has no block of commands',
    );
  });
});
