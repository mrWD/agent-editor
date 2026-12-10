import AxeBuilder from '@axe-core/playwright';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, test, unique, writeIn, type App, type Project } from './support/fixtures';

const METRICS = '{ "eval": { "accuracy": 0.9, "loss": 0.3 }, "epochs": 3, "rows": 100 }\n';
const PREDICTIONS = 'id,label,score\n1,cat,0.9\n2,dog,0.4\n3,cat,\n';

/** A shop that keeps the numbers of its model and a table of what it predicted in its repository. */
function withResults(shop: Project) {
  shop.write('metrics.json', METRICS);
  shop.write('results/baseline.yaml', 'f1: 0.5\nlatency: 120\n');
  shop.write('data/predictions.csv', PREDICTIONS);
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'Results']);
}

const kinds = (app: App) =>
  app.page.getByRole('region', { name: 'Preview', exact: true }).getByRole('group', { name: 'What to preview on' });

/** A task with the Metrics of the Preview on show. `change` is what the task did to its files before that. */
async function openMetrics(app: App, shop: Project, change: (folder: string) => void = () => {}) {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
  const folder = await app.folderOf(taskId);
  change(folder);
  await app.showView('Preview');
  await kinds(app).getByRole('button', { name: 'Metrics', exact: true }).click();
  return { view: app.page.getByRole('region', { name: 'Preview', exact: true }), folder };
}

