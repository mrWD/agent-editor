import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import {
  AGENT,
  AGENT_LINE,
  DEMO_FILE,
  DEMO_TEXT,
  expect,
  PLAIN_ANSWER,
  readIn,
  test,
  unique,
  writeIn,
  type App,
  type Project,
} from './support/fixtures';

/**
 * The context menu of the editor: what a right click opens in each part of
 * the interface, the keys that open and work it, and the system's own menu,
 * which is shown only in a box to type into.
 */

/** The menu that is open, and one of its items by its name. */
const menu = (app: App) => app.page.getByRole('menu');
const item = (app: App, name: string) => menu(app).getByRole('menuitem', { name, exact: true });
const rightClick = (target: Locator, position?: { x: number; y: number }) =>
  target.click({ button: 'right', position });

/** The open menu as a line of text: the names of its items, with "|" for a separator. */
async function shape(app: App): Promise<string> {
  await expect(menu(app)).toBeVisible();
  const rows = await menu(app)
    .locator('.menu-label, [role="separator"]')
    .evaluateAll((all) => all.map((el) => (el.getAttribute('role') === 'separator' ? '|' : (el.textContent ?? ''))));
  return rows.join(' ');
}

/**
 * Gives the page a clipboard of its own, so no test touches the clipboard of
 * the machine it runs on, and what was copied can be read back in every engine.
 */
async function ownClipboard(page: Page, holds = '') {
  await page.addInitScript((text) => {
    let held = text;
    const own = {
      writeText: (next: string) => {
        held = next;
        return Promise.resolve();
      },
      readText: () => Promise.resolve(held),
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => own });
    (window as unknown as { copied: () => string }).copied = () => held;
  }, holds);
}
const copied = (app: App) => app.page.evaluate(() => (window as unknown as { copied: () => string }).copied());

/**
 * Notes for every right click whether the page left it to the system's menu.
 * Read a moment after the click: the page answers it on its way up.
 */
async function watchSystemMenu(page: Page) {
  await page.addInitScript(() => {
    const seen = window as unknown as { systemMenus: boolean[] };
    seen.systemMenus = [];
    window.addEventListener('contextmenu', (event) => setTimeout(() => seen.systemMenus.push(!event.defaultPrevented)));
  });
}
/** Whether the last right click was left to the system's menu. */
const systemMenuShown = (app: App) =>
  app.page.evaluate(
    () =>
      new Promise<boolean>((done) =>
        setTimeout(() => done((window as unknown as { systemMenus: boolean[] }).systemMenus.at(-1) === true), 50),
      ),
  );

/** A line of the code, by its number from 1, and a point at its far end, where no word is. */
const line = (app: App, number: number) => app.editor.locator('.cm-line').nth(number - 1);
const pastTheText = { x: 420, y: 9 };
const treeRow = (app: App, name: string) =>
  app.files.getByRole('button', { name: new RegExp(`^${name.replace(/[.]/g, '\\.')}`) });
const openTabs = (app: App) => app.page.getByRole('group', { name: 'Open files' }).getByRole('tab');

async function taskIn(app: App, project: () => Promise<Project>, text = 'Describe the limiter') {
  const shop = await project();
  await app.openHome();
  const taskId = await app.createTask({ text: unique(text), folder: shop.dir });
  return { shop, taskId, folder: await app.folderOf(taskId) };
}

