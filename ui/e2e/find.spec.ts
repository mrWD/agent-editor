import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import {
  AGENT,
  APP_FILE,
  DEMO_FILE,
  expect,
  readIn,
  test,
  unique,
  writeIn,
  type App,
  type Project,
} from './support/fixtures';

/**
 * Find in the whole project: the panel beside the code that ⇧⌘F opens, what
 * it finds and how it is gone through, and replacing what was found.
 *
 * The project of these tests holds the word "limit" ten times in three files:
 * six times in src/app.ts, once in src/limits/config.ts, three times in
 * src/middleware/rateLimit.ts.
 */

const CONFIG_FILE = 'src/limits/config.ts';
const FIND_KEY = 'ControlOrMeta+Shift+f';

const panel = (app: App) => app.files.getByRole('search', { name: 'Find in the project' });
const box = (app: App) => panel(app).getByRole('textbox', { name: 'Find in the project' });
const replaceBox = (app: App) => panel(app).getByRole('textbox', { name: 'Replace with' });
const summary = (app: App) => panel(app).locator('.find-summary');
const results = (app: App) => panel(app).getByRole('tree', { name: 'Results' });
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
/** The row of a file with matches, and the rows of matches: all of them, or those of one file. */
const fileRow = (app: App, path: string) =>
  results(app).getByRole('treeitem', { name: new RegExp(`^${escaped(path)}, \\d+ results?$`) });
const matchRows = (app: App, path?: string) =>
  results(app).locator(path ? `.find-match[data-path="${path}"]` : '.find-match');
const matchRow = (app: App, path: string, line: number) =>
  matchRows(app, path).filter({ hasText: new RegExp(`^Line ${line}, `) });
/** A button that shows on a row when the row is pointed at. A screen reader finds the same in the row's menu. */
const onRow = (row: Locator, label: string) => row.locator(`button[aria-label="${label}"]`);
const toggle = (app: App, name: string) => panel(app).getByRole('button', { name, exact: true });
const findSeg = (app: App) => app.files.getByRole('button', { name: 'Find in the project', exact: true });
const line = (app: App, number: number) => app.editor.locator('.cm-line').nth(number - 1);
/** A double click on the first word of a line of the demo file, which is indented by two spaces: the word is selected. */
const selectFirstWord = (app: App, number: number) => line(app, number).dblclick({ position: { x: 30, y: 9 } });
/** How a screen reader names each of these rows. */
const namesOf = (rows: Locator) => rows.locator('.sr-only').allTextContents();
const menu = (app: App) => app.page.getByRole('menu');
const item = (app: App, name: string) => menu(app).getByRole('menuitem', { name, exact: true });

/** The open menu as a line of text: the names of its items, with "|" for a separator. */
async function shape(app: App): Promise<string> {
  await expect(menu(app)).toBeVisible();
  const rows = await menu(app)
    .locator('.menu-label, [role="separator"]')
    .evaluateAll((all) => all.map((el) => (el.getAttribute('role') === 'separator' ? '|' : (el.textContent ?? ''))));
  return rows.join(' ');
}

/** Gives the page a clipboard of its own, so no test touches the clipboard of the machine it runs on. */
async function ownClipboard(page: Page) {
  await page.addInitScript(() => {
    let held = '';
    const own = {
      writeText: (next: string) => {
        held = next;
        return Promise.resolve();
      },
      readText: () => Promise.resolve(held),
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => own });
    (window as unknown as { copied: () => string }).copied = () => held;
  });
}
const copied = (app: App) => app.page.evaluate(() => (window as unknown as { copied: () => string }).copied());

async function taskIn(app: App, project: () => Promise<Project>, text = 'Describe the limiter') {
  const shop = await project();
  await app.openHome();
  const taskId = await app.createTask({ text: unique(text), folder: shop.dir });
  return { shop, taskId, folder: await app.folderOf(taskId) };
}

/** Opens the search with its key and looks for something. */
async function find(app: App, query: string) {
  await app.page.keyboard.press(FIND_KEY);
  await expect(box(app)).toBeFocused();
  await box(app).fill(query);
}

/** What is selected in the box that has the keyboard. */
const selectedInBox = (target: Locator) =>
  target.evaluate((el) => {
    const input = el as HTMLInputElement;
    return input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0);
  });
