import AxeBuilder from '@axe-core/playwright';
import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  expect,
  test,
  unique,
  writePythonEnv,
  writeVitest,
  type App,
  type Project,
  type ProjectOptions,
} from './support/fixtures';

const FILE = 'tests/test_demo.py';

/** Three tests of pytest. The stand-in fails the one whose `assert` is marked `# fails`. */
const TESTS = [
  'from app.calc import add',
  '',
  '',
  'def test_demo():',
  '    assert add(1, 2) == 3',
  '',
  '',
  'def test_fails():',
  '    total = add(1, 2)',
  '    assert total == 4, "sums are off"  # fails',
  '',
  '',
  'def test_more():',
  '    assert add(2, 2) == 4',
  '',
].join('\n');

/** Tests of vitest, some in groups. The stand-in fails the one marked `// fails`. */
const JS_FILE = 'src/sum.test.ts';
const JS_TESTS = [
  "import { describe, expect, it, test } from 'vitest';",
  '',
  "test('adds', () => {",
  '  expect(1 + 2).toBe(3);',
  '});',
  '',
  "describe('sum', () => {",
  "  it('is commutative', () => {",
  '    expect(1 + 2).toBe(2 + 1);',
  '  });',
  '',
  "  describe('edge cases', () => {",
  "    it('is off by one', () => {",
  '      expect(1 + 2).toBe(4); // fails',
  '    });',
  '  });',
  '});',
  '',
].join('\n');

type Tests = {
  tests: { name: string; state: string; stale: boolean }[];
  failed: number;
  run: { state: string; commands: string[] } | null;
};

/**
 * A project of Python as the user's is: tests under `tests/`, pytest among what
 * `requirements.txt` installs, no `pyproject.toml`, and an environment in the project's folder
 * that is not in git, so the task's own copy has none.
 */
async function pythonProject(project: (options?: ProjectOptions) => Promise<Project>, text = TESTS): Promise<Project> {
  const shop = await project({ name: 'api' });
  shop.write('.gitignore', 'node_modules/\nignored.log\nvenv/\n');
  shop.write(FILE, text);
  shop.write('app/calc.py', 'def add(a, b):\n    return a + b\n');
  shop.write('requirements.txt', 'fastapi\npytest\n');
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'The tests']);
  writePythonEnv(shop.dir);
  return shop;
}

/** The mark beside a test in the code, by what it says. The column it is in is hidden from screen readers. */
const mark = (app: App, label: string) => app.page.locator(`.cm-test-mark[aria-label="${label}"]`);
const marks = (app: App) => app.page.locator('.cm-test-mark');
const labels = (app: App) => marks(app).evaluateAll((all) => all.map((one) => one.getAttribute('aria-label')));
const testsTab = (app: App) => app.bottom.getByRole('group', { name: 'Tests' });
const testRow = (app: App, name: string) => testsTab(app).locator('.test-row', { hasText: name });
/** Unfolds the tests that did not fail: with a failure among them they are folded away under one line. */
async function showOthers(app: App) {
  const more = testsTab(app).getByRole('button', { name: /passed in \d+ files?/ });
  if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
}
const treeRow = (app: App, path: string) => app.files.locator(`.tree-row[data-path="${path}"]`);
const caretAt = (app: App, line: number) => app.page.getByText(`Line ${line}, column 1`, { exact: true });

