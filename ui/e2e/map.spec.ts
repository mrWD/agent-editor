import type { Locator } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import {
  AGENT,
  APP_FILE,
  APP_TEXT,
  DEMO_FILE,
  expect,
  PLAIN_ANSWER,
  readIn,
  test,
  unique,
  writeIn,
  type App,
} from './support/fixtures';

const map = (app: App) => app.page.getByRole('region', { name: 'Map of this task' });
const tab = (app: App, name: 'Modules' | 'Flow' | 'Dependencies' | 'Calls') =>
  map(app).getByRole('tab', { name, exact: true });
/** What the picked tab shows. */
const panel = (app: App) => map(app).getByRole('tabpanel');
/** The panel that says what is picked. */
const picked = (app: App) => map(app).getByRole('region', { name: 'Picked' });
/** A box of a picture, a file or a definition: all are buttons, found by the start of their name. */
const button = (within: Locator, name: string) =>
  within.getByRole('button', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) });
const center = (app: App) => app.page.getByRole('combobox', { name: 'Centered on' });
/** The line under the editor that says where the caret is. */
const caret = (app: App, line: number) => app.page.getByText(`Line ${line}, column 1`, { exact: true });
/** A row of Modules, by its file. */
const row = (app: App, name: string) =>
  panel(app).locator('.map-file-row', { has: app.page.getByRole('button', { name: new RegExp(`^${name}`) }) });

/** The test of the demo file, and a run of Vitest in which it failed, its stack going through the limiter. */
const TEST_FILE = 'src/middleware/rateLimit.test.ts';
const TEST_TEXT =
  "import { loginLimiter } from './rateLimit';\n\ntest('limiter', () => {\n  expect(loginLimiter).toBe(429);\n});\n";
const FAILING = {
  test: `printf ' FAIL  ${TEST_FILE} > limiter > blocks the sixth\\nAssertionError: expected 200 to be 429\\n ❯ ${DEMO_FILE}:3:3\\n ❯ ${TEST_FILE}:4:22\\n\\n Tests  1 failed | 2 passed (3)\\n'; exit 1`,
};

/** A task in which the practice agent changed the limiter, as most cases here start. */
async function taskWithAnEdit(app: App, folder: string): Promise<{ taskId: string; folder: string }> {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder });
  await app.letAgentEdit('Change the limit');
  return { taskId, folder: await app.folderOf(taskId) };
}

async function showTab(app: App, name: 'Modules' | 'Flow' | 'Dependencies' | 'Calls') {
  await tab(app, name).click();
  await expect(tab(app, name)).toHaveAttribute('aria-selected', 'true');
}

async function backToMap(app: App) {
  await app.showView('Map');
  await expect(map(app).getByRole('tablist', { name: 'Pictures of the map' })).toBeVisible();
}

/** Runs the task's checks from the Checks view and waits for the tests to have failed. */
async function runFailingChecks(app: App) {
  await app.showView('Checks');
  await app.page
    .getByRole('region', { name: 'How the checks stand' })
    .getByRole('button', { name: 'Run all', exact: true })
    .click();
  await expect(app.page.locator('.check-row', { hasText: 'Unit tests pass' })).toContainText('failed');
}

