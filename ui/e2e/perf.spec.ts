import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, unique, writeIn, type App, type Project } from './support/fixtures';

/**
 * The "build" of the test project: it writes a page and a script whose length is the number in
 * `size.txt`, and names the script after what is in it, as a real build does. A file called
 * `charts.js` becomes a second script.
 */
const BUILD = `import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
if (existsSync('fail.txt')) {
  console.log("src/orders/OrderRow.tsx:42:26 - error TS2339: Property 'toFixed' does not exist on type 'string'.");
  console.log('');
  console.log('Found 1 error in src/orders/OrderRow.tsx:42');
  process.exit(2);
}
const lines = Number(readFileSync('size.txt', 'utf8'));
let script = '';
for (let i = 0; i < lines; i += 1) script += 'export const n' + i + ' = "' + createHash('sha1').update(String(i)).digest('hex') + '";\\n';
const mark = createHash('sha1').update(script).digest('hex').slice(0, 8);
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/assets', { recursive: true });
writeFileSync('dist/index.html', '<!doctype html><script type="module" src="/assets/index-' + mark + '.js"></script>\\n');
writeFileSync('dist/assets/index-' + mark + '.js', script);
if (existsSync('charts.js')) writeFileSync('dist/assets/charts-' + mark + '.js', readFileSync('charts.js'));
console.log('built ' + lines + ' lines');
`;

/** The "benchmark": a line the way Go prints one, with the number in `speed.txt`. */
const BENCH = `import { readFileSync } from 'node:fs';
console.log('goos: test');
console.log('BenchmarkParse-8   \\t 1000\\t ' + readFileSync('speed.txt', 'utf8').trim() + ' ns/op');
console.log('PASS');
`;

/** A shop that builds something and has a benchmark. */
async function shopThatBuilds(project: (options?: object) => Promise<Project>): Promise<Project> {
  const shop = await project({ scripts: { build: 'node build.mjs', bench: 'node bench.mjs' } });
  shop.write('build.mjs', BUILD);
  shop.write('bench.mjs', BENCH);
  shop.write('size.txt', '200\n');
  shop.write('speed.txt', '1000\n');
  shop.write('.gitignore', 'node_modules/\nignored.log\ndist/\n');
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'A build and a benchmark']);
  return shop;
}

const kinds = (app: App) =>
  app.page.getByRole('region', { name: 'Preview', exact: true }).getByRole('group', { name: 'What to preview on' });

/** A task with the Perf of the Preview on show. `change` is what the task did to its files before that. */
async function openPerf(app: App, shop: Project, change: (folder: string) => void = () => {}) {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
  const folder = await app.folderOf(taskId);
  change(folder);
  await app.showView('Preview');
  await kinds(app).getByRole('button', { name: 'Perf', exact: true }).click();
  return { view: app.page.getByRole('region', { name: 'Preview', exact: true }), folder, taskId };
}