test.describe('The context menu itself', () => {
  test('CM-01 CM-02 a right click opens the menu of the editor, in groups, and the system’s menu stays away', async ({
    app,
    project,
  }) => {
    await watchSystemMenu(app.page);
    await taskIn(app, project);
    await app.openFile(DEMO_FILE);

    await rightClick(treeRow(app, 'rateLimit.ts'));
    await expect(menu(app)).toHaveAccessibleName(DEMO_FILE);
    expect(await shape(app)).toBe(
      'Open | New file… New folder… | Rename… | Copy the path Copy the path from the project | Add to your message | Fold every folder | Delete…',
    );
    expect(await systemMenuShown(app)).toBe(false);
    // A Mac selects the word under a right click; on the name of a file that mark says nothing and is taken away.
    expect(await app.page.evaluate(() => window.getSelection()?.toString())).toBe('');
    // What cannot be taken back stands last and is marked.
    await expect(item(app, 'Delete…')).toHaveClass(/danger/);

    // Escape closes it; so does a press anywhere else, a turn of the wheel, and a window of another size.
    await app.page.keyboard.press('Escape');
    await expect(menu(app)).toBeHidden();
    await rightClick(treeRow(app, 'rateLimit.ts'));
    await app.page.getByRole('heading', { name: 'Files' }).click();
    await expect(menu(app)).toBeHidden();
    await rightClick(treeRow(app, 'rateLimit.ts'));
    await expect(menu(app)).toBeVisible();
    await app.editor.hover();
    await app.page.mouse.wheel(0, 40);
    await expect(menu(app)).toBeHidden();
    await rightClick(treeRow(app, 'rateLimit.ts'));
    await expect(menu(app)).toBeVisible();
    await app.page.setViewportSize({ width: 1300, height: 860 });
    await expect(menu(app)).toBeHidden();

    // A right click somewhere else moves the menu there: one menu at a time.
    await rightClick(treeRow(app, 'rateLimit.ts'));
    await rightClick(app.tab('rateLimit.ts'));
    await expect(menu(app)).toHaveCount(1);
    expect(await shape(app)).toContain('Close the others');
    await app.page.keyboard.press('Escape');
  });

  test('CM-03 the menu is opened and worked from the keyboard, and gives the keyboard back', async ({
    app,
    project,
  }) => {
    await taskIn(app, project);
    await app.openFile(DEMO_FILE);
    const row = treeRow(app, 'rateLimit.ts');

    // Shift+F10 opens the menu of what has the keyboard, with the first item picked.
    await row.focus();
    await app.page.keyboard.press('Shift+F10');
    await expect(item(app, 'Open')).toBeFocused();
    await app.page.keyboard.press('ArrowDown');
    await expect(item(app, 'New file…')).toBeFocused();
    await app.page.keyboard.press('End');
    await expect(item(app, 'Delete…')).toBeFocused();
    await app.page.keyboard.press('ArrowDown');
    await expect(item(app, 'Open')).toBeFocused();
    await app.page.keyboard.press('ArrowUp');
    await expect(item(app, 'Delete…')).toBeFocused();
    await app.page.keyboard.press('Home');
    await expect(item(app, 'Open')).toBeFocused();
    // A letter jumps to the next item that starts with it.
    await app.page.keyboard.press('r');
    await expect(item(app, 'Rename…')).toBeFocused();
    await app.page.keyboard.press('c');
    await expect(item(app, 'Copy the path')).toBeFocused();
    await app.page.keyboard.press('c');
    await expect(item(app, 'Copy the path from the project')).toBeFocused();
    // Escape closes the menu and the keyboard is back on the row.
    await app.page.keyboard.press('Escape');
    await expect(menu(app)).toBeHidden();
    await expect(row).toBeFocused();

    // The Menu key does the same; Enter chooses.
    await app.page.keyboard.press('ContextMenu');
    await expect(item(app, 'Open')).toBeFocused();
    await app.page.keyboard.press('r');
    await app.page.keyboard.press('Enter');
    await expect(menu(app)).toBeHidden();
    await expect(app.files.getByRole('textbox', { name: `New name of ${DEMO_FILE}` })).toBeFocused();
    await app.page.keyboard.press('Escape');
  });

  test('CM-04 the menu stays inside the window, and an item that cannot be chosen says why', async ({
    app,
    project,
  }) => {
    await taskIn(app, project);
    // The projects rail is at the very foot of the window: its menu opens upwards.
    await rightClick(app.rail.locator('.rail-project.current').getByRole('link').first());
    await expect(menu(app)).toBeVisible();
    const box = (await menu(app).boundingBox())!;
    const view = app.page.viewportSize()!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(view.height);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width);
    await app.page.keyboard.press('Escape');

    // In the code with nothing selected, "Copy" is listed, cannot be chosen, and says what it waits for.
    await app.openFile(DEMO_FILE);
    await rightClick(line(app, 5), pastTheText);
    await expect(item(app, 'Copy')).toHaveAttribute('aria-disabled', 'true');
    await expect(item(app, 'Copy')).toHaveAccessibleDescription('Nothing is selected');
    // A press on it does nothing and leaves the menu open. (Forced: to the test such an item is not there to press.)
    await item(app, 'Copy').click({ force: true });
    await expect(menu(app)).toBeVisible();
    await app.page.keyboard.press('Escape');
  });

  test('CM-05 a box to type into keeps the system’s menu; where there is nothing to offer no menu opens', async ({
    app,
    project,
  }) => {
    await watchSystemMenu(app.page);
    await ownClipboard(app.page);
    await taskIn(app, project);

    // The message box: spelling and paste are the system's.
    await rightClick(app.messageBox);
    expect(await systemMenuShown(app)).toBe(true);
    await expect(menu(app)).toHaveCount(0);
    // The box a file is named in, inside the tree that has a menu of its own.
    await app.files.getByRole('button', { name: 'New file', exact: true }).click();
    await rightClick(app.files.getByRole('textbox', { name: 'Name of the new file' }));
    expect(await systemMenuShown(app)).toBe(true);
    await expect(menu(app)).toHaveCount(0);
    await app.page.keyboard.press('Escape');

    // Bare ground, a heading, an empty view: neither "Back / Reload" nor a menu of ours.
    await rightClick(app.page.getByRole('heading', { name: 'Files' }));
    expect(await systemMenuShown(app)).toBe(false);
    await expect(menu(app)).toHaveCount(0);
    await app.showView('Checks');
    await rightClick(app.page.getByRole('navigation', { name: 'Sections' }));
    expect(await systemMenuShown(app)).toBe(false);
    await expect(menu(app)).toHaveCount(0);

    // Text that is selected can still be copied, wherever it is.
    await app.showView('Code');
    const answer = app.answers.last();
    await answer.selectText();
    await rightClick(answer);
    await expect(item(app, 'Copy')).toBeVisible();
    // The text stays marked while the menu is open and has the keyboard, also after the pointer went over an item.
    const marked = () => app.page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(await marked()).toContain(PLAIN_ANSWER);
    await item(app, 'Copy').hover();
    expect(await marked()).toContain(PLAIN_ANSWER);
    await item(app, 'Copy').click();
    expect(await copied(app)).toContain(PLAIN_ANSWER);

    // Also while a button has the keyboard. A press on text then takes the keyboard from the button, and
    // WebKit takes the selection away with it before it asks for a menu: on Linux a click alone gives a
    // button the keyboard, so there this is every right click that follows one.
    await app.page.keyboard.press('Escape');
    await app.page.getByRole('button', { name: 'Hide the conversation' }).focus();
    await answer.selectText();
    await rightClick(answer);
    await expect(item(app, 'Copy')).toBeVisible();
    expect(await marked()).toContain(PLAIN_ANSWER);
    await app.page.keyboard.press('Escape');
  });
});