/** What is selected in the code. */
const selectedCode = (app: App) => app.page.evaluate(() => window.getSelection()?.toString() ?? '');

test.describe('Find in the whole project', () => {
  test('FP-01 the key opens the search beside the code from anywhere in the task, with the selection as what to look for', async ({
    app,
    project,
  }) => {
    await taskIn(app, project);
    await expect(panel(app)).toBeHidden();
    await expect(findSeg(app)).toHaveAttribute('aria-pressed', 'false');

    // From the code, with a word selected: the word is looked for at once.
    await app.openFile(DEMO_FILE);
    await selectFirstWord(app, 3);
    await app.page.keyboard.press(FIND_KEY);
    await expect(panel(app)).toBeVisible();
    await expect(findSeg(app)).toHaveAttribute('aria-pressed', 'true');
    await expect(box(app)).toBeFocused();
    await expect(box(app)).toHaveValue('limit');
    expect(await selectedInBox(box(app))).toBe('limit');
    await expect(summary(app)).toHaveText('10 results in 3 files');
    await expect(results(app).getByRole('treeitem', { level: 1 })).toHaveCount(3);
    // What is in the box is selected, so typing looks for something else.
    await app.page.keyboard.type('windowMs');
    await expect(summary(app)).toHaveText('1 result in 1 file');
    await expect(matchRow(app, DEMO_FILE, 2).locator('mark')).toHaveText('windowMs');

    // From a terminal: the key is not left to the program that runs there.
    await app.openTerminal();
    await app.bottom.getByRole('textbox', { name: 'Terminal input' }).first().focus();
    await app.page.keyboard.press(FIND_KEY);
    await expect(box(app)).toBeFocused();
    expect(await selectedInBox(box(app))).toBe('windowMs');

    // From the box of the conversation, with the files folded away: they come back.
    await app.messageBox.focus();
    await app.page.keyboard.press('ControlOrMeta+b');
    await expect(app.files).toBeHidden();
    await app.page.keyboard.press(FIND_KEY);
    await expect(box(app)).toBeFocused();
    await expect(app.messageBox).toHaveValue('');

    // From another view: the code comes to the front.
    await app.showView('Changes');
    await expect(app.files).toBeHidden();
    await app.page.keyboard.press(FIND_KEY);
    await expect(app.page).toHaveURL(/\/code$/);
    await expect(box(app)).toBeFocused();
    await expect(summary(app)).toHaveText('1 result in 1 file');
    // The terminal under the code takes the keyboard as its view comes back, a frame later, and the
    // search takes it back the frame after that. Nobody presses a key that fast; the test could.
    await app.page.evaluate(
      () =>
        new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))),
    );
    await expect(box(app)).toBeFocused();

    // Under the search over everything the key does nothing: that search has the keyboard.
    await app.openSearch();
    await app.page.keyboard.press(FIND_KEY);
    await expect(app.searchBox).toBeFocused();
    await app.page.keyboard.press('Escape');
    await expect(app.palette).toBeHidden();
    await box(app).focus();

    // Escape gives the keyboard back to the code; the button in the head goes back to the tree.
    await app.page.keyboard.press('Escape');
    await expect(app.editor).toBeFocused();
    await findSeg(app).click();
    await expect(panel(app)).toBeHidden();
    await expect(app.files.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-pressed', 'true');
    // Asked for again, it is as it was left.
    await findSeg(app).click();
    await expect(box(app)).toBeFocused();
    await expect(box(app)).toHaveValue('windowMs');
  });

  test('FP-02 letter case, whole words and expressions narrow the search; so do the files that are named', async ({
    app,
    project,
  }) => {
    await taskIn(app, project);
    await find(app, 'Limit');
    await expect(summary(app)).toHaveText('10 results in 3 files');

    for (const name of ['Match the letter case', 'Whole words only', 'Regular expression']) {
      await expect(toggle(app, name)).toHaveAttribute('aria-pressed', 'false');
    }
    // "Limit" with a capital is in loginLimiter and rateLimit only.
    await toggle(app, 'Match the letter case').click();
    await expect(toggle(app, 'Match the letter case')).toHaveAttribute('aria-pressed', 'true');
    await expect(summary(app)).toHaveText('5 results in 2 files');
    await toggle(app, 'Match the letter case').click();
    // The word "limit" stands alone once.
    await toggle(app, 'Whole words only').click();
    await expect(summary(app)).toHaveText('1 result in 1 file');
    await expect(matchRow(app, DEMO_FILE, 3)).toBeVisible();
    await toggle(app, 'Whole words only').click();
    await expect(summary(app)).toHaveText('10 results in 3 files');

    // An expression, with the start of a line in it.
    await toggle(app, 'Regular expression').click();
    await box(app).fill('^export const (\\w+) = ');
    await expect(summary(app)).toHaveText('3 results in 3 files');
    await expect(matchRow(app, CONFIG_FILE, 1).locator('mark')).toHaveText('export const limits = ');
    // One that cannot be read says why, next to the box, and nothing is listed as if it were found.
    await box(app).fill('limit(');
    await expect(panel(app).getByRole('alert')).toHaveText('This expression cannot be read: unclosed group.');
    await expect(box(app)).toHaveAttribute('aria-invalid', 'true');
    await expect(results(app)).toBeHidden();
    await expect(summary(app)).toBeHidden();
    // As plain text the same thing is fine.
    await toggle(app, 'Regular expression').click();
    await expect(panel(app).getByRole('alert')).toBeHidden();
    await expect(summary(app)).toHaveText('1 result in 1 file');

    // Only the files that are named are read.
    await box(app).fill('limit');
    await panel(app).getByRole('button', { name: 'Files', exact: true }).click();
    const only = panel(app).getByRole('textbox', { name: 'Files to read' });
    const not = panel(app).getByRole('textbox', { name: 'Files to leave out' });
    await only.fill('src/limits, *.md');
    await expect(summary(app)).toHaveText('1 result in 1 file');
    await expect(fileRow(app, CONFIG_FILE)).toBeVisible();
    await only.fill('*.{ts,md}');
    await not.fill('src/middleware');
    await expect(summary(app)).toHaveText('7 results in 2 files');
    await not.fill('*.ts');
    await expect(summary(app)).toHaveText('Nothing found for “limit”. Only the files you named were read.');
    // A pattern that cannot be read says so next to its own box.
    await not.fill('{');
    await expect(panel(app).getByRole('alert')).toContainText('“{” is not a pattern of file names');
    await expect(not).toHaveAttribute('aria-invalid', 'true');
    await not.fill('');
    await only.fill('');
    await expect(summary(app)).toHaveText('10 results in 3 files');
  });

  test('FP-03 what was found is listed file by file; a click or Enter opens the file with the match selected', async ({
    app,
    project,
  }) => {
    const { folder } = await taskIn(app, project);
    await app.page.keyboard.press(FIND_KEY);
    await expect(summary(app)).toHaveText(
      'Type what to look for. Every file of the project is read, except what git ignores.',
    );
    await expect(results(app)).toBeHidden();
    await box(app).fill('no such thing anywhere');
    await expect(summary(app)).toHaveText('Nothing found for “no such thing anywhere”.');

    // Files that git ignores and files that are not text are not read.
    writeIn(folder, 'ignored.log', 'limit\n');
    await box(app).fill('limit');
    await expect(summary(app)).toHaveText('10 results in 3 files');
    expect(await namesOf(results(app).getByRole('treeitem', { level: 1 }))).toEqual([
      `${APP_FILE}, 6 results`,
      `${CONFIG_FILE}, 1 result`,
      `${DEMO_FILE}, 3 results`,
    ]);
    await expect(fileRow(app, DEMO_FILE).locator('.find-count')).toHaveText('3');
    expect(await namesOf(matchRows(app, DEMO_FILE))).toEqual([
      'Line 1, column 19: export const loginLimiter = rateLimit({',
      'Line 1, column 33: export const loginLimiter = rateLimit({',
      'Line 3, column 3: limit: 5,',
    ]);
    // What is drawn is cut to the pane: a long lead gives way, so the match is in sight.
    await expect(matchRows(app, DEMO_FILE).locator('.find-text')).toHaveText([
      '…const loginLimiter = rateLimit({',
      '…loginLimiter = rateLimit({',
      'limit: 5,',
    ]);
    await expect(matchRows(app, DEMO_FILE).locator('mark')).toHaveText(['Limit', 'Limit', 'limit']);

    // A file folds its matches away and shows them again.
    await fileRow(app, APP_FILE).click();
    await expect(fileRow(app, APP_FILE)).toHaveAttribute('aria-expanded', 'false');
    await expect(matchRows(app)).toHaveCount(4);
    await fileRow(app, APP_FILE).click();
    await expect(matchRows(app)).toHaveCount(10);

    // A click opens the file at the line, with the match selected.
    await matchRow(app, DEMO_FILE, 3).click();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toBeFocused();
    await expect(app.page.getByText('Line 3, column 8')).toBeVisible();
    expect(await selectedCode(app)).toBe('limit');

    // The keyboard: down from the box into the list, through the rows, Enter opens.
    await app.page.keyboard.press(FIND_KEY);
    await app.page.keyboard.press('ArrowDown');
    await expect(fileRow(app, APP_FILE)).toBeFocused();
    await app.page.keyboard.press('ArrowLeft');
    await expect(fileRow(app, APP_FILE)).toHaveAttribute('aria-expanded', 'false');
    await app.page.keyboard.press('ArrowDown');
    await expect(fileRow(app, CONFIG_FILE)).toBeFocused();
    await app.page.keyboard.press('ArrowUp');
    await app.page.keyboard.press('ArrowRight');
    await expect(fileRow(app, APP_FILE)).toHaveAttribute('aria-expanded', 'true');
    await app.page.keyboard.press('ArrowRight');
    await expect(matchRows(app, APP_FILE).first()).toBeFocused();
    await app.page.keyboard.press('ArrowDown');
    await expect(matchRows(app, APP_FILE).nth(1)).toBeFocused();
    await app.page.keyboard.press('End');
    await expect(matchRow(app, DEMO_FILE, 3)).toBeFocused();
    await app.page.keyboard.press('Home');
    await expect(fileRow(app, APP_FILE)).toBeFocused();
    // Above the first row is the box.
    await app.page.keyboard.press('ArrowUp');
    await expect(box(app)).toBeFocused();
    await app.page.keyboard.press('ArrowDown');
    await app.page.keyboard.press('ArrowDown');
    await app.page.keyboard.press('ArrowDown');
    await app.page.keyboard.press('Enter');
    await expect(app.tab('app.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toBeFocused();
    // The second match of the first line: "Limit" in "rateLimit".
    await expect(app.page.getByText('Line 1, column 53')).toBeVisible();
    expect(await selectedCode(app)).toBe('Limit');

    // The list is one stop for Tab, and Escape in it goes back to the code.
    await app.page.keyboard.press(FIND_KEY);
    await app.page.keyboard.press('ArrowDown');
    await app.page.keyboard.press('Escape');
    await expect(app.editor).toBeFocused();
  });

  test('FP-04 more than the list holds is said, and a very long line is shown around its match', async ({
    app,
    project,
  }) => {
    const { folder } = await taskIn(app, project);
    writeIn(folder, 'many.txt', 'zebra zebra\n'.repeat(1050));
    writeIn(folder, 'long.min.js', `${'a=1;'.repeat(600)}var zebra=2;${'b=3;'.repeat(600)}\n`);
    await find(app, 'zebra');
    await expect(summary(app)).toHaveText(
      '2000 results in 2 files. The first 2000 results are shown: narrow the search to see the rest',
    );
    await expect(matchRows(app, 'long.min.js')).toHaveAccessibleName(
      /^Line 1, column 2405: …(a=1;){9}var zebra=2;(b=3;)+…$/,
    );
    // Narrowed, everything fits and nothing more is said.
    await panel(app).getByRole('button', { name: 'Files', exact: true }).click();
    await panel(app).getByRole('textbox', { name: 'Files to read' }).fill('*.js');
    await expect(summary(app)).toHaveText('1 result in 1 file');
    // The match is where it was found, however long the line.
    await matchRows(app, 'long.min.js').click();
    await expect(app.tab('long.min.js')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 1, column 2410')).toBeVisible();
    expect(await selectedCode(app)).toBe('zebra');
  });

  test('FP-05 the search of a task is kept while the user looks at other files, views and tasks', async ({
    app,
    project,
  }) => {
    const { shop, taskId } = await taskIn(app, project);
    await find(app, 'limit');
    await toggle(app, 'Whole words only').click();
    await expect(summary(app)).toHaveText('1 result in 1 file');
    await matchRow(app, DEMO_FILE, 3).click();
    await expect(app.editor).toBeFocused();
    await app.openTerminal();
    await expect(summary(app)).toHaveText('1 result in 1 file');

    await app.showView('Changes');
    await app.showView('Code');
    await expect(box(app)).toHaveValue('limit');
    await expect(matchRow(app, DEMO_FILE, 3)).toBeVisible();

    // Another task has a search of its own, which starts empty and closed.
    await app.goHome();
    const other = await app.createTask({ text: unique('Look at the orders'), project: shop.name });
    await expect(panel(app)).toBeHidden();
    await app.page.keyboard.press(FIND_KEY);
    await expect(box(app)).toHaveValue('');
    await box(app).fill('orders');
    await expect(fileRow(app, APP_FILE)).toBeVisible();

    await app.openTask(taskId);
    await expect(box(app)).toHaveValue('limit');
    await expect(toggle(app, 'Whole words only')).toHaveAttribute('aria-pressed', 'true');
    await expect(summary(app)).toHaveText('1 result in 1 file');
    // Coming back does not take the keyboard into the box.
    await expect(box(app)).not.toBeFocused();
    await app.openTask(other);
    await expect(box(app)).toHaveValue('orders');
  });

  test('FP-06 the search reads what is saved, says so when files have unsaved edits, and follows the disk', async ({
    app,
    project,
  }) => {
    const { folder } = await taskIn(app, project);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('limit: 5,', ' // quokka');
    await expect(app.notSaved).toBeVisible();

    await find(app, 'quokka');
    await expect(summary(app)).toHaveText('Nothing found for “quokka”.');
    const note = panel(app).locator('.find-note');
    await expect(note).toContainText('rateLimit.ts has edits that are not saved. The search reads what is saved.');
    await note.getByRole('button', { name: 'Save it' }).click();
    await expect(summary(app)).toHaveText('1 result in 1 file');
    await expect(note).toBeHidden();
    expect(readIn(folder, DEMO_FILE)).toContain('limit: 5, // quokka');

    // What another program writes shows without asking again.
    writeIn(folder, 'README.md', '# Shop\n\nThe quokka is here too.\n');
    await expect(summary(app)).toHaveText('2 results in 2 files');
    await expect(matchRow(app, 'README.md', 3)).toBeVisible();
  });
});

test.describe('Replacing what was found', () => {
  test('FP-10 one match, or all of a file, is replaced at once; the open editor shows it and the lines are the user’s', async ({
    app,
    project,
  }) => {
    const { folder } = await taskIn(app, project);
    await app.openFile(DEMO_FILE);
    await find(app, 'login');
    await expect(summary(app)).toHaveText('4 results in 3 files');
    await expect(replaceBox(app)).toBeHidden();
    // Without something to replace with, the rows offer no replace.
    await matchRow(app, CONFIG_FILE, 1).hover();
    await expect(onRow(panel(app), 'Replace this match')).toHaveCount(0);

    await panel(app).getByRole('button', { name: 'Replace', exact: true }).click();
    await replaceBox(app).fill('signin');
    await matchRow(app, CONFIG_FILE, 1).hover();
    await onRow(matchRow(app, CONFIG_FILE, 1), 'Replace this match').click();
    await expect(panel(app).locator('.find-told')).toHaveText('Replaced 1 match in 1 file.');
    await expect(summary(app)).toHaveText('3 results in 2 files');
    expect(readIn(folder, CONFIG_FILE)).toBe('export const limits = { signin: 5, search: 30 };\n');

    // All of the file that is open in the editor: the editor shows the new text.
    await fileRow(app, DEMO_FILE).hover();
    await onRow(fileRow(app, DEMO_FILE), `Replace all in ${DEMO_FILE}`).click();
    await expect(summary(app)).toHaveText('2 results in 1 file');
    await expect(line(app, 1)).toHaveText('export const signinLimiter = rateLimit({');
    await expect(app.saved).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toContain('export const signinLimiter = rateLimit({');

    // Both files count as changed by the user.
    await app.files.getByRole('button', { name: 'Changed 2' }).click();
    const changed = app.files.getByRole('button', { name: new RegExp(`^${escaped(DEMO_FILE)}`) });
    await expect(changed.getByLabel('Changed by you')).toBeVisible();
    await expect(changed.getByLabel(`Changed by ${AGENT}`)).toHaveCount(0);
    // And the agent will be told of them.
    await expect(app.conversation).toContainText(CONFIG_FILE);
  });

  test('FP-11 a replace of more than one file asks first; an expression puts what its groups caught into the replacement', async ({
    app,
    project,
  }) => {
    const { folder } = await taskIn(app, project);
    await find(app, 'Limiter');
    await toggle(app, 'Match the letter case').click();
    await expect(summary(app)).toHaveText('3 results in 2 files');
    await panel(app).getByRole('button', { name: 'Replace', exact: true }).click();
    await replaceBox(app).fill('Guard');

    await panel(app).getByRole('button', { name: 'Replace all', exact: true }).click();
    const question = panel(app).getByRole('group', { name: 'Replace 3 matches in 2 files?' });
    await expect(question).toContainText('Replace 3 matches in 2 files? They become Guard.');
    await expect(question.getByRole('button', { name: 'Replace', exact: true })).toBeFocused();
    // "No" changes nothing.
    await question.getByRole('button', { name: 'Leave them' }).click();
    await expect(question).toBeHidden();
    expect(readIn(folder, DEMO_FILE)).toContain('loginLimiter');
    await expect(summary(app)).toHaveText('3 results in 2 files');
    // Escape is a "no" too, and Enter in the box asks again.
    await replaceBox(app).press('Enter');
    await expect(question).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(question).toBeHidden();
    await expect(box(app)).toBeFocused();

    await panel(app).getByRole('button', { name: 'Replace all', exact: true }).click();
    await question.getByRole('button', { name: 'Replace', exact: true }).click();
    await expect(panel(app).locator('.find-told')).toHaveText('Replaced 3 matches in 2 files.');
    await expect(summary(app)).toHaveText('Nothing found for “Limiter”.');
    expect(readIn(folder, DEMO_FILE)).toContain('export const loginGuard = rateLimit({');
    expect(readIn(folder, APP_FILE)).toContain("import { loginGuard } from './middleware/rateLimit';");
    expect(readIn(folder, APP_FILE)).toContain('export const app = { loginGuard, limits, addOrder, listOrders };');

    // An expression: the two sides of each pair change places.
    await toggle(app, 'Match the letter case').click();
    await toggle(app, 'Regular expression').click();
    await box(app).fill('(\\w+): (\\d+)');
    await expect(fileRow(app, CONFIG_FILE)).toHaveAccessibleName(`${CONFIG_FILE}, 2 results`);
    await expect(panel(app)).toContainText('$1 is what the first group of the expression caught.');
    await replaceBox(app).fill('$2: "$1"');
    await fileRow(app, CONFIG_FILE).hover();
    await onRow(fileRow(app, CONFIG_FILE), `Replace all in ${CONFIG_FILE}`).click();
    await expect(panel(app).locator('.find-told')).toHaveText('Replaced 2 matches in 1 file.');
    expect(readIn(folder, CONFIG_FILE)).toBe('export const limits = { 5: "login", 30: "search" };\n');
  });

  test('FP-12 a file with unsaved edits is left as it is, and the reason is said', async ({ app, project }) => {
    const { folder } = await taskIn(app, project);
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('limit: 5,', ' // mine');
    await expect(app.notSaved).toBeVisible();

    await find(app, 'loginLimiter');
    await expect(summary(app)).toHaveText('3 results in 2 files');
    await panel(app).getByRole('button', { name: 'Replace', exact: true }).click();
    await replaceBox(app).fill('guard');
    // One file is left to write, so nothing is asked.
    await replaceBox(app).press('Enter');
    const told = panel(app).locator('.find-told');
    await expect(told.getByRole('status')).toHaveText('Replaced 2 matches in 1 file.');
    await expect(told.getByRole('alert')).toHaveText(
      `${DEMO_FILE} has edits that are not saved, so it was left as it is. Save it and replace again.`,
    );
    expect(readIn(folder, APP_FILE)).toContain('export const app = { guard, limits, addOrder, listOrders };');
    // Neither the disk nor the editor lost anything.
    expect(readIn(folder, DEMO_FILE)).toContain('export const loginLimiter = rateLimit({');
    expect(readIn(folder, DEMO_FILE)).not.toContain('// mine');
    await expect(line(app, 3)).toHaveText('  limit: 5, // mine');
    await expect(app.notSaved).toBeVisible();
    await expect(summary(app)).toHaveText('1 result in 1 file');

    // Saved, it is replaced like any other.
    await panel(app).locator('.find-note').getByRole('button', { name: 'Save it' }).click();
    await expect(app.saved).toBeVisible();
    await panel(app).getByRole('button', { name: 'Replace all', exact: true }).click();
    await expect(told.getByRole('status')).toHaveText('Replaced 1 match in 1 file.');
    await expect(line(app, 1)).toHaveText('export const guard = rateLimit({');
    await expect(line(app, 3)).toHaveText('  limit: 5, // mine');
    expect(readIn(folder, DEMO_FILE)).toBe(
      'export const guard = rateLimit({\n  windowMs: 60 * 1000,\n  limit: 5, // mine\n});\n',
    );
  });
});

test.describe('The menus of the search', () => {
  test('FP-20 a line that was found and its file are opened, copied and left out of the list from their menus', async ({
    app,
    project,
  }) => {
    await ownClipboard(app.page);
    const { folder } = await taskIn(app, project);
    await find(app, 'limit');
    await expect(summary(app)).toHaveText('10 results in 3 files');

    await matchRow(app, DEMO_FILE, 3).click({ button: 'right' });
    await expect(menu(app)).toHaveAccessibleName(`Line 3 of ${DEMO_FILE}`);
    expect(await shape(app)).toBe(
      'Open | Copy the line Copy the path Copy the path from the project | Leave it out of the list',
    );
    await item(app, 'Copy the line').click();
    expect(await copied(app)).toBe('  limit: 5,');
    await matchRow(app, DEMO_FILE, 3).click({ button: 'right' });
    await item(app, 'Copy the path').click();
    expect(await copied(app)).toBe(`${folder}/${DEMO_FILE}`);
    await matchRow(app, DEMO_FILE, 3).click({ button: 'right' });
    await item(app, 'Leave it out of the list').click();
    await expect(summary(app)).toHaveText('9 results in 3 files');
    await expect(matchRows(app, DEMO_FILE)).toHaveCount(2);

    // The menu of a file, asked for from the keyboard.
    await fileRow(app, APP_FILE).focus();
    await app.page.keyboard.press('Shift+F10');
    await expect(menu(app)).toHaveAccessibleName(APP_FILE);
    expect(await shape(app)).toBe(
      'Open | Copy the path Copy the path from the project | Leave the file out of the list',
    );
    await app.page.keyboard.press('ArrowDown');
    await app.page.keyboard.press('ArrowDown');
    await app.page.keyboard.press('Enter');
    expect(await copied(app)).toBe(APP_FILE);
    await fileRow(app, APP_FILE).click({ button: 'right' });
    await item(app, 'Leave the file out of the list').click();
    await expect(summary(app)).toHaveText('3 results in 2 files');
    await expect(fileRow(app, APP_FILE)).toHaveCount(0);
    // The key that deletes leaves a row out too, and the keyboard stays in the list.
    await fileRow(app, CONFIG_FILE).focus();
    await app.page.keyboard.press('Delete');
    await expect(summary(app)).toHaveText('2 results in 1 file');
    await expect(fileRow(app, DEMO_FILE)).toBeFocused();

    // What was left out comes back when asked, and by itself with the next search for something else.
    const left = panel(app).locator('.find-note', { hasText: '3 entries were left out of the list.' });
    await left.getByRole('button', { name: 'Bring them back' }).click();
    await expect(summary(app)).toHaveText('10 results in 3 files');

    // "Open" opens the file at its first match; with something to replace with, the menus replace.
    await fileRow(app, DEMO_FILE).click({ button: 'right' });
    await item(app, 'Open').click();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 1, column 24')).toBeVisible();
    await panel(app).getByRole('button', { name: 'Replace', exact: true }).click();
    await replaceBox(app).fill('cap');
    await matchRow(app, CONFIG_FILE, 1).click({ button: 'right' });
    expect(await shape(app)).toMatch(/^Open \| Replace \| Copy the line /);
    await item(app, 'Replace').click();
    await expect(panel(app).locator('.find-told')).toHaveText('Replaced 1 match in 1 file.');
    expect(readIn(folder, CONFIG_FILE)).toBe('export const caps = { login: 5, search: 30 };\n');
    await fileRow(app, DEMO_FILE).click({ button: 'right' });
    expect(await shape(app)).toMatch(/^Open \| Replace all in this file \| Copy the path /);
    await app.page.keyboard.press('Escape');
  });

  test('FP-21 a folder of the tree is looked through alone, and the code looks for its selection in the project', async ({
    app,
    project,
  }) => {
    await taskIn(app, project);
    await app.openFile(DEMO_FILE);
    const tree = (name: string) => app.files.getByRole('button', { name, exact: true });

    await tree('middleware').click({ button: 'right' });
    await item(app, 'Find in this folder…').click();
    await expect(box(app)).toBeFocused();
    await expect(panel(app).getByRole('textbox', { name: 'Files to read' })).toHaveValue('./src/middleware');
    await box(app).fill('limit');
    await expect(summary(app)).toHaveText('3 results in 1 file');
    // A file is not a place to look in.
    await findSeg(app).click();
    await app.files.getByRole('button', { name: /^rateLimit\.ts/ }).click({ button: 'right' });
    await expect(item(app, 'Open')).toBeVisible();
    await expect(item(app, 'Find in this folder…')).toHaveCount(0);
    await app.page.keyboard.press('Escape');

    // From the code, with a word selected.
    await selectFirstWord(app, 2);
    await line(app, 2).click({ button: 'right', position: { x: 30, y: 9 } });
    await expect(item(app, 'Find in the project…')).toContainText(/⇧⌘F|Ctrl\+Shift\+F/);
    await item(app, 'Find in the project…').click();
    await expect(box(app)).toBeFocused();
    await expect(box(app)).toHaveValue('windowMs');
    // The folder named before still narrows the search: it is in its box, for the user to see and take out.
    await expect(summary(app)).toHaveText('1 result in 1 file');
    // Without a selection the search opens as it was left.
    await line(app, 4).click({ button: 'right', position: { x: 300, y: 9 } });
    await item(app, 'Find in the project…').click();
    await expect(box(app)).toBeFocused();
    await expect(box(app)).toHaveValue('windowMs');
  });

  test('FP-22 a task nobody but the user works on is searched and replaced in the same way', async ({
    app,
    project,
  }) => {
    const plain = await project({ git: false });
    await app.openHome();
    await app.page.getByLabel('Agent', { exact: true }).selectOption({ label: 'No agent: I work by hand' });
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
    await app.page.getByLabel('Folder of the new project').fill(plain.dir);
    await app.page.getByRole('button', { name: 'Open', exact: true }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    await expect(app.files.getByRole('button', { name: 'src', exact: true })).toBeVisible();

    await find(app, 'limit');
    await expect(summary(app)).toHaveText('10 results in 3 files');
    await toggle(app, 'Whole words only').click();
    await panel(app).getByRole('button', { name: 'Replace', exact: true }).click();
    await replaceBox(app).fill('cap');
    await replaceBox(app).press('Enter');
    await expect(panel(app).locator('.find-told')).toHaveText('Replaced 1 match in 1 file.');
    expect(plain.read(DEMO_FILE)).toContain('  cap: 5,');
  });
});

test.describe('The search can be read and used without a mouse', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`FP-30 the search, its results and the question of a replace pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      await taskIn(app, project);
      await find(app, 'limit(');
      await toggle(app, 'Regular expression').click();
      await expect(panel(app).getByRole('alert')).toBeVisible();
      const problems = async () => {
        const found = await new AxeBuilder({ page: app.page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .include('section.files')
          .analyze();
        return found.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        );
      };
      expect.soft(await problems(), 'an expression that cannot be read').toEqual([]);

      await toggle(app, 'Regular expression').click();
      await box(app).fill('limit');
      await expect(summary(app)).toHaveText('10 results in 3 files');
      await panel(app).getByRole('button', { name: 'Files', exact: true }).click();
      await panel(app).getByRole('button', { name: 'Replace', exact: true }).click();
      await replaceBox(app).fill('cap');
      await panel(app).getByRole('button', { name: 'Replace all', exact: true }).click();
      await expect(panel(app).getByRole('group', { name: 'Replace 10 matches in 3 files?' })).toBeVisible();
      await fileRow(app, DEMO_FILE).focus();
      expect.soft(await problems(), 'results, with a replace that waits for a yes').toEqual([]);
    });
  }
});