test.describe('Map: pictures of what a task changed', () => {
  test('MP-01 four tabs: the folders and files the agent changed, what they define, who needs them and what they call', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const { folder } = await taskWithAnEdit(app, shop.dir);
    // The limiter comes from a package, and a file the map cannot read changed too. Both are written
    // outside the editor while no agent works, so once the core has looked they are the user's too.
    writeIn(folder, DEMO_FILE, `import rateLimit from 'express-rate-limit';\n\n${readIn(folder, DEMO_FILE)}`);
    writeIn(folder, 'NOTES.md', '# Notes\n\nNow with a limit on sign-ins.\n');
    await backToMap(app);

    // The head line, the centre, and the four tabs.
    await expect(map(app).locator('.map-center')).toHaveText(/Centered on\s*loginLimiter in rateLimit\.ts/);
    await expect(center(app)).toHaveValue('1');
    await expect(map(app).getByRole('tab')).toHaveText(['Modules', 'Flow', 'Dependencies', 'Calls']);
    await expect(tab(app, 'Modules')).toHaveAttribute('aria-selected', 'true');
    await expect(map(app).getByRole('heading', { level: 2 })).toHaveText(
      '2 files changed in 2 folders · 2 files with changes of yours not committed',
    );
    await expect(map(app).getByRole('button', { name: 'Ask agent to explain these changes' })).toBeEnabled();
    await expect(map(app).getByRole('checkbox', { name: 'Show files the task did not change' })).toBeChecked();
    // What the marks mean is said beside the picture.
    await expect(map(app).getByRole('region', { name: 'Marks' })).toContainText('Changed in this task');
    await expect(map(app).getByRole('region', { name: 'Marks' })).toContainText('Changed by you, not committed');

    // Modules: a box for each folder, the files the task changed first, each with what it defines.
    await expect(panel(app)).toHaveAccessibleName('Modules');
    await expect(panel(app).locator('.map-folder-name')).toHaveText(['./', 'src/', 'src/middleware/', 'Packages']);
    await expect(panel(app).locator('.map-file')).toHaveText([
      'NOTES.md',
      'app.ts',
      'rateLimit.ts',
      'express-rate-limit',
    ]);
    await expect(button(panel(app), 'rateLimit.ts')).toHaveAccessibleName(
      'rateLimit.ts, changed in this task, changed by you, not committed',
    );
    await expect(row(app, 'rateLimit.ts').locator('.map-dot')).toHaveCount(1);
    await expect(row(app, 'rateLimit.ts').locator('.map-tag').first()).toHaveText(/^\+\d+( −\d+)?$/);
    await expect(row(app, 'rateLimit.ts').locator('.map-def')).toHaveText(['const loginLimiter']);
    // A file around the change: grey, with no mark.
    await expect(button(panel(app), 'app.ts')).toHaveAccessibleName('app.ts');
    await expect(row(app, 'app.ts')).toHaveClass(/grey/);
    await expect(row(app, 'app.ts').locator('.map-def')).toHaveText([
      'type Order',
      'const orders',
      'function addOrder',
      'function listOrders',
      'function totalOf',
      'function findOrder',
      'function describe',
      'const app',
    ]);
    await expect(panel(app).getByRole('region', { name: 'Folder src/', exact: true })).toContainText('not changed');
    // A new file git does not know yet has all its lines counted. Markdown is not read: nothing under its name.
    await expect(row(app, 'NOTES.md').locator('.map-tag').first()).toHaveText('new +3');
    await expect(row(app, 'NOTES.md').locator('.map-defs')).toHaveCount(0);
    await expect(
      panel(app).getByText('A file with nothing under its name is of a kind the map does not read yet.'),
    ).toBeVisible();
    // The package the changed file imports, with what it takes from it.
    await expect(row(app, 'express-rate-limit')).toContainText('rateLimit · used by rateLimit.ts');

    // Dependencies: the file that needs the changed one, and the package the changed one needs.
    await showTab(app, 'Dependencies');
    await expect(map(app).getByRole('heading', { level: 2 })).toHaveText(
      '1 file needs rateLimit.ts; it needs 1 package',
    );
    const deps = panel(app).getByRole('group', { name: 'Dependencies of rateLimit.ts' });
    await expect(deps.locator('.map-col-head')).toHaveText(['Needed by · 1 file', 'This file', 'Needs · 1']);
    await expect(deps.locator('.map-node')).toHaveCount(3);
    await expect(button(deps, 'app.ts')).toHaveAccessibleName('app.ts, needs rateLimit.ts');
    await expect(button(deps, 'app.ts')).toContainText('uses loginLimiter');
    await expect(button(deps, 'rateLimit.ts')).toHaveAccessibleName(
      'rateLimit.ts, changed in this task, changed by you, not committed',
    );
    await expect(button(deps, 'rateLimit.ts')).toContainText('Changed in this task');
    const packageBox = button(deps, 'express-rate-limit');
    await expect(packageBox).toHaveAccessibleName('express-rate-limit, external package, needed by rateLimit.ts');
    await expect(packageBox).toHaveCSS('border-top-style', 'dashed');
    await expect(deps.locator('.map-lines path[marker-end]')).toHaveCount(2);

    // Calls: who uses the changed constant, and what it calls.
    await showTab(app, 'Calls');
    await expect(map(app).getByRole('heading', { level: 2 })).toHaveText('1 place calls loginLimiter, and it calls 1');
    const calls = panel(app).getByRole('group', { name: 'Calls around loginLimiter' });
    await expect(calls.locator('.map-node')).toHaveCount(3);
    await expect(button(calls, 'app,')).toHaveAccessibleName('app, uses loginLimiter');
    await expect(button(calls, 'app,')).toContainText('const · calls it on line 32');
    await expect(button(calls, 'loginLimiter')).toHaveAccessibleName('loginLimiter, changed in this task');
    await expect(button(calls, 'rateLimit()')).toHaveAccessibleName(
      'rateLimit(), external package, used by loginLimiter',
    );
    await expect(button(calls, 'rateLimit()')).toHaveCSS('border-top-style', 'dashed');

    // The flow is not drawn until it is asked for.
    await showTab(app, 'Flow');
    await expect(panel(app)).toContainText(`A flow takes understanding the code, so ${AGENT} draws it.`);
    await expect(map(app).getByRole('button', { name: 'Ask agent to draw the flow' })).toBeEnabled();
    // The tab bar is one stop for the keyboard; the arrows move along it.
    await tab(app, 'Flow').focus();
    await app.page.keyboard.press('ArrowRight');
    await expect(tab(app, 'Dependencies')).toBeFocused();
    await expect(tab(app, 'Dependencies')).toHaveAttribute('aria-selected', 'true');
  });

  test('MP-02 a picked file, definition or box says what it is, and its buttons open the editor at their line; the centre can be moved and is kept', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const { taskId, folder } = await taskWithAnEdit(app, shop.dir);
    writeIn(folder, DEMO_FILE, `import rateLimit from 'express-rate-limit';\n\n${readIn(folder, DEMO_FILE)}`);
    // A second file changes, so there is another place to centre the map on.
    writeIn(folder, APP_FILE, APP_TEXT.replace('`order ${order.id}: ${order.total}`', 'String(totalOf([order]))'));
    await backToMap(app);
    // The map starts on the first changed function, which is now in app.ts. Back to the limiter first.
    await expect(map(app).locator('.map-center')).toHaveText(/Centered on\s*describe/);
    await center(app).selectOption({ label: 'loginLimiter in rateLimit.ts' });
    await expect(map(app).locator('.map-center')).toHaveText(/Centered on\s*loginLimiter/);

    // Nothing is picked yet; a definition of Modules is picked by a press, and the panel says what it is.
    await expect(picked(app)).toContainText('Pick a box to see what it is and what to do with it.');
    await button(panel(app), 'const loginLimiter').click();
    await expect(button(panel(app), 'const loginLimiter')).toHaveAttribute('aria-pressed', 'true');
    await expect(picked(app).locator('.map-pick-title')).toHaveText('loginLimiter');
    await expect(picked(app)).toContainText('const in rateLimit.ts, line 3');
    await expect(picked(app)).toContainText('Changed in this task');
    await picked(app).getByRole('button', { name: 'Open loginLimiter, line 3' }).click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${taskId}/code$`));
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(caret(app, 3)).toBeVisible();

    // A box of someone who uses the centre: the line where it does, with the code there.
    await backToMap(app);
    await showTab(app, 'Calls');
    await button(panel(app), 'app,').click();
    await expect(picked(app)).toContainText('const in app.ts');
    await expect(picked(app)).toContainText('Where it calls it, line 32');
    await expect(picked(app).locator('.map-code-line.here')).toHaveText(
      /^32export const app = \{ loginLimiter, limits, addOrder, listOrders \};$/,
    );
    await picked(app).getByRole('button', { name: 'Open the call, line 32' }).click();
    await expect(app.tab('app.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(caret(app, 32)).toBeVisible();
    // The tab is still the one left.
    await backToMap(app);
    await expect(tab(app, 'Calls')).toHaveAttribute('aria-selected', 'true');

    // A package has no file here: its box leads to the line that imports it.
    await showTab(app, 'Dependencies');
    await button(panel(app), 'express-rate-limit').click();
    await expect(picked(app)).toContainText('A package from outside the project');
    await expect(picked(app)).toContainText('What rateLimit.ts takes from it, on line 1');
    await picked(app).getByRole('button', { name: 'Open the import, line 1' }).click();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(caret(app, 1)).toBeVisible();

    // A file in Modules: the file itself.
    await backToMap(app);
    await showTab(app, 'Modules');
    await button(panel(app), 'app.ts').click();
    await picked(app).getByRole('button', { name: 'Open app.ts' }).click();
    await expect(app.tab('app.ts')).toHaveAttribute('aria-selected', 'true');

    // The centre moves to another changed function, and the pictures are drawn around it.
    await backToMap(app);
    await expect(center(app).locator('option')).toHaveText([
      `${APP_FILE}, the whole file`,
      'describe in app.ts',
      `${DEMO_FILE}, the whole file`,
      'loginLimiter in rateLimit.ts',
    ]);
    await center(app).selectOption({ label: 'describe in app.ts' });
    await expect(map(app).locator('.map-center')).toHaveText(/Centered on\s*describe/);
    await showTab(app, 'Calls');
    // app.ts was written outside the editor while no agent worked: the core may count that as the user's.
    await expect(button(panel(app), 'describe()')).toHaveAccessibleName(/^describe\(\), changed in this task/);
    await expect(button(panel(app), 'totalOf()')).toHaveAccessibleName('totalOf(), used by describe()');
    await showTab(app, 'Dependencies');
    await expect(button(panel(app), 'app.ts')).toHaveAccessibleName(/^app\.ts, changed in this task/);
    await expect(button(panel(app), 'rateLimit.ts')).toHaveAccessibleName(
      /^rateLimit\.ts, changed in this task(, changed by you, not committed)?, needed by app\.ts$/,
    );
    await expect(button(panel(app), 'limits/config.ts')).toHaveAccessibleName('limits/config.ts, needed by app.ts');
    // What app.ts takes from what it needs, and the line it does so on.
    await button(panel(app), 'limits/config.ts').click();
    await expect(picked(app)).toContainText('What app.ts takes from it, on line 2');
    await expect(picked(app).locator('.map-pick-names')).toHaveText('limits');
    // Two steps out: what the limiter's file needs.
    await expect(button(panel(app), 'express-rate-limit')).toHaveAccessibleName(
      'express-rate-limit, external package, needed by rateLimit.ts',
    );

    // A function the project defines: its own line.
    await showTab(app, 'Calls');
    await button(panel(app), 'totalOf()').click();
    await picked(app).getByRole('button', { name: 'Open totalOf, line 18' }).click();
    await expect(caret(app, 18)).toBeVisible();

    // A function the task did not change can be the centre too, and its callers are drawn.
    await backToMap(app);
    await button(panel(app), 'totalOf()').click();
    await picked(app).getByRole('button', { name: 'Center the map on it' }).click();
    await expect(map(app).locator('.map-center')).toHaveText(/Centered on\s*totalOf in app\.ts/);
    await expect(button(panel(app), 'describe()')).toHaveAccessibleName(
      /^describe\(\), changed in this task(, changed by you, not committed)?, uses totalOf\(\)$/,
    );
    await expect(center(app).locator('option').last()).toHaveText('totalOf in app.ts');

    // The centre is still there after a look at the code, and after a reload.
    await app.showView('Code');
    await backToMap(app);
    await expect(map(app).locator('.map-center')).toHaveText(/Centered on\s*totalOf/);
    await app.page.reload();
    await expect(map(app).locator('.map-center')).toHaveText(/Centered on\s*totalOf/);
  });

  test('MP-03 the flow is drawn by file from the practice agent’s answer, a step is picked, and an answer in another shape is called that', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const { taskId, folder } = await taskWithAnEdit(app, shop.dir);
    const before = readIn(folder, DEMO_FILE);
    await backToMap(app);
    await showTab(app, 'Flow');
    await expect(panel(app)).toContainText(`A flow takes understanding the code, so ${AGENT} draws it.`);
    await expect(map(app).getByRole('heading', { level: 2 })).toHaveText('The flow of loginLimiter');

    // Asking sends the agent one message that shows the format to answer in.
    await map(app).getByRole('button', { name: 'Ask agent to draw the flow' }).click();
    await expect(app.messages.last()).toContainText(`Draw the flow of \`loginLimiter\` in \`${DEMO_FILE}\``);
    await expect(app.messages.last()).toContainText('```flow');

    // The chart: a column for each file its steps name, and one for the steps that name none.
    const chart = panel(app).getByRole('group', { name: 'Flow of loginLimiter' });
    await expect(chart.locator('.map-step-text')).toHaveText([
      'Request to POST /login',
      'Over the limit?',
      'Respond 429',
      'Check the password',
    ]);
    await expect(chart.locator('.map-fcol-name')).toHaveText(['No file named', 'rateLimit.ts']);
    await expect(chart.locator('.map-fcol-folder')).toHaveText(['', 'src/middleware/']);
    await expect(chart.locator('.map-flow-label')).toHaveText(['yes', 'no']);
    await expect(chart.locator('.map-lines path[marker-end]')).toHaveCount(3);
    await expect(chart.locator('.map-step.ask .map-diamond')).toHaveCount(1);
    // Numbered along the main path; the core knows the question's line is in what the task changed.
    await expect(button(chart, 'Request to POST /login')).toHaveAccessibleName(
      'Request to POST /login, step 1. Then Over the limit?',
    );
    await expect(button(chart, 'Over the limit?')).toHaveAccessibleName(
      'Over the limit?, step 2, changed in this task. Then yes: Respond 429; no: Check the password.',
    );
    await expect(button(chart, 'Respond 429')).toHaveAccessibleName('Respond 429, changed in this task.');
    await expect(button(chart, 'Over the limit?')).toContainText('line 3');
    await expect(chart.locator('.map-step .map-no')).toHaveText(['1', '2', '3']);
    await expect(map(app).getByRole('heading', { level: 2 })).toHaveText('loginLimiter goes through 4 steps in 1 file');
    await expect(map(app).locator('.map-title .fine')).toHaveText(`${AGENT} drew this flow from the code just now.`);
    // Across to the next file on the same row; down within a file.
    const first = (await button(chart, 'Request to POST /login').boundingBox())!;
    const question = (await button(chart, 'Over the limit?').boundingBox())!;
    const yes = (await button(chart, 'Respond 429').boundingBox())!;
    expect(question.x).toBeGreaterThan(first.x + first.width);
    expect(Math.abs(question.y - first.y)).toBeLessThan(1);
    expect(yes.y).toBeGreaterThan(question.y + question.height);
    expect(Math.abs(yes.x - question.x)).toBeLessThan(1);
    // Drawing a flow asks nothing and changes no file.
    await app.turnEnds();
    await expect(app.question).toBeHidden();
    expect(readIn(folder, DEMO_FILE)).toBe(before);

    // A step is picked: what it is, where, and what comes before and after it.
    await button(chart, 'Respond 429').click();
    await expect(button(chart, 'Respond 429')).toHaveAttribute('aria-pressed', 'true');
    await expect(picked(app).locator('.map-kicker')).toHaveText('Picked, off the main path');
    await expect(picked(app).locator('.map-pick-where')).toHaveText(['rateLimit.ts', 'loginLimiter, line 3']);
    await expect(picked(app)).toContainText('Changed in this task');
    await expect(picked(app)).toContainText('Comes after step 2 when the answer is “yes”. The flow ends here.');
    await picked(app).getByRole('button', { name: 'Open loginLimiter, line 3' }).click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${taskId}/code$`));
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(caret(app, 3)).toBeVisible();

    // "Show who calls it" centres the map on the definition and shows its calls.
    await backToMap(app);
    await expect(tab(app, 'Flow')).toHaveAttribute('aria-selected', 'true');
    await button(chart, 'Over the limit?').click();
    await expect(picked(app).locator('.map-kicker')).toHaveText('Step 2 · picked');
    await picked(app).getByRole('button', { name: 'Show who calls it' }).click();
    await expect(tab(app, 'Calls')).toHaveAttribute('aria-selected', 'true');
    await expect(picked(app).locator('.map-pick-title')).toHaveText('loginLimiter');

    // The same request written by hand, without the format: the agent answers in plain words.
    await showTab(app, 'Flow');
    await expect(chart).toBeVisible();
    await app.say(
      `Draw the flow of \`loginLimiter\` in \`${DEMO_FILE}\`: what happens, step by step, when it is used. In your own words.`,
    );
    await expect(app.answers.last()).toHaveText(PLAIN_ANSWER);
    await expect(panel(app).getByRole('alert')).toHaveText(
      `${AGENT} answered, but not in the flow format, so there is nothing to draw. The answer has no flow block.`,
    );
    await expect(chart).toHaveCount(0);

    // Asking again draws it again.
    await map(app).getByRole('button', { name: 'Ask agent to draw it again' }).click();
    await expect(chart.locator('.map-step-text')).toHaveCount(4);
    await expect(panel(app).getByRole('alert')).toHaveCount(0);
    await app.turnEnds();

    // "Explain this flow" is a plain message about the flow, in the words of the tab. It asks for no change.
    const asked = await app.asked.count();
    await map(app).getByRole('button', { name: 'Ask agent to explain this flow' }).click();
    await expect(app.messages.last()).toHaveText(
      `Map, the flow of \`loginLimiter\` in \`${DEMO_FILE}\`\n\nExplain this flow: what happens at each step, and what this task changed in it.`,
    );
    await expect(app.asked).toHaveCount(asked + 1);
    await app.turnEnds();
    await expect(app.answers.last()).toHaveText(PLAIN_ANSWER);
    // A picked step is explained in the panel's own words.
    await button(chart, 'Respond 429').click();
    await picked(app).getByRole('button', { name: 'Ask agent to explain it' }).click();
    await expect(app.messages.last()).toHaveText(
      `Map, \`loginLimiter\` in \`${DEMO_FILE}\`\n\nExplain what changed here.`,
    );
    await app.turnEnds();
    await expect(app.question).toBeHidden();
    expect(readIn(folder, DEMO_FILE)).toBe(before);
  });

  test('MP-04 no window is too narrow: the panel goes under the picture, a picture turns top to bottom, and a large one is dragged', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const { taskId, folder } = await taskWithAnEdit(app, shop.dir);
    writeIn(folder, DEMO_FILE, `import rateLimit from 'express-rate-limit';\n\n${readIn(folder, DEMO_FILE)}`);
    // A function that calls ten others: its picture is taller than its frame lets it be.
    const steps = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'].map(
      (n) => `step${n}`,
    );
    writeIn(folder, 'src/wide.ts', `export function wide() {\n${steps.map((step) => `  ${step}();`).join('\n')}\n}\n`);
    await backToMap(app);
    const { page } = app;
    await showTab(app, 'Calls');
    const calls = panel(app);

    /** How far anything of the view reaches past its own right edge. Zero means nothing scrolls sideways. */
    const sideways = () =>
      page.evaluate(() => {
        const over = (el: Element) => el.scrollWidth - el.clientWidth;
        const parts = [
          document.documentElement,
          ...document.querySelectorAll('.map-body, .map-top, .map-bar, .map-main'),
        ];
        return Math.max(...parts.map(over));
      });
    const place = async (name: string) => (await button(calls, name).boundingBox())!;
    const middle = (box: { y: number; height: number }) => box.y + box.height / 2;

    // A wide window: the picture runs left to right as the design draws it, with the panel beside it.
    let user = await place('app,');
    let limiter = await place('loginLimiter');
    expect(limiter.x).toBeGreaterThan(user.x + user.width);
    expect(Math.abs(middle(limiter) - middle(user))).toBeLessThan(1);
    const side = (await picked(app).boundingBox())!;
    expect(side.x).toBeGreaterThan(limiter.x + limiter.width);
    expect(await sideways()).toBe(0);

    // A narrow window: the panel goes under the picture, and the picture runs top to bottom at its full size.
    await page.setViewportSize({ width: 800, height: 800 });
    await expect.poll(async () => (await place('loginLimiter')).y - (await place('app,')).y).toBeGreaterThan(40);
    user = await place('app,');
    limiter = await place('loginLimiter');
    expect(Math.abs(limiter.x + limiter.width / 2 - (user.x + user.width / 2))).toBeLessThan(1);
    const natural = limiter.height;
    await expect.poll(async () => (await picked(app).boundingBox())!.y).toBeGreaterThan(limiter.y + limiter.height);
    expect(await sideways()).toBe(0);

    // Narrower still, and a picture too wide either way: it is shrunk to fit. Still nothing scrolls sideways.
    await page.setViewportSize({ width: 640, height: 800 });
    await center(app).selectOption({ label: 'wide in wide.ts' });
    await expect.poll(async () => (await place('wide()')).height).toBeLessThan(natural);
    // The tabs wrap to a new line rather than reach past the edge.
    const bar = (await map(app).locator('.map-bar').boundingBox())!;
    const last4 = (await tab(app, 'Calls').boundingBox())!;
    expect(last4.x + last4.width).toBeLessThanOrEqual(bar.x + bar.width);
    expect(await sideways()).toBe(0);

    // A large picture: it is cut at the frame's height and dragged to see the rest.
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(async () => (await place('wide()')).height).toBe(natural);
    await expect(calls.locator('.map-node')).toHaveCount(11);
    await expect(calls.getByText('The picture is larger than this card. Drag it to see the rest.')).toBeVisible();
    const frame = calls.locator('.map-stage');
    await frame.scrollIntoViewIfNeeded();
    const frameBox = async () => (await frame.boundingBox())!;
    const last = button(calls, 'stepTen()');
    expect((await last.boundingBox())!.y).toBeGreaterThan((await frameBox()).y + (await frameBox()).height);

    // Dragging the empty part of the picture moves it.
    const box = await frameBox();
    await page.mouse.move(box.x + box.width - 30, box.y + box.height - 20);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 30, box.y + 20, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await last.boundingBox())!.y + 40).toBeLessThanOrEqual(box.y + box.height);
    expect(await sideways()).toBe(0);

    // A drag that starts on a box moves the picture too, and does not pick the box.
    const sixth = (await button(calls, 'stepSix()').boundingBox())!;
    await page.mouse.move(sixth.x + 20, sixth.y + 20);
    await page.mouse.down();
    await page.mouse.move(sixth.x + 20, sixth.y + 120, { steps: 5 });
    await page.mouse.up();
    await expect(page).toHaveURL(new RegExp(`#/task/${taskId}/map$`));
    expect((await button(calls, 'stepSix()').boundingBox())!.y).toBeGreaterThan(sixth.y + 50);
    await expect(button(calls, 'stepSix()')).toHaveAttribute('aria-pressed', 'false');

    // The keyboard reaches every box: one that is out of sight is brought into view when it gets the focus.
    // The frame is measured where it stands at each look: the browser may scroll the column around it
    // to show what got the focus, and then the frame itself has moved.
    const inFrame = async (box: Locator, whole: boolean) => {
      const frameAt = await frameBox();
      const at = (await box.boundingBox())!;
      const seen = whole ? at.height : Math.min(at.height, 40);
      return at.y >= frameAt.y - 1 && at.y + seen <= frameAt.y + frameAt.height + 1;
    };
    await last.focus();
    await expect(last).toBeFocused();
    await expect.poll(() => inFrame(last, false)).toBe(true);
    await button(calls, 'wide()').focus();
    await expect.poll(() => inFrame(button(calls, 'wide()'), true)).toBe(true);

    // A plain press picks the box, and the panel opens the line of the call.
    await button(calls, 'stepTwo()').focus();
    await button(calls, 'stepTwo()').click();
    await picked(app).getByRole('button', { name: 'Open the call, line 3' }).click();
    await expect(app.tab('wide.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(caret(app, 3)).toBeVisible();
  });

  test('MP-05 a task that changed nothing says so, and a folder without git says what the map can know there', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.showView('Map');
    await expect(map(app).getByRole('heading', { name: 'Nothing to map yet' })).toBeVisible();
    await expect(map(app)).toContainText(`When ${AGENT} or you change a file, it appears here.`);

    // The map draws itself when a file changes; nobody has to ask.
    await app.letAgentEdit('Change the limit');
    await expect(panel(app).locator('.map-file')).toHaveText(['app.ts', 'rateLimit.ts']);
    await showTab(app, 'Calls');
    await expect(button(panel(app), 'loginLimiter')).toBeVisible();

    const plain = await project({ git: false });
    await app.goHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    await app.showView('Map');
    await expect(map(app).getByRole('heading', { name: 'Nothing to map yet' })).toBeVisible();
    await expect(map(app)).toContainText(
      'This folder has no git, so the map only knows about files you save in the editor.',
    );
  });

  test('MP-07 a test that fails in the checks marks the file, the definition, the boxes and the steps it fails in, and is one press away', async ({
    app,
    project,
  }) => {
    const shop = await project({ scripts: FAILING });
    const { folder } = await taskWithAnEdit(app, shop.dir);
    writeIn(folder, TEST_FILE, TEST_TEXT);
    // Before the checks run, nothing fails.
    await backToMap(app);
    await expect(row(app, 'rateLimit.ts')).not.toHaveClass(/failing/);
    await runFailingChecks(app);
    await backToMap(app);

    // Modules: the limiter, which the stack of the test goes through, and the file of the test.
    await expect(map(app).locator('.map-title-fail')).toHaveText(' · 1 test fails');
    await expect(row(app, 'rateLimit.ts')).toHaveClass(/failing/);
    await expect(button(panel(app), 'rateLimit.ts')).toHaveAccessibleName(
      'rateLimit.ts, changed in this task, a test fails here',
    );
    await expect(button(panel(app), 'const loginLimiter')).toHaveAccessibleName(
      'const loginLimiter, changed in this task, a test fails here',
    );
    await expect(row(app, 'rateLimit.ts')).toContainText('A test fails here: limiter > blocks the sixth');
    await expect(row(app, 'rateLimit.test.ts')).toContainText('1 test · 1 fails: limiter > blocks the sixth');
    // The file it imports, which the stack does not name, is covered by it.
    await expect(row(app, 'app.ts')).not.toHaveClass(/failing/);

    // Picked: the failing test, its place and what went wrong, one press from its line.
    await button(panel(app), 'rateLimit.ts').click();
    await expect(picked(app)).toContainText('A check fails here');
    const card = picked(app).locator('.map-fail-card');
    await expect(card.locator('.map-fail-name')).toHaveText('limiter > blocks the sixth');
    await expect(card.locator('.map-fail-where')).toHaveText('rateLimit.test.ts, line 4');
    await expect(card.locator('.map-fail-message')).toHaveText('AssertionError: expected 200 to be 429');
    await card.getByRole('button', { name: 'Open the failing test, line 4' }).click();
    await expect(app.tab('rateLimit.test.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(caret(app, 4)).toBeVisible();

    // Dependencies and Calls: the box of the limiter fails; the file of the test that uses it too.
    await backToMap(app);
    await showTab(app, 'Dependencies');
    await expect(button(panel(app), 'rateLimit.ts')).toHaveAccessibleName(
      'rateLimit.ts, changed in this task, a test fails here',
    );
    await expect(button(panel(app), 'rateLimit.ts')).toContainText('a test fails here');
    await expect(map(app).locator('.map-title-fail')).toHaveText(' · 1 test fails in these files');
    await showTab(app, 'Calls');
    await expect(button(panel(app), 'loginLimiter')).toHaveClass(/failing/);
    await expect(button(panel(app), 'rateLimit.test.ts')).toHaveAccessibleName(
      /^rateLimit\.test\.ts, new in this task, a test fails here(, changed by you, not committed)?, uses loginLimiter$/,
    );
    // "Show the failing tests in Checks" goes to the check that failed.
    await button(panel(app), 'loginLimiter').click();
    await picked(app).getByRole('button', { name: 'Show the failing tests in Checks' }).click();
    await expect(app.page).toHaveURL(/\/checks$/);
    await expect(app.page.locator('.checks-head h2')).toHaveText('Unit tests pass');

    // The flow: the steps whose lines the test fails at are marked, and the head line says which.
    await backToMap(app);
    await showTab(app, 'Flow');
    await map(app).getByRole('button', { name: 'Ask agent to draw the flow' }).click();
    const chart = panel(app).getByRole('group', { name: 'Flow of loginLimiter' });
    await expect(button(chart, 'Over the limit?')).toHaveAccessibleName(
      'Over the limit?, step 2, changed in this task, a test fails here. Then yes: Respond 429; no: Check the password.',
    );
    await expect(button(chart, 'Over the limit?')).toContainText('line 3 · a test fails');
    await expect(map(app).locator('.map-title-fail')).toHaveText(' · tests fail at step 2');
    await app.turnEnds();

    // "Ask agent to fix" hands the test and its message to the task's agent.
    await button(chart, 'Over the limit?').click();
    await picked(app).getByRole('button', { name: 'Ask agent to fix' }).click();
    await expect(app.messages.last()).toHaveText(
      `Map, \`loginLimiter\` in \`${DEMO_FILE}\`\n\nThese tests fail here:\n- \`limiter > blocks the sixth\`, \`${TEST_FILE}\` line 4: AssertionError: expected 200 to be 429\n\nFind out why and fix it.`,
    );
    await expect(app.question).toBeVisible();
    await app.answer('Do not edit');
    await app.turnEnds();
  });

  test('MP-08 what the user changed and has not committed is marked apart, with the lines git counts; a commit takes the mark away', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const { folder } = await taskWithAnEdit(app, shop.dir);
    // The agent's change is not the user's: no ring.
    await backToMap(app);
    await expect(row(app, 'rateLimit.ts').locator('.map-ring')).toHaveCount(0);
    await expect(row(app, 'rateLimit.ts').locator('.map-tag')).toHaveText(/^\+\d+ −\d+$/);

    // The user changes a line of app.ts in the editor and saves it.
    await app.showView('Code');
    await app.openFile(APP_FILE);
    await app.typeAtEndOf('export const app = {', ' // checked by hand');
    await app.saveWithKeyboard();
    await expect(app.saved).toBeVisible();
    await backToMap(app);
    await expect(row(app, 'app.ts')).toContainText('yours, not committed');
    await expect(row(app, 'app.ts').locator('.map-tag').first()).toHaveText('+1 −1');
    await expect(button(panel(app), 'app.ts')).toHaveAccessibleName(
      'app.ts, changed in this task, changed by you, not committed',
    );
    // Only the definition the line is in.
    await expect(button(panel(app), 'const app')).toHaveAccessibleName(
      'const app, changed in this task, changed by you, not committed',
    );
    await expect(button(panel(app), 'function describe')).toHaveAccessibleName('function describe');
    await expect(map(app).locator('.map-title-soft')).toHaveText(' · 1 file with changes of yours not committed');
    await button(panel(app), 'app.ts').click();
    await expect(picked(app)).toContainText('Changed by you, not committed');
    await expect(picked(app)).toContainText('Changed in this task, +1 −1');
    await showTab(app, 'Dependencies');
    await expect(button(panel(app), 'app.ts')).toHaveAccessibleName(/changed by you, not committed/);
    await expect(button(panel(app), 'app.ts').locator('.map-ring')).toHaveCount(1);

    // Committed: the mark goes; what the task changed stays.
    // The core reads git at its own moments; a commit that meets its lock is tried again.
    const git = async (...args: string[]) => {
      for (let tries = 0; ; tries++) {
        try {
          return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
            cwd: folder,
            stdio: 'pipe',
          });
        } catch (error) {
          if (tries >= 20 || !String((error as { stderr?: Buffer }).stderr ?? '').includes('.lock')) throw error;
          await app.page.waitForTimeout(100);
        }
      }
    };
    await git('add', '-A');
    await git('commit', '-q', '-m', 'Limit sign-ins');
    await app.showView('Code');
    await backToMap(app);
    await showTab(app, 'Modules');
    await expect(row(app, 'app.ts').locator('.map-ring')).toHaveCount(0);
    await expect(button(panel(app), 'app.ts')).toHaveAccessibleName('app.ts, changed in this task');
    await expect(map(app).locator('.map-title-soft')).toHaveCount(0);
  });

  test('MP-09 the stops of the flow’s main path are numbered on every tab, and a file changed after the drawing is named', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const { folder } = await taskWithAnEdit(app, shop.dir);
    await backToMap(app);
    await showTab(app, 'Flow');
    await map(app).getByRole('button', { name: 'Ask agent to draw the flow' }).click();
    await expect(panel(app).locator('.map-step')).toHaveCount(4);
    await app.turnEnds();

    // The path at the foot: each stop by its number, the definition it is in, and the answers taken.
    await showTab(app, 'Modules');
    const path = map(app).getByRole('navigation', { name: 'Path of loginLimiter' });
    await expect(path.locator('li')).toHaveText([
      '1Request to POST /login →',
      '2loginLimiter → no →',
      '3Check the password',
    ]);
    await expect(map(app).locator('.map-title .fine')).toHaveText(
      `The numbers follow loginLimiter, as ${AGENT} drew its flow.`,
    );
    await expect(button(panel(app), 'const loginLimiter')).toHaveAccessibleName(
      'const loginLimiter, changed in this task, step 2 of the path',
    );
    await expect(button(panel(app), 'const loginLimiter').locator('.map-no')).toHaveText('2');
    await expect(map(app).getByRole('region', { name: 'Marks' })).toContainText('A stop on the path of loginLimiter');
    await showTab(app, 'Dependencies');
    await expect(button(panel(app), 'rateLimit.ts')).toHaveAccessibleName(
      'rateLimit.ts, changed in this task, step 2 of the path',
    );
    await showTab(app, 'Calls');
    await expect(button(panel(app), 'loginLimiter').locator('.map-no')).toHaveText('2');

    // A stop of the path picks its step in the flow.
    await path.getByRole('button', { name: 'loginLimiter' }).click();
    await expect(tab(app, 'Flow')).toHaveAttribute('aria-selected', 'true');
    await expect(picked(app).locator('.map-kicker')).toHaveText('Step 2 · picked');

    // The file is written after the flow was drawn: the head line and the step say so.
    writeIn(folder, DEMO_FILE, `${readIn(folder, DEMO_FILE)}\n// one more line\n`);
    await app.showView('Code');
    await backToMap(app);
    await expect(map(app).locator('.map-title .fine')).toContainText('rateLimit.ts changed since then.');
    await panel(app)
      .getByRole('button', { name: /^Over the limit\?/ })
      .click();
    await expect(picked(app)).toContainText('rateLimit.ts changed since the flow was drawn');
  });
});