test.describe('The menus of the files and their tabs', () => {
  test('CM-10 the tree: new, rename, copy the path, and a delete that asks first', async ({ app, project }) => {
    await ownClipboard(app.page);
    const { folder } = await taskIn(app, project);
    await app.openFile(DEMO_FILE);

    await rightClick(treeRow(app, 'rateLimit.ts'));
    await item(app, 'Copy the path from the project').click();
    expect(await copied(app)).toBe(DEMO_FILE);
    await rightClick(treeRow(app, 'rateLimit.ts'));
    await item(app, 'Copy the path').click();
    expect(await copied(app)).toBe(path.join(folder, DEMO_FILE));

    // A new file asked for on a file goes next to it.
    await rightClick(treeRow(app, 'rateLimit.ts'));
    await item(app, 'New file…').click();
    const box = app.files.getByRole('textbox', { name: 'Name of the new file' });
    await expect(box).toBeFocused();
    await box.fill('extra.ts');
    await box.press('Enter');
    await expect(app.tab('extra.ts')).toHaveAttribute('aria-selected', 'true');
    expect(existsSync(path.join(folder, 'src/middleware/extra.ts'))).toBe(true);

    // On the ground under the files the new one goes to the top of the project.
    // The press is at the bottom of what is seen of it: where rows are taller, the list is longer than
    // its panel, and a point past the panel's edge is on whatever stands there instead.
    const ground = app.files.locator('.tree');
    await ground.evaluate((tree) => tree.scrollIntoView({ block: 'end' }));
    const tree = (await ground.boundingBox())!;
    const seen = (await app.files.boundingBox())!;
    const bottom = Math.min(tree.y + tree.height, seen.y + seen.height);
    await app.page.mouse.click(tree.x + 40, bottom - 12, { button: 'right' });
    expect(await shape(app)).toBe('New file… New folder… | Copy the path of the folder | Fold every folder');
    await item(app, 'New folder…').click();
    await app.files.getByRole('textbox', { name: 'Name of the new folder' }).fill('docs');
    await app.page.keyboard.press('Enter');
    await expect(app.files.getByRole('button', { name: 'docs', exact: true })).toBeVisible();
    expect(existsSync(path.join(folder, 'docs'))).toBe(true);

    await rightClick(treeRow(app, 'extra.ts'));
    await item(app, 'Rename…').click();
    const renamed = app.files.getByRole('textbox', { name: 'New name of src/middleware/extra.ts' });
    await renamed.fill('more.ts');
    await renamed.press('Enter');
    await expect(app.tab('more.ts')).toHaveAttribute('aria-selected', 'true');

    // "Delete…" deletes nothing by itself: the row asks, with the keyboard on the question.
    await rightClick(treeRow(app, 'more.ts'));
    await item(app, 'Delete…').click();
    const really = app.files.getByRole('button', { name: 'Really delete src/middleware/more.ts?' });
    await expect(really).toBeFocused();
    expect(existsSync(path.join(folder, 'src/middleware/more.ts'))).toBe(true);
    await app.page.keyboard.press('Enter');
    await expect(treeRow(app, 'more.ts')).toHaveCount(0);
    expect(existsSync(path.join(folder, 'src/middleware/more.ts'))).toBe(false);

    await rightClick(treeRow(app, 'rateLimit.ts'));
    await item(app, 'Fold every folder').click();
    await expect(treeRow(app, 'rateLimit.ts')).toHaveCount(0);
  });

  test('CM-11 the "Changed" list keeps or undoes what the agent wrote in a file', async ({ app, project }) => {
    const { folder } = await taskIn(app, project);
    await app.letAgentEdit('Change the limit');
    await app.files.getByRole('button', { name: /^Changed/ }).click();
    const changed = app.files.getByRole('button', { name: new RegExp(`^${DEMO_FILE.replace(/[.]/g, '\\.')}`) });

    await rightClick(changed);
    expect(await shape(app)).toBe(
      `Open | Keep what ${AGENT} wrote | Copy the path Copy the path from the project | Undo what ${AGENT} wrote`,
    );
    await item(app, 'Open').click();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');

    await rightClick(changed);
    await item(app, `Undo what ${AGENT} wrote`).click();
    await expect(app.files.getByText('Nothing has changed since your last review.')).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
  });

  test('CM-12 the menu of a tab closes tabs the way × does: the others, those to the right, the saved ones, all', async ({
    app,
    project,
  }) => {
    await ownClipboard(app.page);
    const { folder } = await taskIn(app, project);
    for (const file of ['README.md', 'package.json', DEMO_FILE, 'src/app.ts']) await app.openFile(file);
    await expect(openTabs(app)).toHaveText(['README.md', 'package.json', 'rateLimit.ts', 'app.ts']);

    await rightClick(app.tab('package.json'));
    await expect(menu(app)).toHaveAccessibleName('package.json');
    expect(await shape(app)).toBe(
      'Save Discard unsaved edits | Copy the path Copy the path from the project | Add to your message | ' +
        'Split to the right Split down Open the closed tab again Close Close the others Close the ones to the right Close the saved ones Close all',
    );
    await expect(item(app, 'Save')).toHaveAccessibleDescription('Nothing to save');
    await expect(item(app, 'Discard unsaved edits')).toHaveAccessibleDescription('Nothing to discard');
    await item(app, 'Copy the path from the project').click();
    expect(await copied(app)).toBe('package.json');

    // To the right of the second tab are the third and the fourth.
    await rightClick(app.tab('package.json'));
    await item(app, 'Close the ones to the right').click();
    await expect(openTabs(app)).toHaveText(['README.md', 'package.json']);

    // A file with edits is not among "the saved ones": its tab stays, the text in it too.
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('limit: 5,', ' // mine');
    await expect(app.notSaved).toBeVisible();
    await rightClick(app.tab('rateLimit.ts'));
    await item(app, 'Close the saved ones').click();
    await expect(openTabs(app)).toHaveText(['rateLimit.ts']);
    await expect(app.editor).toContainText('limit: 5, // mine');
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);

    // "Close the others" leaves the tab it was asked on.
    await app.openFile('README.md');
    await app.openFile('package.json');
    await rightClick(app.tab('README.md'));
    await item(app, 'Close the others').click();
    await expect(openTabs(app)).toHaveText(['README.md']);
    // The file with edits went the way × sends it: saved first, nothing lost, nobody asked.
    expect(readIn(folder, DEMO_FILE)).toContain('limit: 5, // mine');

    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('windowMs: 60 * 1000,', ' // too');
    await rightClick(app.tab('rateLimit.ts'));
    await item(app, 'Close all').click();
    await expect(openTabs(app)).toHaveCount(0);
    await expect(app.page.getByRole('heading', { name: 'Pick a file on the left' })).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toContain('windowMs: 60 * 1000, // too');

    await app.openFile('README.md');
    await rightClick(app.tab('README.md'));
    await expect(item(app, 'Close the others')).toHaveAccessibleDescription('No other file is open');
    await item(app, 'Close').click();
    await expect(openTabs(app)).toHaveCount(0);
  });

  test('CM-13 a tab whose file could not be saved stays when many close; a changed file shows its changes', async ({
    app,
    project,
  }) => {
    const { folder } = await taskIn(app, project);
    await app.openFile('README.md');
    await app.openFile(DEMO_FILE);
    await app.typeAtEndOf('limit: 5,', ' // mine');
    // Another program changes the same file: saving over it would lose what it wrote.
    writeIn(folder, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 9,'));

    await rightClick(app.tab('README.md'));
    await item(app, 'Close all').click();
    // The tab that could be closed is gone; the one that could not be saved is still there, with its text and a word why.
    await expect(openTabs(app)).toHaveText(['rateLimit.ts']);
    await expect(app.editor).toContainText('limit: 5, // mine');
    await expect(app.page.getByText('rateLimit.ts changed on disk while you were editing it.')).toBeVisible();
    await app.page.getByRole('button', { name: 'Keep mine' }).click();
    await app.saveWithKeyboard();

    // The file differs from the last commit now: its tab leads to its changes.
    await expect(app.page.getByTitle('files that are not committed')).toBeVisible();
    await rightClick(app.tab('rateLimit.ts'));
    await item(app, 'Show its changes').click();
    await expect(app.page).toHaveURL(/\/changes$/);
    await expect(app.page.locator('.diff-head h2')).toHaveText(DEMO_FILE);
    await expect(app.diffRow('add', 'limit: 5, // mine')).toBeVisible();
  });
});