test.describe('The numbers and the tables a task changes, beside those of the base', () => {
  test('MT-01 MT-02 the metrics a task changed stand beside those of the base, each with which way it went', async ({
    app,
    project,
    browserName,
  }) => {
    const shop = await project();
    withResults(shop);
    const { view } = await openMetrics(app, shop, (folder) => {
      // A run of the task wrote other numbers and a file of its own. None of it is committed.
      writeIn(
        folder,
        'metrics.json',
        '{ "eval": { "accuracy": 0.93, "loss": 0.35 }, "epochs": 3, "rows": 120, "val": { "f1": 0.6 } }\n',
      );
      writeIn(folder, 'results/tuned.yaml', 'f1: 0.58\n');
    });
    const metrics = view.getByRole('region', { name: 'Metrics' });
    const files = metrics.locator('.metrics-list > li');
    // The files the task touched come first; the one it left alone says only that nothing differs.
    await expect(files).toHaveCount(3);
    await expect(files.nth(0)).toContainText('metrics.jsonchanged by this task');
    await expect(files.nth(1)).toContainText('results/tuned.yamlwritten by this task');
    await expect(files.nth(2)).toContainText('results/baseline.yaml');
    await expect(files.nth(2)).toContainText('Its 2 numbers are the same as in the base.');
    await expect(files.nth(2).getByRole('table')).toHaveCount(0);

    const row = (name: string) =>
      files
        .nth(0)
        .getByRole('row', { name: new RegExp(`^${name}`) })
        .getByRole('cell');
    await expect(row('eval\\.accuracy')).toHaveText(['0.9', '0.93', '+0.03 (+3.3%) better']);
    await expect(row('eval\\.accuracy').nth(2)).toHaveAttribute('data-tone', 'better');
    await expect(row('eval\\.loss')).toHaveText(['0.3', '0.35', '+0.05 (+17%) worse']);
    await expect(row('eval\\.loss').nth(2)).toHaveAttribute('data-tone', 'worse');
    // A name that does not say which way is good gets no verdict, and a new number has nothing to stand beside.
    await expect(row('rows')).toHaveText(['100', '120', '+20 (+20%)']);
    await expect(row('val\\.f1')).toHaveText(['', '0.6', '']);
    await expect(files.nth(0)).toContainText('1 more number is the same.');
    await expect(files.nth(1).getByRole('row', { name: /^f1/ }).getByRole('cell')).toHaveText(['', '0.58', '']);

    // The view passes the rules people who use a screen reader depend on. (The markup is the same in every engine.)
    if (browserName === 'chromium') {
      const found = await new AxeBuilder({ page: app.page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .exclude('.xterm')
        .exclude('.cm-editor')
        .analyze();
      expect(
        found.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        ),
      ).toEqual([]);
    }

    await files.nth(0).getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(files.nth(0)).toContainText('It goes along with your next message.');
    const card = app.conversation.getByRole('region', { name: 'From the preview: the numbers in metrics.json' });
    await expect(card).toContainText('- eval.accuracy: 0.9 before, 0.93 now (+0.03 (+3.3%), better)');
    await expect(card).toContainText('judged by the name of a number alone');
  });

  test('MT-03 MT-04 a table the task changed is shown with its shape, what its columns hold on both sides, and its first rows', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withResults(shop);
    const { view } = await openMetrics(app, shop, (folder) => {
      writeIn(
        folder,
        'data/predictions.csv',
        'id,label,score,model\n1,cat,0.9,small\n2,dog,0.6,small\n3,cat,0.8,small\n4,bird,0.7,small\n',
      );
      mkdirSync(path.join(folder, 'out'));
      writeIn(folder, 'out/rows.jsonl', '{"id": 1, "ok": true}\n{"id": 2, "ok": false}\n');
    });
    const tables = view.getByRole('region', { name: 'Tables' });
    const table = tables.locator('.metrics-list > li').filter({ hasText: 'data/predictions.csv' });
    await expect(table).toContainText('changed by this task');
    await expect(table).toContainText('3 rows, 3 columns in the base, 4 rows, 4 columns now');

    const columns = table.getByRole('table', { name: /^What the columns/ });
    const column = (name: string) => columns.getByRole('row', { name: new RegExp(`^${name}`) }).getByRole('cell');
    await expect(column('score')).toHaveText(['0.4 to 0.9, mean 0.65, 1 empty', '0.6 to 0.9, mean 0.75']);
    await expect(column('label')).toHaveText(['2 different values', '3 different values']);
    await expect(column('model')).toHaveText(['', '1 value']);
    await expect(columns.getByRole('row', { name: /^model/ })).toContainText('new');

    // Its first rows are folded away until asked for.
    await table.getByText('Its first 4 rows, as the task left them').click();
    const head = table.getByRole('table', { name: /^The first rows/ });
    await expect(head.getByRole('columnheader')).toHaveText(['id', 'label', 'score', 'model']);
    await expect(head.getByRole('row').nth(4).getByRole('cell')).toHaveText(['4', 'bird', '0.7', 'small']);

    // A table the task wrote has no base to stand beside.
    const written = tables.locator('.metrics-list > li').filter({ hasText: 'out/rows.jsonl' });
    await expect(written).toContainText('written by this task');
    await expect(written.locator('.db-file')).toHaveText('out/rows.jsonlwritten by this task2 rows, 2 columns now');

    await table.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: the table data/predictions.csv' });
    await expect(card).toContainText('Before: 3 rows, 3 columns.');
    await expect(card).toContainText('- model is new: 1 value');
  });

  test('MT-06 MT-07 the command that writes the numbers is run on the task and on a copy of the base, and numbers git does not keep get their "before"', async ({
    app,
    core,
    project,
  }) => {
    // The "model" is a number in a file; the "evaluation" writes it into a folder git is told to ignore.
    const shop = await project({ scripts: { eval: 'node eval.mjs' } });
    shop.write(
      'eval.mjs',
      [
        "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
        "mkdirSync('out', { recursive: true });",
        "const accuracy = Number(readFileSync('model.txt', 'utf8'));",
        "writeFileSync('out/metrics.json', JSON.stringify({ accuracy, rows: 100 }));",
        "console.log('evaluated at ' + accuracy);",
        '',
      ].join('\n'),
    );
    shop.write('model.txt', '0.9\n');
    shop.write('.gitignore', 'node_modules/\nignored.log\nout/\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'An evaluation']);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    writeIn(folder, 'model.txt', '0.93\n');
    await app.showView('Preview');
    // The project has a command that writes numbers, so there is something to look at before any number is there.
    await kinds(app).getByRole('button', { name: 'Metrics', exact: true }).click();
    const view = app.page.getByRole('region', { name: 'Preview', exact: true });
    const run = view.getByRole('region', { name: 'The command that writes the numbers' });
    await expect(run).toContainText('Found in the project: the script eval of package.json.');
    await expect(run).toContainText('It runs npm run eval when you press a button');
    const metrics = view.getByRole('region', { name: 'Metrics' });
    await expect(metrics).toContainText('No file of metrics was found');

    // On the task: its numbers are there, with nothing to stand beside.
    await run.getByRole('button', { name: 'Run on the task' }).click();
    const file = metrics.locator('.metrics-list > li').filter({ hasText: 'out/metrics.json' });
    const row = (name: string) => file.getByRole('row', { name: new RegExp(`^${name}`) }).getByRole('cell');
    await expect(row('accuracy')).toHaveText(['', '0.93', '']);
    await expect(run).toContainText(/On the task: ran at \d\d:\d\d and ended well/);
    await expect(view).toContainText(
      'has no base to stand beside until the command that writes it has run on the base',
    );

    // On the base: the same command in a copy of the project as it was, and its numbers are the "before".
    await run.getByRole('button', { name: 'Run on the base' }).click();
    await expect(row('accuracy')).toHaveText(['0.9', '0.93', '+0.03 (+3.3%) better']);
    await expect(file).toContainText('1 more number is the same.');
    await expect(view).toContainText('The numbers of the base are those the command wrote when it ran on the base');
    const copy = path.join(core.dataDir, 'perf', taskId, 'base');
    expect(readFileSync(path.join(copy, 'model.txt'), 'utf8')).toBe('0.9\n');
    expect(JSON.parse(readFileSync(path.join(copy, 'out', 'metrics.json'), 'utf8'))).toEqual({
      accuracy: 0.9,
      rows: 100,
    });

    // What it printed is a press away, and the numbers go to the agent saying where the "before" is from.
    await run.getByText(/^On the base: ran at/).click();
    await expect(run.getByLabel('What the command printed on the base')).toContainText('evaluated at 0.9');
    await file.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: the numbers in out/metrics.json' });
    await expect(card).toContainText(
      'Those of the base are what the command that writes them wrote when it ran on a copy of the base.',
    );
    await expect(card).toContainText('- accuracy: 0.9 before, 0.93 now (+0.03 (+3.3%), better)');

    // A command of the project's own takes the place of the one that was found.
    const named = run.getByRole('textbox', { name: 'The command that writes the numbers' });
    await named.fill('node eval.mjs');
    await named.press('Enter');
    await expect(run).toContainText('The command this project names for it.');
    await expect(run).toContainText('It runs node eval.mjs when you press a button');
  });

  test('MT-05 a project with no numbers is offered the view once the task writes a table, and a removed file of metrics says what it held', async ({
    app,
    project,
  }) => {
    const plain = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    await app.showView('Preview');
    await expect(kinds(app).getByRole('button', { name: 'Infra', exact: true })).toBeVisible();
    await expect(kinds(app).getByRole('button', { name: 'Metrics', exact: true })).toHaveCount(0);

    const shop = await project();
    withResults(shop);
    const { view } = await openMetrics(app, shop, (folder) => rmSync(path.join(folder, 'metrics.json')));
    const gone = view.getByRole('region', { name: 'Metrics' }).locator('.metrics-list > li').first();
    await expect(gone).toContainText('metrics.jsonremoved by this task');
    await expect(gone.getByRole('row', { name: /^eval\.accuracy/ }).getByRole('cell')).toHaveText(['0.9', '', '']);
    await expect(view.getByRole('region', { name: 'Tables' })).toContainText('The task wrote or changed no table');
  });
});