test.describe('The size of a build and the speed of a benchmark, against the base', () => {
  test('PF-01 PF-02 the build is weighed on the task and on a copy of the base, and what the task added is seen', async ({
    app,
    core,
    project,
  }) => {
    const shop = await shopThatBuilds(project);
    const { view, folder, taskId } = await openPerf(app, shop, (folder) => {
      // The task makes the script longer and adds a second one. Neither is committed yet.
      writeIn(folder, 'size.txt', '300\n');
      writeIn(folder, 'charts.js', 'export const chart = () => "a chart of what was sold";\n'.repeat(40));
    });
    const build = view.getByRole('region', { name: 'The size of the build' });
    await expect(build).toContainText('npm run build');
    // Nothing is measured by looking.
    await expect(build).toContainText('Nothing was built yet.');
    await expect(view).toContainText('The base is the commit this branch left its base at');
    expect(existsSync(path.join(folder, 'dist'))).toBe(false);

    // The task is built where it stands; its numbers are there, and the base has none.
    await build.getByRole('button', { name: 'Build the task: the build' }).click();
    const table = build.getByRole('table');
    const row = (name: string) => table.getByRole('row', { name: new RegExp(`^${name}`) }).getByRole('cell');
    await expect(row('All of it')).toHaveText(['not built', /^\d+(\.\d)? KB$/, '']);
    await expect(build).toContainText(/The task: 3 files, [\d.]+ KB as they lie, built at \d\d:\d\d\./);
    // Each side says how it ended and what it weighs; what it printed is a press away.
    await expect(build).toContainText(
      /On the taskEnded wellran [\d.]+ m?s · built \d\d:\d\d · 3 files, [\d.]+ KB packed/,
    );
    await build.getByRole('button', { name: 'Show what it printed' }).click();
    await expect(build.getByLabel('What the task printed: the build')).toContainText('built 300 lines');
    await expect(build).toContainText('writes dist');

    // The base is built in a copy of the project as it was where the branch left it, outside the project.
    await build.getByRole('button', { name: 'Build the base: the build' }).click();
    await expect(row('All of it')).toHaveText([/^\d+(\.\d)? KB$/, /^\d+(\.\d)? KB$/, /^\+[\d.]+ KB \(\+\d+%\)$/]);
    await expect(row('Scripts').nth(2)).toHaveAttribute('data-tone', 'grew');
    // The page names the script by its mark, so it is not quite the same page: a byte or two.
    await expect(row('Pages')).toHaveText([/ B$/, / B$/, /^(the same|[+−]\d+ B \([+−][\d.]+%\))$/]);
    const copy = path.join(core.dataDir, 'perf', taskId, 'base');
    expect(readFileSync(path.join(copy, 'size.txt'), 'utf8')).toBe('200\n');
    expect(existsSync(path.join(copy, '.git'))).toBe(false);
    expect(readdirSync(path.join(copy, 'dist', 'assets'))).toHaveLength(1);
    expect(shop.git(['worktree', 'list']).trim().split('\n')).toHaveLength(2);

    // What differs most, by names without the mark a build puts into them.
    const changes = build.getByRole('list', { name: 'What differs most in the build' }).getByRole('listitem');
    // The largest difference comes first: the script that grew by half. The one the task added is
    // text said over and over, which packs to next to nothing.
    await expect(changes.first()).toContainText('assets/index-*.js');
    await expect(changes.filter({ hasText: 'assets/charts-*.js' })).toContainText('new');
    await expect(changes.filter({ hasText: 'assets/index-*.js' })).toContainText(/ → .*\+[\d.]+ KB \(\+\d+%\)/);

    // The whole comparison goes to the agent with the next message.
    await build.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(build).toContainText('It goes along with your next message.');
    const card = app.conversation.getByRole('region', { name: 'From the preview: the size of the build' });
    await expect(card).toContainText('The task against the commit this branch left its base at');
    await expect(card).toContainText('- assets/charts-*.js: not there before,');
  });

  test('PF-03 PF-04 a benchmark is run on both sides and called faster or slower; a project names a command of its own', async ({
    app,
    project,
  }) => {
    const shop = await shopThatBuilds(project);
    const { view } = await openPerf(app, shop, (folder) => writeIn(folder, 'speed.txt', '700\n'));
    const bench = view.getByRole('region', { name: 'The benchmark npm run bench' });
    await expect(bench).toContainText('No numbers yet.');

    await bench.getByRole('button', { name: 'Run the task: npm run bench' }).click();
    const row = bench
      .getByRole('table')
      .getByRole('row', { name: /^BenchmarkParse/ })
      .getByRole('cell');
    // The two sides as bars, each row to its own scale, and the change in large.
    await expect(row).toHaveText(['Basenot runTask700 ns', 'Newnot run on the base']);
    await bench.getByRole('button', { name: 'Run the base: npm run bench' }).click();
    await expect(row).toHaveText(['Base1.00 µsTask700 ns', '1.4× faster30% less time']);
    await expect(row.nth(0).getByRole('img')).toHaveAccessibleName('Base 1.00 µs, task 700 ns');
    await expect(row.nth(1)).toHaveAttribute('data-tone', 'good');
    await expect(bench).toContainText('less than a tenth of a difference is not called one');

    await bench.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: the benchmark npm run bench' });
    await expect(card).toContainText('- BenchmarkParse: 1.00 µs before, 700 ns now (30% less time)');

    // A command of the project's own is kept, and is one more thing to run.
    const own = view.getByRole('textbox', { name: "A benchmark command of the project's own" });
    await own.fill('echo "parse x 400 ops/sec ±1.00% (10 runs sampled)"; exit 2');
    await own.press('Enter');
    const second = view.getByRole('region', { name: /^The benchmark echo/ });
    await second.getByRole('button', { name: /^Run the task/ }).click();
    // It printed a number and then failed: both are said.
    await expect(
      second
        .getByRole('table')
        .getByRole('row', { name: /^parse/ })
        .getByRole('cell'),
    ).toHaveText(['Basenot runTask400 a second', 'Newnot run on the base']);
    await expect(second).toContainText('Ended with code 2');
  });

  test('PF-07 a build that fails and a benchmark that got slower are said first, each with its way out', async ({
    app,
    project,
  }) => {
    const shop = await shopThatBuilds(project);
    const { view } = await openPerf(app, shop, (folder) => {
      // On the task the build fails, naming a file of it; and the benchmark takes half as long again.
      writeIn(folder, 'fail.txt', 'yes\n');
      mkdirSync(path.join(folder, 'src/orders'), { recursive: true });
      writeIn(folder, 'src/orders/OrderRow.tsx', 'export const total = order.total.toFixed(2);\n'.repeat(50));
      writeIn(folder, 'speed.txt', '1500\n');
    });
    const build = view.getByRole('region', { name: 'The size of the build' });
    await build.getByRole('button', { name: 'Build the task: the build' }).click();
    await expect(build).toContainText('Ended with code 2');
    await expect(build).toContainText(/The last \d+ lines it printed/);
    await expect(build.getByLabel('What the task printed: the build')).toContainText(
      "Property 'toFixed' does not exist on type 'string'.",
    );
    await build.getByRole('button', { name: 'Build the base: the build' }).click();
    await expect(build).toContainText('On the baseEnded well');

    const bench = view.getByRole('region', { name: 'The benchmark npm run bench' });
    await bench.getByRole('button', { name: 'Run the task: npm run bench' }).click();
    await expect(bench.getByRole('table')).toContainText('1.50 µs');
    await bench.getByRole('button', { name: 'Run the base: npm run bench' }).click();
    const change = bench
      .getByRole('row', { name: /^BenchmarkParse/ })
      .getByRole('cell')
      .nth(1);
    await expect(change).toHaveText('1.5× slower50% more timeAsk agent to look');
    await expect(change).toHaveAttribute('data-tone', 'bad');
    // What is wrong, in one sentence over the view.
    await expect(view.locator('.perf-trouble')).toHaveText(
      '!The build fails on the task and BenchmarkParse takes 50% more time than on the base.',
    );

    // The slower one goes to the agent with the next message; the box is ready for what to ask.
    await change.getByRole('button', { name: 'Ask agent to look' }).click();
    await expect(app.messageBox).toBeFocused();
    await expect(
      app.conversation.getByRole('region', { name: 'From the preview: the benchmark npm run bench' }),
    ).toContainText('- BenchmarkParse: 1.00 µs before, 1.50 µs now (50% more time)');

    // The place the build names opens at its line.
    await build.getByRole('button', { name: 'src/orders/OrderRow.tsx:42:26' }).click();
    await expect(app.tab('OrderRow.tsx')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 42, column 26')).toBeVisible();

    // The build that fails goes to the agent of the task with what it printed.
    await app.showView('Preview');
    await kinds(app).getByRole('button', { name: 'Perf', exact: true }).click();
    await build.getByRole('button', { name: 'Ask agent to fix' }).click();
    await expect(build.getByRole('status')).toContainText('Asked. What it printed went along');
    await expect(app.messages.last()).toContainText(
      'The build (`npm run build`) fails in the folder of this task: it ended with code 2.',
    );
    await expect(app.messages.last()).toContainText('Found 1 error in src/orders/OrderRow.tsx:42');
  });

  test('PF-08 each run says how long it took, and one that failed opens all it printed in a terminal of the panel below', async ({
    app,
    project,
  }) => {
    const shop = await shopThatBuilds(project);
    const { view } = await openPerf(app, shop, (folder) => writeIn(folder, 'fail.txt', 'yes\n'));
    const build = view.getByRole('region', { name: 'The size of the build' });

    // How long each side ran is what the core measured, from the start of the command to its end.
    await build.getByRole('button', { name: 'Build the task: the build' }).click();
    await expect(build).toContainText(/On the taskEnded with code 2ran [\d.]+ m?s · started \d\d:\d\d/);
    await build.getByRole('button', { name: 'Build the base: the build' }).click();
    await expect(build).toContainText(/On the baseEnded wellran [\d.]+ m?s · started \d\d:\d\d/);
    await expect(build.getByRole('button', { name: /^Open the output in a terminal/ })).toHaveCount(1);
    await expect(build.getByRole('button', { name: 'Show all it printed' })).toHaveCount(0);

    // All that the failed side printed opens in a new terminal of the panel below, with a shell under it.
    await build.getByRole('button', { name: 'Open the output in a terminal: the task, the build' }).click();
    await expect(build.getByRole('status')).toContainText('All it printed is in a new terminal of the panel below');
    await expect(app.terminal).toContainText("Property 'toFixed' does not exist on type 'string'.");
    await expect(app.terminal).toContainText('Found 1 error in src/orders/OrderRow.tsx:42');
    await expect(app.terminal).toContainText('That is all it printed.');
    await app.runInTerminal('echo typed-$((6*7))');
    await expect(app.terminal).toContainText('typed-42');

    // A benchmark says the same of each run.
    const bench = view.getByRole('region', { name: 'The benchmark npm run bench' });
    await bench.getByRole('button', { name: 'Run the task: npm run bench' }).click();
    await expect(bench.locator('.perf-run summary')).toContainText(
      /^On the taskEnded wellran [\d.]+ m?s · started \d\d:\d\d/,
    );
  });

  test('PF-05 a project that builds nothing and measures nothing is not offered the view', async ({ app, project }) => {
    const plain = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    await app.showView('Preview');
    await expect(kinds(app).getByRole('button', { name: 'Infra', exact: true })).toBeVisible();
    await expect(kinds(app).getByRole('button', { name: 'Perf', exact: true })).toHaveCount(0);
  });
});