test.describe('A click with the wheel on a tab', () => {
  test('CM-14 closes the tab as × does, saves what was typed, and does nothing on the empty part of the row', async ({
    app,
    project,
  }) => {
    const { folder } = await taskIn(app, project);
    for (const file of ['README.md', 'package.json', DEMO_FILE]) await app.openFile(file);

    await app.tab('package.json').click({ button: 'middle' });
    await expect(openTabs(app)).toHaveText(['README.md', 'rateLimit.ts']);
    // The tab in front stays in front.
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');

    // The × of a tab is part of the tab.
    await app.page.getByRole('button', { name: 'Close README.md' }).click({ button: 'middle' });
    await expect(openTabs(app)).toHaveText(['rateLimit.ts']);

    // The empty part of the row closes nothing.
    const row = app.page.getByRole('group', { name: 'Open files' });
    const size = (await row.boundingBox())!;
    await row.click({ button: 'middle', position: { x: size.width / 2, y: size.height / 2 } });
    await expect(openTabs(app)).toHaveText(['rateLimit.ts']);
    // Nor do the other buttons close a tab.
    await app.tab('rateLimit.ts').click();
    await expect(openTabs(app)).toHaveText(['rateLimit.ts']);

    // A file with edits is saved as it closes, like with ×.
    await app.typeAtEndOf('limit: 5,', ' // mine');
    await expect(app.notSaved).toBeVisible();
    await app.tab('rateLimit.ts').click({ button: 'middle' });
    await expect(openTabs(app)).toHaveCount(0);
    expect(readIn(folder, DEMO_FILE)).toContain('limit: 5, // mine');
  });

  test('CM-15 closes a terminal of the dock the same way, where the tab has a ×', async ({ app, project }) => {
    await taskIn(app, project);
    await app.openTerminal();
    await app.bottom.getByRole('button', { name: 'New terminal' }).click();
    const shells = app.bottom.locator('.bottom-shell');
    await expect(shells).toHaveCount(2);

    await shells.first().getByRole('button').first().click({ button: 'middle' });
    await expect(shells).toHaveCount(1);
    // With one terminal and another tab in front its tab has no ×, and the wheel closes nothing.
    await app.openBottom('Problems');
    await expect(shells.getByRole('button', { name: /^Close / })).toHaveCount(0);
    await shells.first().getByRole('button').first().click({ button: 'middle' });
    await expect(shells).toHaveCount(1);
  });
});