test.describe('Map: what is shown, and asking another agent', () => {
  test.use({ twoAgents: true });

  test('MP-10 files the task did not change can be left out, and the ▾ asks another agent to explain, in a new chat', async ({
    app,
    project,
  }) => {
    const second = 'Second practice agent';
    const shop = await project();
    await taskWithAnEdit(app, shop.dir);
    await backToMap(app);
    const all = map(app).getByRole('checkbox', { name: 'Show files the task did not change' });

    // Around the change: app.ts, which imports it. Left out, and back.
    await expect(panel(app).locator('.map-file')).toHaveText(['app.ts', 'rateLimit.ts']);
    await all.uncheck();
    await expect(panel(app).locator('.map-file')).toHaveText(['rateLimit.ts']);
    await expect(panel(app).locator('.map-folder-name')).toHaveText(['src/middleware/']);
    await showTab(app, 'Dependencies');
    await expect(panel(app).locator('.map-node')).toHaveCount(1);
    await expect(panel(app)).toContainText('1 box of a file the task did not change is left out.');
    await expect(map(app).getByRole('heading', { level: 2 })).toHaveText(
      'No file the map can see needs rateLimit.ts; it needs nothing the map can see',
    );
    // The choice is kept, for every task.
    await app.page.reload();
    await expect(map(app).getByRole('checkbox', { name: 'Show files the task did not change' })).not.toBeChecked();
    await all.check();
    await showTab(app, 'Dependencies');
    await expect(button(panel(app), 'app.ts')).toBeVisible();
    await expect(button(panel(app), 'app.ts')).toHaveClass(/grey/);

    // The ▾ beside "Ask agent to explain these links": another agent, in a chat of its own that only reads.
    await map(app).getByRole('button', { name: 'Ask another agent to explain these links' }).click();
    await app.page
      .getByRole('menu')
      .getByRole('menuitem', { name: `Ask ${second} to explain these links, in a new chat`, exact: true })
      .click();
    const pane = app.page.getByRole('complementary', { name: `Conversation with ${second}` });
    await expect(pane.locator('.bubble').last()).toContainText(`Map, the dependencies of \`${DEMO_FILE}\``);
    await expect(pane.getByRole('region', { name: 'What this chat may do' })).toContainText('This chat only reads');
    // The task's own conversation was not asked.
    await pane
      .getByRole('group', { name: 'Chats of this task' })
      .getByRole('button', { name: /^Main chat / })
      .click();
    await expect(app.messages.filter({ hasText: 'Map, the dependencies of' })).toHaveCount(0);
  });
});
