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
    await expect(surface).toContainText('2 files the task touched were read; tests and examples are left out.');

    // What breaks comes first, then what deserves a look, then what is new.
    await expect(surface.getByRole('heading', { level: 3 })).toHaveText([
      'Breaks the code that uses it',
      'Worth a look',
      'New',
    ]);
    const breaking = surface.getByRole('region', { name: 'Breaks the code that uses it' }).getByRole('listitem');
    await expect(breaking).toHaveText([
      /^legacyfunction, was taken awaylib\/index\.tsexport function legacy\(\): void$/,
    ]);
    const careful = surface.getByRole('region', { name: 'Worth a look' }).getByRole('listitem');
    await expect(careful).toHaveCount(3);
    await expect(careful.filter({ hasText: 'limit' })).toContainText('const, moved to lib/limits.ts');
    const total = careful.filter({ hasText: /^total/ });
    await expect(total).toContainText('function, takes or gives something else');
    await expect(total.locator('.package-sign')).toHaveText([
      'export function total(list: number[]): number',
      'export function total(list: number[], tax = 0): number',
    ]);
    await expect(careful.filter({ hasText: /^Order/ })).toContainText('export interface Order { id: string; }');
    const fresh = surface.getByRole('region', { name: 'New', exact: true }).getByRole('listitem');
    await expect(fresh).toHaveText([/^countfunction, is newlib\/index\.tsexport function count\(\): number$/]);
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
    await expect(ran).toContainText('Ended well');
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
    await expect(failed).toContainText('Ended with code 3');
    await failed.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: the example echo checking; exit 3' });
    await expect(card).toContainText('An example of README.md, under "Check"');
    await expect(card).toContainText('It ended with code 3.');
    await expect(card).toContainText('checking');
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
    await expect(view.getByRole('region', { name: 'Worth a look' }).getByRole('listitem')).toHaveCount(1);
    await expect(view.getByRole('region', { name: 'The examples of the README' })).toContainText(
      'The README has no block of commands',
    );
  });
});