test.describe('The menu of the code', () => {
  test('CM-20 cut, copy, paste and select all work on the code; paste goes where the click was', async ({
    app,
    project,
  }) => {
    await ownClipboard(app.page, '// pasted from the menu');
    await taskIn(app, project);
    await app.openFile(DEMO_FILE);

    await rightClick(line(app, 5), pastTheText);
    await expect(menu(app)).toHaveAccessibleName(`Code of ${DEMO_FILE}`);
    expect(await shape(app)).toBe(
      `Cut Copy Paste Select all | Ask ${AGENT} about this line | Find… Find in the project…`,
    );
    await item(app, 'Paste').click();
    await expect(line(app, 5)).toHaveText('// pasted from the menu');
    await expect(app.notSaved).toBeVisible();
    // The keyboard is in the code again: typing goes on where the paste ended.
    await app.page.keyboard.type('!');
    await expect(line(app, 5)).toHaveText('// pasted from the menu!');

    await rightClick(line(app, 5), pastTheText);
    await item(app, 'Select all').click();
    await rightClick(line(app, 2), { x: 60, y: 9 });
    await expect(item(app, 'Copy')).not.toHaveAttribute('aria-disabled', 'true');
    await item(app, 'Copy').click();
    expect(await copied(app)).toBe(`${DEMO_TEXT}// pasted from the menu!`);

    // Cut takes the selection out of the code and puts it on the clipboard.
    await line(app, 5).click();
    await app.page.keyboard.press('Home');
    await app.page.keyboard.press('Shift+End');
    await rightClick(line(app, 5), { x: 60, y: 9 });
    await item(app, 'Cut').click();
    await expect(line(app, 5)).toHaveText('');
    expect(await copied(app)).toBe('// pasted from the menu!');

    await rightClick(line(app, 1), pastTheText);
    await item(app, 'Find…').click();
    await expect(app.page.locator('.cm-search')).toBeVisible();
    // The box to find in is a plain box to type into: no menu of the code over it.
    await rightClick(app.page.locator('.cm-search input').first());
    await expect(menu(app)).toHaveCount(0);
  });

  test('CM-21 the code asks the agent about a line or the selection, and keeps what the agent wrote', async ({
    app,
    project,
  }) => {
    await taskIn(app, project);
    await app.letAgentEdit('Change the limit');
    await app.openFile(DEMO_FILE);
    const quote = app.conversation.locator('.quote');

    // On a line the agent wrote: the line, and what the agent wrote in the file.
    await rightClick(app.editor.getByText(AGENT_LINE.trim()), pastTheText);
    expect(await shape(app)).toBe(
      `Keep what ${AGENT} wrote in this file | Cut Copy Paste Select all | Ask ${AGENT} about this line | Find… Find in the project… | ` +
        `Undo what ${AGENT} wrote in this file`,
    );
    await item(app, `Ask ${AGENT} about this line`).click();
    await expect(quote).toContainText('rateLimit.ts line 3');
    await expect(app.messageBox).toBeFocused();
    await quote.getByRole('button', { name: 'Leave it out' }).click();

    // With a selection the item is the one ⌘K stands for.
    await line(app, 2).click();
    await app.page.keyboard.press('Home');
    await app.page.keyboard.press('Shift+ArrowDown');
    await app.page.keyboard.press('Shift+End');
    await rightClick(line(app, 3), { x: 40, y: 9 });
    await item(app, `Ask ${AGENT} about the selection`).click();
    await expect(quote).toContainText('rateLimit.ts lines 2–3');
    await quote.getByRole('button', { name: 'Leave it out' }).click();

    // On a line of the user's own the agent's lines are not offered.
    await rightClick(line(app, 1), pastTheText);
    await expect(item(app, `Keep what ${AGENT} wrote in this file`)).toHaveCount(0);
    await app.page.keyboard.press('Escape');

    await rightClick(app.editor.getByText(AGENT_LINE.trim()), pastTheText);
    await item(app, `Keep what ${AGENT} wrote in this file`).click();
    await expect(app.page.getByText('wrote the highlighted lines')).toBeHidden();
  });

  test('CM-22 the menu of the code opens at the caret from the keyboard', async ({ app, project }) => {
    await ownClipboard(app.page, 'limit: 7,');
    await taskIn(app, project);
    await app.openFile(DEMO_FILE);
    await line(app, 5).click();
    await app.page.keyboard.press('Shift+F10');
    await expect(item(app, 'Cut')).toBeFocused();
    // The menu stands by the caret, which is on the fifth line.
    const at = (await menu(app).boundingBox())!;
    const caret = (await line(app, 5).boundingBox())!;
    expect(Math.abs(at.y - (caret.y + caret.height))).toBeLessThan(12);
    await app.page.keyboard.press('p');
    await app.page.keyboard.press('Enter');
    await expect(line(app, 5)).toHaveText('limit: 7,');
  });
});