test.describe('Tests run from the code', () => {
  test('UT-01 UT-02 each test of a file has a mark on its first line; pressed, it runs that test and becomes its verdict', async ({
    app,
    core,
    project,
  }) => {
    const shop = await pythonProject(project);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.openFile(FILE);

    // A mark for each test, on the line the test starts on, and none in a file that holds no tests.
    await expect(marks(app)).toHaveCount(3);
    expect(await labels(app)).toEqual(['Run test_demo', 'Run test_fails', 'Run test_more']);
    const lineOf = async (text: string) => (await app.editor.getByText(text).first().boundingBox())!;
    const markBox = (await mark(app, 'Run test_fails').boundingBox())!;
    const line = await lineOf('def test_fails():');
    expect(markBox.y + markBox.height / 2).toBeGreaterThan(line.y);
    expect(markBox.y + markBox.height / 2).toBeLessThan(line.y + line.height);
    await expect(app.bottom.getByRole('button', { name: 'Tests', exact: true })).toBeVisible();

    // One test is run, with the Python of the project's environment, and the mark is its verdict.
    await mark(app, 'Run test_demo').click();
    await expect(mark(app, 'test_demo passed: run it again')).toBeVisible();
    expect(await labels(app)).toEqual(['test_demo passed: run it again', 'Run test_fails', 'Run test_more']);
    const state = await core.request<Tests>('tests.state', { taskId });
    expect(state.run!.commands[0]).toContain(`${shop.dir}/venv/bin/python -m pytest tests/test_demo.py::test_demo `);

    // A test that fails: the mark says so, with what went wrong for whoever rests on it.
    await mark(app, 'Run test_fails').click();
    const failed = mark(app, 'test_fails failed: run it again');
    await expect(failed).toBeVisible();
    await expect(failed).toHaveAttribute('title', /assert total == 4, "sums are off"/);
    await expect(failed).toHaveAttribute('data-state', 'failed');
    // The line of the test says it too, to a screen reader, which never gets to the column of marks.
    await expect(app.editor.locator('.cm-line', { hasText: 'def test_fails():' })).toHaveAttribute(
      'aria-description',
      'test, failed',
    );

    // The failing test is counted on the tab, is a problem, and marks its file and folder in the tree.
    await expect(app.bottom.getByRole('button', { name: 'Tests 1 failed', exact: true })).toBeVisible();
    await expect(app.bottom.getByRole('button', { name: 'Problems 1', exact: true })).toBeVisible();
    await expect(treeRow(app, FILE)).toHaveAttribute('data-tests', 'failed');
    await expect(treeRow(app, 'tests')).toHaveAttribute('data-tests', 'failed');
    await expect(treeRow(app, FILE).getByRole('img', { name: 'A test in this file is failing' })).toBeVisible();
    await expect(treeRow(app, 'tests').getByRole('img', { name: 'A test in this folder is failing' })).toBeVisible();
    await expect(treeRow(app, 'app')).not.toHaveAttribute('data-tests', /./);

    // A file with no tests has no marks and no column for them.
    await app.openFile('app/calc.py');
    await expect(app.tab('calc.py')).toHaveAttribute('aria-selected', 'true');
    await expect(marks(app)).toHaveCount(0);
  });

  test('UT-03 UT-04 BP-04 the Tests tab lists what was run, failed first, runs the file, the failed ones or all; failures are in Problems', async ({
    app,
    core,
    project,
  }) => {
    const shop = await pythonProject(project);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.openFile(FILE);
    await app.openBottom('Tests');
    await expect(testsTab(app)).toContainText('No test was run yet.');
    await expect(testsTab(app).getByRole('button', { name: 'Run failed again' })).toBeDisabled();

    // The tests of the file in front: the head says how many of them failed, by which runner, and when.
    await testsTab(app).getByRole('button', { name: 'Run the tests of test_demo.py' }).click();
    await expect(testsTab(app).getByRole('status')).toContainText('1 of 3 failed');
    await expect(testsTab(app).getByRole('status')).toContainText(/pytest · 2 passed · ran just now in \d/);
    // The failed one first; the two that passed are folded under one line until it is pressed.
    await expect(testsTab(app).getByRole('list', { name: 'Failed tests' }).locator('.test-row')).toHaveText([
      /test_fails/,
    ]);
    await expect(testsTab(app).locator('.test-row')).toHaveCount(1);
    await showOthers(app);
    await expect(testsTab(app).locator('.test-row')).toHaveText([/test_fails/, /test_demo/, /test_more/]);
    const failed = testRow(app, 'test_fails');
    await expect(failed).toContainText('failed: test_fails assert total == 4, "sums are off"');
    await expect(failed).toContainText(`${FILE}:10`);
    await expect(app.bottom.getByRole('button', { name: 'Tests 1 failed', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(await labels(app)).toEqual([
      'test_demo passed: run it again',
      'test_fails failed: run it again',
      'test_more passed: run it again',
    ]);
    // The failed one is picked by itself: what it printed is beside the list.
    await expect(failed.getByRole('button', { name: 'failed: test_fails' })).toHaveAttribute('aria-pressed', 'true');
    await expect(testsTab(app).getByLabel('What test_fails printed')).toContainText(
      'assert total == 4, "sums are off"',
    );
    // What the runner printed is at hand.
    await testsTab(app).getByText('What the runner printed').click();
    await expect(testsTab(app).getByLabel('What the runner printed')).toContainText('1 failed, 2 passed in');
    await expect(testsTab(app).getByLabel('What the runner printed')).toContainText('-m pytest tests/test_demo.py');

    // "Open the test" opens the file of the picked test at the line it failed at.
    await app.openFile('app/calc.py');
    await failed.getByRole('button', { name: 'failed: test_fails' }).click();
    await testsTab(app).getByRole('button', { name: 'Open the test' }).click();
    await expect(app.tab('test_demo.py')).toHaveAttribute('aria-selected', 'true');
    await expect(caretAt(app, 10)).toBeVisible();

    // The same failure is in Problems, named after the runner, and opens there too.
    await app.openFile('app/calc.py');
    await app.openBottom('Problems');
    const problem = app.bottom.getByLabel('Problems').locator('.problem');
    await expect(problem).toHaveText(/test_fails: assert total == 4, "sums are off".*tests\/test_demo\.py:10.*pytest/);
    await problem.click();
    await expect(app.tab('test_demo.py')).toHaveAttribute('aria-selected', 'true');
    await expect(caretAt(app, 10)).toBeVisible();

    // Only the failed ones; then everything. Each is asked of pytest in its own words.
    const ranWith = async (words: string) => {
      await expect
        .poll(async () => {
          const run = (await core.request<Tests>('tests.state', { taskId })).run!;
          return run.state === 'ended' && run.commands[0].includes(words);
        })
        .toBe(true);
      await expect(testsTab(app).getByRole('button', { name: 'Run all', exact: true })).toBeEnabled();
    };
    await app.openBottom('Tests');
    await testsTab(app).getByRole('button', { name: 'Run failed again' }).click();
    await ranWith('-m pytest tests/test_demo.py::test_fails ');
    await testsTab(app).getByRole('button', { name: 'Run all', exact: true }).click();
    await ranWith('-m pytest --junitxml=');
    await expect(testsTab(app).getByRole('status')).toContainText('1 of 3 failed');
    // One test again, from its row, without a mouse.
    await showOthers(app);
    await testsTab(app).getByRole('button', { name: 'Run test_more', exact: true }).focus();
    await app.page.keyboard.press('Enter');
    await ranWith('::test_more ');

    // The tab in front and the verdicts are there again after the window is opened anew.
    await app.page.reload();
    await expect(app.bottom.getByRole('button', { name: 'Tests 1 failed', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await showOthers(app);
    await expect(testsTab(app).locator('.test-row')).toHaveText([/test_fails/, /test_demo/, /test_more/]);
    await expect(mark(app, 'test_fails failed: run it again')).toBeVisible();
  });

  test('BP-05 the failed tests go to the agent with where they failed and what the runner printed about them', async ({
    app,
    project,
  }) => {
    const shop = await pythonProject(project);
    await app.openHome();
    await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.openFile(FILE);
    await app.openBottom('Tests');
    // Nothing failed yet: there is nothing to ask for.
    const ask = testsTab(app).getByRole('button', { name: 'Ask Practice agent to fix' });
    await expect(ask).toHaveCount(0);
    await testsTab(app).getByRole('button', { name: 'Run the tests of test_demo.py' }).click();
    await expect(testsTab(app).getByRole('status')).toContainText('1 of 3 failed');

    await ask.click();
    const said = app.messages.last();
    await expect(said).toContainText('This test fails:');
    await expect(said).toContainText(`- test_fails in ${FILE}:10 (pytest): assert total == 4, "sums are off"`);
    await expect(said).toContainText('What pytest printed about test_fails:');
    await expect(said).toContainText('Find why and fix it, then run the tests again and say what you changed.');
  });

  test('UT-05 a verdict from before a change says so and is not dropped; fixed and run again, the failure is gone from everywhere', async ({
    app,
    project,
  }) => {
    const shop = await pythonProject(project);
    await app.openHome();
    await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.openFile(FILE);
    await app.openBottom('Tests');
    await testsTab(app).getByRole('button', { name: 'Run the tests of test_demo.py' }).click();
    await expect(mark(app, 'test_fails failed: run it again')).toBeVisible();

    // The test is "fixed" and saved: what was found out before is about the file as it was.
    await app.editor.getByText('sums are off').first().click();
    await app.page.keyboard.press('End');
    for (let sign = 0; sign < '  # fails'.length; sign++) await app.page.keyboard.press('Backspace');
    await app.saveWithKeyboard();
    await expect(mark(app, 'test_fails failed before the last change: run it again')).toBeVisible();
    await expect(mark(app, 'test_demo passed before the last change: run it again')).toBeVisible();
    await expect(mark(app, 'test_fails failed before the last change: run it again')).toHaveClass(/cm-test-stale/);
    await expect(testRow(app, 'test_fails')).toContainText(' · before the last change');
    await expect(testRow(app, 'test_fails')).toContainText('failed before the last change: test_fails');
    // The tree says both things of the file: what git says, and that a test of it failed.
    const row = treeRow(app, FILE);
    await expect(row).toHaveAttribute('data-git', 'modified');
    await expect(row.getByRole('img', { name: 'Changed since the last commit' })).toBeVisible();
    await expect(row.getByRole('img', { name: 'A test in this file failed before the last change' })).toBeVisible();
    await expect(app.bottom.getByRole('button', { name: 'Tests 1 failed', exact: true })).toBeVisible();
    await expect(app.bottom.getByRole('button', { name: 'Problems 1', exact: true })).toBeVisible();

    // Run again from its mark, it passes: no count on the tab, no problem, no mark in the tree.
    await mark(app, 'test_fails failed before the last change: run it again').click();
    await expect(mark(app, 'test_fails passed: run it again')).toBeVisible();
    await expect(app.bottom.getByRole('button', { name: 'Tests', exact: true })).toBeVisible();
    await expect(app.bottom.getByRole('button', { name: 'Problems', exact: true })).toBeVisible();
    await expect(row).not.toHaveAttribute('data-tests', /./);
    await expect(treeRow(app, 'tests')).not.toHaveAttribute('data-tests', /./);
    await expect(testsTab(app).getByRole('button', { name: 'Run failed again' })).toBeDisabled();
    // The one that was not run again still says it is from before the change.
    await expect(mark(app, 'test_demo passed before the last change: run it again')).toBeVisible();
  });

  test('UT-06 a key runs the test the caret is in, what was typed is saved first, and a file in two panes has its marks in both', async ({
    app,
    project,
  }) => {
    const shop = await pythonProject(project);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.openFile(FILE);
    await expect(marks(app)).toHaveCount(3);

    // A test that is typed gets its mark before it is saved: the tests are found in the text of the editor.
    await app.typeAtEndOf('from app.calc import add', '\ndef test_typed():\nassert add(0, 0) == 0');
    await expect(mark(app, 'Run test_typed')).toBeVisible();
    await expect(app.notSaved).toBeVisible();
    // The marks under it moved down with their tests.
    expect(await labels(app)).toEqual(['Run test_typed', 'Run test_demo', 'Run test_fails', 'Run test_more']);

    // The key, with the caret in the test: the file is saved, and that test is run.
    await app.page.keyboard.press('ArrowUp');
    await app.page.keyboard.press('ControlOrMeta+Shift+Enter');
    await expect(mark(app, 'test_typed passed: run it again')).toBeVisible();
    await expect(app.saved).toBeVisible();
    expect(await labels(app)).toEqual([
      'test_typed passed: run it again',
      'Run test_demo',
      'Run test_fails',
      'Run test_more',
    ]);
    const folder = await app.folderOf(taskId);
    expect(execFileSync('cat', [`${folder}/${FILE}`], { encoding: 'utf8' })).toContain('def test_typed():');

    // The same file in a second pane: the marks are in both, and a press in either changes both.
    await app.page.keyboard.press('ControlOrMeta+\\');
    await expect(app.page.locator('.pane')).toHaveCount(2);
    await expect(mark(app, 'test_typed passed: run it again')).toHaveCount(2);
    await expect(marks(app)).toHaveCount(8);
    await mark(app, 'Run test_demo').nth(1).click();
    await expect(mark(app, 'test_demo passed: run it again')).toHaveCount(2);
    await mark(app, 'Run test_fails').first().click();
    await expect(mark(app, 'test_fails failed: run it again')).toHaveCount(2);
  });

  test('UT-07 a test that runs says so, and a run that is stopped leaves no verdict and no program behind', async ({
    app,
    project,
  }) => {
    // The stand-in takes a very long time over a file marked like this.
    const shop = await pythonProject(project, `# slow\n${TESTS}`);
    await app.openHome();
    await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.openFile(FILE);
    await app.openBottom('Tests');
    const running = () => {
      try {
        return execFileSync('pgrep', ['-f', 'sleep 2718'], { encoding: 'utf8' }).trim() !== '';
      } catch {
        return false;
      }
    };

    await mark(app, 'Run test_demo').click();
    await expect(mark(app, 'test_demo is running')).toBeVisible();
    expect(await labels(app)).toEqual(['test_demo is running', 'Run test_fails', 'Run test_more']);
    await expect(testsTab(app).getByRole('status')).toHaveText('Running');
    // The tab says so too, whichever tab is in front.
    await expect(app.bottom.getByRole('button', { name: 'Tests running', exact: true })).toBeVisible();
    await expect.poll(running).toBe(true);
    // While one run is under way another is not started.
    await expect(testsTab(app).getByRole('button', { name: 'Run all', exact: true })).toBeDisabled();
    await mark(app, 'Run test_more').click();
    await expect(
      app.page.getByRole('alert').filter({ hasText: 'Tests of this task are running already.' }),
    ).toBeVisible();

    await testsTab(app).getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(testsTab(app).getByRole('status')).toHaveText('The last run was stopped');
    await expect(mark(app, 'Run test_demo')).toBeVisible();
    await expect.poll(running).toBe(false);
    await expect(testsTab(app).locator('.test-row')).toHaveCount(0);
  });

  test('UT-11 a runner that cannot say how the tests went: the Tests tab comes forward with what it printed', async ({
    app,
    project,
  }) => {
    const shop = await pythonProject(project);
    // The Python of the environment has no pytest installed.
    const python = path.join(shop.dir, 'venv', 'bin', 'python');
    writeFileSync(python, '#!/bin/sh\necho "$0: No module named pytest" >&2\nexit 1\n');
    chmodSync(python, 0o755);
    await app.openHome();
    await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.openFile(FILE);
    await expect(app.bottom.getByRole('button', { name: 'Tests', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    await mark(app, 'Run test_demo').click();
    await expect(app.bottom.getByRole('button', { name: 'Tests', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(testsTab(app).getByRole('alert')).toContainText(
      /^pytest did not say how the tests went\. The last it printed: .*No module named pytest$/,
    );
    await expect(testsTab(app).getByLabel('What the runner printed')).toContainText(
      '-m pytest tests/test_demo.py::test_demo',
    );
    // The test has no verdict: its mark still offers to run it.
    await expect(mark(app, 'Run test_demo')).toBeVisible();
    await expect(testsTab(app).locator('.test-row')).toHaveCount(0);
  });

  test('UT-08 tests of vitest: a group has a mark that runs what is in it, and each test of it gets its verdict', async ({
    app,
    core,
    project,
  }) => {
    // Without git the task works in the folder itself, where the project's installed packages are.
    const shop = await project({ name: 'web', git: false });
    shop.write('package.json', JSON.stringify({ name: 'web', private: true, devDependencies: { vitest: '^3.0.0' } }));
    shop.write(JS_FILE, JS_TESTS);
    writeVitest(shop.dir);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.openFile(JS_FILE);
    await expect(marks(app)).toHaveCount(5);
    expect(await labels(app)).toEqual([
      'Run adds',
      'Run sum',
      'Run is commutative',
      'Run edge cases',
      'Run is off by one',
    ]);

    // The group: vitest is asked for the names that start with it, and the tests outside it are left as they were.
    await mark(app, 'Run sum').click();
    await expect(mark(app, 'sum failed: run it again')).toBeVisible();
    expect(await labels(app)).toEqual([
      'Run adds',
      'sum failed: run it again',
      'is commutative passed: run it again',
      'edge cases failed: run it again',
      'is off by one failed: run it again',
    ]);
    const state = await core.request<Tests>('tests.state', { taskId });
    expect(state.run!.commands[0]).toContain(
      "node_modules/.bin/vitest run src/sum.test.ts -t '^sum(?: > | )' --reporter=default --reporter=json --outputFile.json=",
    );
    expect(state.tests.map((one) => `${one.name}: ${one.state}`)).toEqual([
      'sum > edge cases > is off by one: failed',
      'sum > is commutative: passed',
    ]);

    // The failure, where it happened, by the runner's own name.
    await app.openBottom('Tests');
    const failed = testRow(app, 'is off by one');
    await expect(failed).toContainText('sum > edge cases > is off by one AssertionError: expected 3 to be 4');
    await expect(failed).toContainText(`${JS_FILE}:14`);
    await expect(testsTab(app).getByRole('status')).toContainText('vitest');
    await expect(treeRow(app, JS_FILE).getByRole('img', { name: 'A test in this file is failing' })).toBeVisible();

    // One test by its whole name; then the file, which brings the one outside the group in.
    await mark(app, 'Run adds').click();
    await expect(mark(app, 'adds passed: run it again')).toBeVisible();
    expect((await core.request<Tests>('tests.state', { taskId })).run!.commands[0]).toContain("-t '^adds$' ");
    await testsTab(app).getByRole('button', { name: 'Run the tests of sum.test.ts' }).click();
    await expect(testsTab(app).getByRole('status')).toContainText('1 of 3 failed');
  });

  test('UT-09 a project of Python without pyproject.toml has the check "Unit tests pass", run in its environment', async ({
    app,
    project,
  }) => {
    const shop = await pythonProject(project);
    await app.openHome();
    await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
    await app.showView('Checks');
    const doneWhen = app.page.getByRole('region', { name: 'Done when' });
    const row = doneWhen.locator('.check-row', { hasText: 'Unit tests pass' });
    await expect(row).toContainText('not run yet');
    await row.click();
    await expect(app.page.locator('.check-command code')).toHaveText('pytest');
    await expect(app.page.getByText('from requirements.txt')).toBeVisible();
    // `pytest` is nowhere but in the environment of the project.
    await app.page.locator('.checks-head').getByRole('button', { name: 'Run', exact: true }).click();
    // The count comes from pytest's own last line: "1 failed, 2 passed".
    await expect(row).toContainText('1 of 3 failed');
    await expect(app.page.getByLabel('Output of Unit tests pass')).toContainText('stand-in pytest in');
    await expect(app.page.getByLabel('Output of Unit tests pass')).toContainText('1 failed, 2 passed');
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`UT-10 the list of tests and the mark in the tree pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      const shop = await pythonProject(project);
      await app.openHome();
      await app.createTask({ text: unique('Describe the tests'), folder: shop.dir });
      await expect(app.page.locator('html')).toHaveAttribute('data-theme', theme);
      await app.openFile(FILE);
      await app.openBottom('Tests');
      const read = async () => {
        const found = await new AxeBuilder({ page: app.page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .exclude('.xterm')
          .exclude('.cm-editor')
          .analyze();
        return found.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        );
      };
      expect.soft(await read(), 'Tests, before a run').toEqual([]);
      await testsTab(app).getByRole('button', { name: 'Run the tests of test_demo.py' }).click();
      await expect(testsTab(app).getByRole('status')).toContainText('1 of 3 failed');
      await expect(treeRow(app, FILE)).toHaveAttribute('data-tests', 'failed');
      expect.soft(await read(), 'Tests, with a failed one').toEqual([]);
      // The marks in the code are in a column no key walks through: none of them takes the Tab key.
      expect(await marks(app).evaluateAll((all) => all.map((one) => (one as HTMLElement).tabIndex))).toEqual([
        -1, -1, -1,
      ]);
      await app.openBottom('Problems');
      expect.soft(await read(), 'Problems, with a failed test').toEqual([]);
    });
  }
});