test.describe('The menu of the code, with a language server', () => {
  test('CM-23 "Go to definition" is offered where a server answers, and opens the place', async ({ app, project }) => {
    const shop = await project();
    shop.write('notes.practice', 'limits\nplain\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Practice files']);
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });

    // A file without a server has no such item.
    await app.openFile(DEMO_FILE);
    await rightClick(line(app, 1), { x: 24, y: 9 });
    await expect(item(app, 'Find…')).toBeVisible();
    await expect(item(app, 'Go to definition')).toHaveCount(0);
    await app.page.keyboard.press('Escape');

    await app.openFile('notes.practice');
    await expect(app.page.getByText('Language server on', { exact: true })).toBeVisible();
    await rightClick(line(app, 1), { x: 24, y: 9 });
    await item(app, 'Go to definition').click();
    await expect(app.tab('config.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('export const limits');
  });
});

test.describe('The menus of the conversation and the terminal', () => {
  test('CM-30 a message, an answer and a step of the agent each have their menu', async ({ app, project }) => {
    await ownClipboard(app.page);
    const { folder } = await taskIn(app, project);
    const title = await app.messages.first().innerText();

    await rightClick(app.messages.first());
    await expect(menu(app)).toHaveAccessibleName('Your message');
    await item(app, 'Copy the message').click();
    expect(await copied(app)).toBe(title);

    await rightClick(app.answers.last());
    await expect(menu(app)).toHaveAccessibleName(`Answer of ${AGENT}`);
    await item(app, 'Copy the answer').click();
    expect(await copied(app)).toBe(PLAIN_ANSWER);

    // The step that read a file: the file opens, and its path can be copied.
    await app.allSteps();
    const step = app.activities.filter({ hasText: DEMO_FILE }).first();
    await rightClick(step);
    expect(await shape(app)).toBe('Open the file | Copy the path Copy the path from the project');
    await item(app, 'Copy the path').click();
    expect(await copied(app)).toBe(path.join(folder, DEMO_FILE));
    await rightClick(step);
    await item(app, 'Open the file').click();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
  });

  test('CM-31 the terminal copies, pastes and clears; its tab opens and closes terminals', async ({ app, project }) => {
    await ownClipboard(app.page, 'echo pasted-$((6*7))');
    await taskIn(app, project);
    await app.openTerminal();
    const screen = app.bottom.locator('.terminal-host').first();

    await rightClick(screen, { x: 300, y: 120 });
    await expect(menu(app)).toHaveAccessibleName('Terminal');
    expect(await shape(app)).toBe(
      'New terminal | Copy Paste Select all | Add the output to your message | Clear | Close this terminal',
    );
    await expect(item(app, 'Copy')).toHaveAccessibleDescription('Nothing is selected');
    await item(app, 'Paste').click();
    // What is pasted is typed to the shell; Enter is the user's.
    await app.page.keyboard.press('Enter');
    await expect(app.terminal).toContainText('pasted-42');

    await rightClick(screen, { x: 300, y: 120 });
    await item(app, 'Select all').click();
    await rightClick(screen, { x: 300, y: 120 });
    await item(app, 'Copy').click();
    expect(await copied(app)).toContain('pasted-42');

    await rightClick(screen, { x: 300, y: 120 });
    await item(app, 'Clear').click();
    await expect(app.terminal).not.toContainText('pasted-42');

    // The tab of a terminal: one more, and closing this one.
    const shells = app.bottom.locator('.bottom-shell');
    await rightClick(shells.first());
    expect(await shape(app)).toBe('New terminal | Close this terminal');
    await item(app, 'New terminal').click();
    await expect(shells).toHaveCount(2);
    await rightClick(shells.first());
    await item(app, 'Show this terminal').click();
    await expect(shells.first().getByRole('button').first()).toHaveAttribute('aria-pressed', 'true');
    await rightClick(shells.first());
    await item(app, 'Close this terminal').click();
    await expect(shells).toHaveCount(1);

    // The Menu key opens the menu of the terminal that has the keyboard.
    // (The terminal that came to the front takes the keyboard by itself.)
    await expect(app.bottom.getByRole('textbox', { name: 'Terminal input' }).first()).toBeFocused();
    await app.page.keyboard.press('ContextMenu');
    await expect(menu(app)).toHaveAccessibleName('Terminal');
    await app.page.keyboard.press('Escape');
  });
});

test.describe('The menus of Changes, the Plan and the lists of tasks', () => {
  test('CM-40 Changes: a file, a line of its diff and a commit', async ({ app, project }) => {
    await ownClipboard(app.page);
    const { folder } = await taskIn(app, project);
    writeIn(folder, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 9,'));
    await app.showView('Changes');
    const file = app.git
      .locator('.git-file')
      .filter({ has: app.page.getByRole('checkbox', { name: `Put ${DEMO_FILE} into the commit` }) });
    await expect(file).toBeVisible();

    await rightClick(file.locator('.path'));
    expect(await shape(app)).toBe(
      'Open in the editor | Leave it out of the commit | Copy the path Copy the path from the project | Revert…',
    );
    await item(app, 'Leave it out of the commit').click();
    await expect(app.git.getByRole('checkbox', { name: `Put ${DEMO_FILE} into the commit` })).not.toBeChecked();
    await rightClick(file.locator('.path'));
    await item(app, 'Put it into the commit').click();

    // A line of the diff goes to the agent with the next message.
    await rightClick(app.diffRow('add', 'limit: 9,').locator('.src'));
    await item(app, `Ask ${AGENT} about this line`).click();
    await expect(app.conversation.locator('.quote')).toContainText('rateLimit.ts line 3');
    await app.conversation.locator('.quote').getByRole('button', { name: 'Leave it out' }).click();

    // "Revert…" reverts nothing by itself: the row's own button asks.
    await rightClick(file.locator('.path'));
    await item(app, 'Revert…').click();
    const really = file.getByRole('button', { name: 'Really revert?' });
    await expect(really).toBeFocused();
    expect(readIn(folder, DEMO_FILE)).toContain('limit: 9,');

    await app.commit('Raise the limit');
    const made = app.commitRow('Raise the limit').first();
    await rightClick(made);
    expect(await shape(app)).toBe('Show what it changed | Copy its hash Copy its subject | Undo');
    await item(app, 'Copy its subject').click();
    expect(await copied(app)).toBe('Raise the limit');
    await rightClick(made);
    await item(app, 'Show what it changed').click();
    await expect(app.page.getByText(DEMO_FILE).first()).toBeVisible();
    await expect(app.page.getByRole('button', { name: 'Back to the changes' })).toBeVisible();
  });

  test('CM-41 the Plan: its ground adds a block, a block is renamed and removed', async ({ app, project }) => {
    await taskIn(app, project);
    await app.showView('Plan');
    const view = app.page.getByRole('region', { name: 'Plan of this task' });

    await rightClick(view.locator('.plan-chart'));
    expect(await shape(app)).toBe('Add a step Add a question Add a note | Tidy up');
    await item(app, 'Add a step').click();
    const name = view.getByRole('textbox', { name: 'Name' });
    await expect(name).toBeFocused();
    await name.fill('Raise the limit');
    await name.press('Enter');
    const block = view.locator('.plan-block', { hasText: 'Raise the limit' });
    await expect(block).toBeVisible();

    await rightClick(block);
    await expect(menu(app)).toHaveAccessibleName('Raise the limit');
    expect(await shape(app)).toBe(
      'Add a step after it | Rename… I will do it myself | Copy its name | Build this block | Remove',
    );
    await item(app, 'I will do it myself').click();
    await expect(block).toHaveClass(/yours/);
    await rightClick(block);
    await item(app, 'Remove').click();
    await expect(block).toHaveCount(0);
  });

  test('CM-42 Home and the rail: a task is opened, copied and archived; a project shows its tasks', async ({
    app,
    project,
  }) => {
    await ownClipboard(app.page);
    const shop = await project();
    const title = unique('Describe the limiter');
    await app.openHome();
    const taskId = await app.createTask({ text: title, folder: shop.dir });

    // On the rail, with its task on screen.
    await rightClick(app.rail.locator('.rail-project.current .name'));
    expect(await shape(app)).toBe('Show only its tasks on Home | Put into a folder… | Copy the path of its folder');
    await item(app, 'Copy the path of its folder').click();
    expect(await copied(app)).toBe(shop.dir);
    await rightClick(app.rail.locator('.rail-project.current').getByRole('link').first());
    await expect(menu(app)).toHaveAccessibleName(title);
    // The task on screen has no "Open".
    await expect(item(app, 'Open')).toHaveCount(0);
    await item(app, 'Open its changes').click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${taskId}/changes$`));

    await app.goHome();
    const row = app.stageRow('Your turn', title);
    await rightClick(row.locator('.home-where'));
    await expect(menu(app)).toHaveAccessibleName(title);
    await item(app, 'Copy the title').click();
    expect(await copied(app)).toBe(title);
    await rightClick(row.locator('.home-where'));
    await expect(item(app, 'Archive')).toHaveClass(/danger/);
    await item(app, 'Archive').click();
    await expect(row).toHaveCount(0);
  });

  test('CM-43 Checks, the Map, Issues and Automations: a row offers what its buttons do', async ({ app, project }) => {
    await ownClipboard(app.page);
    const shop = await project({
      scripts: { lint: "echo 'no problems found'" },
      remote: 'github',
      issues: [{ number: 12, title: 'Login allows unlimited attempts' }],
    });
    await app.openHome();
    const title = unique('Describe the limiter');
    await app.createTask({ text: title, folder: shop.dir });
    await app.letAgentEdit('Change the limit');

    // A check: run from its row, without picking it first.
    await app.showView('Checks');
    const check = app.page.locator('.check-row', { hasText: 'Lint is clean' });
    await rightClick(check);
    expect(await shape(app)).toBe('Show what it printed | Run Turn off for this project | Copy the command');
    await item(app, 'Copy the command').click();
    expect(await copied(app)).toBe('npm run lint');
    await rightClick(check);
    await item(app, 'Run').click();
    await expect(check).toContainText(/passed in \d/);

    // A file of the Map opens in the editor.
    await app.showView('Map');
    const tree = app.page.getByRole('tabpanel', { name: 'Modules' });
    await rightClick(tree.getByRole('button', { name: /^rateLimit\.ts/ }));
    expect(await shape(app)).toBe('Open the file | Copy the path Copy the path from the project');
    await item(app, 'Copy the path from the project').click();
    expect(await copied(app)).toBe(DEMO_FILE);
    await rightClick(tree.getByRole('button', { name: /^rateLimit\.ts/ }));
    await item(app, 'Open the file').click();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');

    // An issue: read here, started, its link copied. A link to a task has the task's menu.
    await app.page.goto(`${app.core.url}/#/issues`);
    // The issue of this test's own project: every project of the core has one of that name, and another
    // test may have started a task on its own, which takes "Start a task on it" out of the menu.
    const issue = app.page
      .locator('section', { has: app.page.getByRole('heading', { level: 2, name: shop.name }) })
      .locator('.issue-row', { hasText: 'Login allows unlimited attempts' });
    await rightClick(issue.locator('.issue-state'));
    await expect(menu(app)).toHaveAccessibleName('#12 Login allows unlimited attempts');
    expect(await shape(app)).toBe(
      'Read it here Open it in the tracker | Start a task on it | Copy its key Copy its title Copy the link',
    );
    await item(app, 'Copy the link').click();
    expect(await copied(app)).toBe(`https://github.com/${shop.slug}/issues/12`);
    await rightClick(issue.locator('.issue-state'));
    await item(app, 'Read it here').click();
    await expect(app.page.getByRole('complementary', { name: /^Details of/ })).toContainText(
      'Login allows unlimited attempts',
    );

    // An automation is turned off and on from its row.
    await app.page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Automations' }).click();
    const automation = app.page.locator('.auto-item').first();
    // The switch of the row, named with how it stands. The row's other button has no pressed state,
    // which a search by "not pressed" would count as well.
    const toggle = automation.getByRole('button', { name: /: (on|off)$/ });
    const turnedOn = (await toggle.getAttribute('aria-pressed')) === 'true';
    await rightClick(automation, { x: 40, y: 12 });
    await item(app, turnedOn ? 'Turn off' : 'Turn on').click();
    await expect(toggle).toHaveAttribute('aria-pressed', String(!turnedOn));
    await rightClick(automation, { x: 40, y: 12 });
    await item(app, turnedOn ? 'Turn on' : 'Turn off').click();
    await expect(toggle).toHaveAttribute('aria-pressed', String(turnedOn));
  });
});
