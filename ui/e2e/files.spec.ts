import { execFileSync } from 'node:child_process';
import AxeBuilder from '@axe-core/playwright';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEMO_FILE, DEMO_TEXT, expect, readIn, test, unique, type App } from './support/fixtures';

/** What a row of the tree may say after the name of its file: what git says of it, and who changed it. */
const AFTER_NAME =
  '( (New: not in the last commit|Changed since the last commit|In conflict: [^)]*?))?( Changed by you)?';

/** Presses the empty ground of the tree, under its last row: after that nothing in the tree is picked. */
async function pressGround(app: App) {
  const tree = app.files.locator('.tree');
  // Measured again for every try: the list of what the task changed comes above the tree a moment after a
  // change, and pushes the tree down. A place measured before that may lie under the bar below by then.
  await expect(async () => {
    const box = (await tree.boundingBox())!;
    await tree.click({ position: { x: box.width / 2, y: box.height - 8 }, timeout: 1000 });
  }).toPass();
}

test.describe('Making, renaming and deleting files in the tree', () => {
  test('FL-01 FL-02 a new file opens in the editor; a new folder takes files; the agent is told', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);

    await app.files.getByRole('button', { name: 'New file', exact: true }).click();
    const box = app.files.getByRole('textbox', { name: 'Name of the new file' });
    await box.fill('src/limits/extra.ts');
    await box.press('Enter');
    // Made with the folders on the way, and opened at once.
    await expect(app.tab('extra.ts')).toHaveAttribute('aria-selected', 'true');
    expect(readIn(folder, 'src/limits/extra.ts')).toBe('');
    await expect(app.activities.filter({ hasText: 'created' })).toContainText('src/limits/extra.ts');

    // The new file is open, so it is what is picked: with nothing picked, a new folder goes to the top.
    await pressGround(app);
    await app.files.getByRole('button', { name: 'New folder', exact: true }).click();
    await app.files.getByRole('textbox', { name: 'Name of the new folder' }).fill('docs');
    await app.page.keyboard.press('Enter');
    await expect(app.files.getByRole('button', { name: 'docs', exact: true })).toBeVisible();
    await app.files.getByRole('button', { name: 'New file in docs' }).click();
    await app.files.getByRole('textbox', { name: 'Name of the new file' }).fill('notes.md');
    await app.page.keyboard.press('Enter');
    await expect(app.tab('notes.md')).toHaveAttribute('aria-selected', 'true');
    expect(existsSync(path.join(folder, 'docs/notes.md'))).toBe(true);

    // A name that is taken is refused, and says why; Escape gives up.
    await pressGround(app);
    await app.files.getByRole('button', { name: 'New file', exact: true }).click();
    await app.files.getByRole('textbox', { name: 'Name of the new file' }).fill('README.md');
    await app.page.keyboard.press('Enter');
    await expect(app.files.getByRole('alert')).toContainText('There is already something called README.md');
    await app.page.keyboard.press('Escape');
    await expect(app.files.getByRole('alert')).toBeHidden();

    // The agent hears about the new files with the next message.
    await app.say('And who calls it?');
    // What the agent was sent is read from its thought, and a thought is shown only with every step.
    await app.allSteps();
    await expect(app.thoughts.last()).toContainText('the user changed these files by hand');
    await expect(app.thoughts.last()).toContainText('`src/limits/extra.ts`');
  });

  test('FL-03 a renamed file keeps its tab, its text and the marks of who wrote it', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.letAgentEdit('Change the limit');
    await app.openFile(DEMO_FILE);
    // Unsaved typing goes with the file.
    await app.typeAtEndOf('windowMs: 60 * 1000,', ' // mine');

    await app.files.getByRole('button', { name: `Rename ${DEMO_FILE}` }).click();
    const box = app.files.getByRole('textbox', { name: `New name of ${DEMO_FILE}` });
    await expect(box).toHaveValue('rateLimit.ts');
    await box.fill('limiter.ts');
    await box.press('Enter');

    await expect(app.tab('limiter.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.tab('rateLimit.ts')).toHaveCount(0);
    await expect(app.editor).toContainText('windowMs: 60 * 1000, // mine');
    const renamed = 'src/middleware/limiter.ts';
    expect(existsSync(path.join(folder, DEMO_FILE))).toBe(false);
    expect(readIn(folder, renamed)).toContain('// mine');
    expect(readIn(folder, renamed)).toContain('limit: limits.login,');
    await expect(app.activities.filter({ hasText: 'renamed' })).toContainText(`${DEMO_FILE}to${renamed}`);
    // The agent's line is still marked as the agent's under the new name.
    await expect(app.files.getByRole('button', { name: /^limiter\.ts/ })).toContainText('Pr');
  });

  test('FL-04 a deleted file asks twice, closes its tab, and can be put back from the conversation', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);

    // The first press only asks, and is forgotten when no second press follows.
    await app.files.getByRole('button', { name: `Delete ${DEMO_FILE}` }).click();
    await expect(app.files.getByRole('button', { name: `Really delete ${DEMO_FILE}?` })).toHaveText('Delete?');
    expect(existsSync(path.join(folder, DEMO_FILE))).toBe(true);
    await expect(app.files.getByRole('button', { name: `Really delete ${DEMO_FILE}?` })).toHaveCount(0, {
      timeout: 8000,
    });
    expect(existsSync(path.join(folder, DEMO_FILE))).toBe(true);

    await app.files.getByRole('button', { name: `Delete ${DEMO_FILE}` }).click();
    await app.files.getByRole('button', { name: `Really delete ${DEMO_FILE}?` }).click();
    await expect(app.tab('rateLimit.ts')).toHaveCount(0);
    await expect(app.files.getByRole('button', { name: /^rateLimit\.ts/ })).toHaveCount(0);
    expect(existsSync(path.join(folder, DEMO_FILE))).toBe(false);

    const told = app.activities.filter({ hasText: 'deleted' });
    await expect(told).toContainText(DEMO_FILE);
    await told.getByRole('button', { name: 'Put it back' }).click();
    await expect(app.files.getByRole('button', { name: /^rateLimit\.ts/ })).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
    await expect(app.activities.filter({ hasText: 'put back' })).toContainText(DEMO_FILE);
    // What was put back cannot be put back twice.
    await expect(told.getByRole('button', { name: 'Put it back' })).toHaveCount(0);
  });

  test('FL-05 a whole folder is deleted and put back with everything in it', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);

    await app.files.getByRole('button', { name: 'Delete src', exact: true }).click();
    await app.files.getByRole('button', { name: 'Really delete src?' }).click();
    await expect(app.files.getByRole('button', { name: 'src', exact: true })).toHaveCount(0);
    await expect(app.tab('rateLimit.ts')).toHaveCount(0);
    expect(existsSync(path.join(folder, 'src'))).toBe(false);

    await app.activities.filter({ hasText: 'deleted' }).getByRole('button', { name: 'Put it back' }).click();
    await expect(app.files.getByRole('button', { name: 'src', exact: true })).toBeVisible();
    expect(readIn(folder, DEMO_FILE)).toBe(DEMO_TEXT);
  });
});

test.describe('What the tree draws in front of a name', () => {
  test('FL-07 every entry has an icon that says what it is; a folder changes when it opens', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const tree = app.page.getByRole('region', { name: 'Files of this task' });
    // What git says of a file comes after its name, and for a new file it comes when the watch tells of it:
    // at once on Linux, a moment later on a Mac. A row is found either way.
    const row = (name: string) =>
      tree.getByRole('button', { name: new RegExp(`^${name.replaceAll('.', '\\.')}${AFTER_NAME}$`) });
    const toneOf = (name: string) => row(name).locator('.file-icon').getAttribute('data-tone');
    const whatOf = (name: string) => row(name).locator('.file-icon-wrap').getAttribute('title');

    // A name is found by its name alone: the icon puts nothing into the row's words.
    await expect(row('src')).toBeVisible();
    await expect(row('README.md')).toHaveText('README.md');

    // Each kind of file has a colour and a word of its own.
    expect(await toneOf('README.md')).toBe('words');
    expect(await whatOf('README.md')).toBe('Readme');
    expect(await toneOf('package.json')).toBe('npm');
    expect(await whatOf('package.json')).toBe('npm package');
    expect(await toneOf('.gitignore')).toBe('git');
    expect(await toneOf('compose.yaml')).toBe('data');
    expect(await toneOf('src')).toBe('folder');

    // The folder's drawing is one shape closed and another open; both are folders.
    const folder = row('src').locator('.file-icon path');
    const closed = await folder.first().getAttribute('d');
    await row('src').click();
    await expect(row('middleware')).toBeVisible();
    expect(await folder.count()).toBe(2);
    expect(await folder.first().getAttribute('d')).not.toBe(closed);
    expect(await whatOf('src')).toBe('Folder, open');
    await row('src').click();
    await expect(row('middleware')).toHaveCount(0);
    expect(await folder.first().getAttribute('d')).toBe(closed);

    // The file's own language, in the tree and on its tab.
    await app.openFile(DEMO_FILE);
    const tab = app.page.getByRole('group', { name: 'Open files' }).getByRole('tab');
    expect(await tab.locator('.file-icon').getAttribute('data-tone')).toBe('ts');
    expect(await toneOf('rateLimit.ts')).toBe('ts');
    expect(await whatOf('rateLimit.ts')).toBe('TypeScript');

    // A file the user makes gets the icon of its kind at once.
    await pressGround(app);
    await tree.getByRole('button', { name: 'New file', exact: true }).click();
    const box = tree.getByRole('textbox', { name: 'Name of the new file' });
    await box.fill('notes/plan.md');
    await box.press('Enter');
    await expect(row('notes')).toBeVisible();
    expect(await toneOf('notes')).toBe('folder');
    await row('notes').click();
    await expect(row('plan.md')).toBeVisible();
    expect(await toneOf('plan.md')).toBe('words');
    // And the list under "Changed" draws the same icons.
    await tree.getByRole('button', { name: /^Changed/ }).click();
    // Its row there says what git says of it too, after the name.
    const changed = tree.getByRole('button', { name: new RegExp(`^notes/plan\\.md${AFTER_NAME}$`) });
    await expect(changed.locator('.file-icon')).toHaveAttribute('data-tone', 'words');
    expect(taskId).toBeTruthy();
  });
});

/** How soon the tree shows what happened on disk. The promise is "about a second". */
const SOON = { timeout: 3000 };

test.describe('Naming files in the tree', () => {
  test('FL-17 the name of a new file is suggested as it is typed: the ending of the folder, then a name used elsewhere; only Tab takes it, Enter makes the file as typed', async ({
    app,
    project,
  }) => {
    const shop = await project();
    for (const file of ['app/api/operations.py', 'app/service/operations.py', 'app/service/wallets.py']) {
      shop.write(file, '');
    }
    for (const file of ['app/repository/__init__.py', 'app/repository/wallet.py']) shop.write(file, '');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'A small Python app']);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const box = app.files.getByRole('textbox', { name: 'Name of the new file' });
    const rest = app.files.locator('.tree-name-rest .rest');
    const newIn = async (name: string) => {
      await app.files.getByRole('button', { name: `New file in ${name}`, exact: true }).click();
      await expect(box).toBeFocused();
    };
    await app.files.getByRole('button', { name: 'app', exact: true }).click();
    await app.files.getByRole('button', { name: 'repository', exact: true }).click();

    // The first letters get the ending the files of the folder have.
    await newIn('app/repository');
    await expect(rest).toHaveCount(0);
    await box.pressSequentially('tr');
    await expect(rest).toHaveText('.py');
    await expect(box).toHaveAccessibleDescription('Suggested: tr.py. Tab takes it; Enter keeps the name as typed.');
    // Tab takes the ending, and Enter then makes the file under the name that stands in the box.
    await box.pressSequentially('ansfer');
    await expect(rest).toHaveText('.py');
    await box.press('Tab');
    await expect(box).toHaveValue('transfer.py');
    await box.press('Enter');
    await expect(app.tab('transfer.py')).toHaveAttribute('aria-selected', 'true');
    expect(existsSync(path.join(folder, 'app/repository/transfer.py'))).toBe(true);

    // Enter alone takes nothing: a name without an ending is made as it was typed, though an ending was on offer.
    await newIn('app/repository');
    await box.pressSequentially('Docker');
    await expect(rest).toHaveText('.py');
    await box.press('Enter');
    await expect(app.tab('Docker')).toHaveAttribute('aria-selected', 'true');
    expect(existsSync(path.join(folder, 'app/repository/Docker'))).toBe(true);
    expect(existsSync(path.join(folder, 'app/repository/Docker.py'))).toBe(false);

    // From the third letter a name that other folders use is suggested whole. A name the folder has is not.
    await newIn('app/repository');
    await box.pressSequentially('ope');
    await expect(rest).toHaveText('rations.py');
    // Tab takes it into the box, and the box stays: the name can be typed on.
    await box.press('Tab');
    await expect(box).toHaveValue('operations.py');
    await expect(box).toBeFocused();
    await expect(rest).toHaveCount(0);
    // With a dot typed the ending is the user's own, and nothing is suggested.
    await box.fill('operation.j');
    await expect(rest).toHaveCount(0);
    await box.fill('operation');
    await expect(rest).toHaveText('s.py');
    await box.fill('wal');
    await expect(rest).toHaveText('lets.py');

    // Escape hides what is suggested and leaves the box; the file gets the name as typed.
    await box.fill('Notes');
    await expect(rest).toHaveText('.py');
    await box.press('Escape');
    await expect(rest).toHaveCount(0);
    await expect(box).toBeFocused();
    await box.press('Enter');
    await expect(app.tab('Notes')).toHaveAttribute('aria-selected', 'true');
    expect(existsSync(path.join(folder, 'app/repository/Notes'))).toBe(true);
    expect(existsSync(path.join(folder, 'app/repository/Notes.py'))).toBe(false);

    // A name that is whole without an ending gets none, and a folder is named as typed.
    await newIn('app/repository');
    await box.pressSequentially('Makefile');
    await expect(rest).toHaveCount(0);
    await box.press('Escape');
    await app.files.getByRole('button', { name: 'New folder in app/repository', exact: true }).click();
    await app.files.getByRole('textbox', { name: 'Name of the new folder' }).pressSequentially('ope');
    await expect(rest).toHaveCount(0);
    await app.page.keyboard.press('Escape');
  });

  test('FL-18 Enter on a row of the tree names it anew, and so does F2; Space opens it', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const row = (name: string) =>
      app.files.getByRole('button', { name: new RegExp(`^${name.replace(/[.]/g, '\\.')}`) });
    const box = app.files.getByRole('textbox', { name: /^(Rename|New name)/ });

    // A press on a file opens it and leaves the keyboard on its row; Enter then asks for its new name.
    await row('README.md').click();
    await expect(app.tab('README.md')).toHaveAttribute('aria-selected', 'true');
    await expect(row('README.md')).toBeFocused();
    await app.page.keyboard.press('Enter');
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('README.md');
    await box.fill('GUIDE.md');
    await box.press('Enter');
    await expect(app.tab('GUIDE.md')).toBeVisible();
    expect(existsSync(path.join(folder, 'GUIDE.md'))).toBe(true);
    expect(existsSync(path.join(folder, 'README.md'))).toBe(false);
    // The keyboard is on the row under its new name: F2 does the same, and Escape gives up and stays there.
    await expect(row('GUIDE.md')).toBeFocused();
    await app.page.keyboard.press('F2');
    await expect(box).toHaveValue('GUIDE.md');
    await box.press('Escape');
    await expect(box).toHaveCount(0);
    await expect(row('GUIDE.md')).toBeFocused();
    expect(existsSync(path.join(folder, 'GUIDE.md'))).toBe(true);

    // A folder is named anew the same way; Space opens it.
    await row('src').focus();
    await app.page.keyboard.press('Space');
    await expect(row('src')).toHaveAttribute('aria-expanded', 'true');
    await app.page.keyboard.press('Enter');
    await expect(box).toHaveValue('src');
    await box.press('Escape');
  });

  test('FL-19 a new Java or Kotlin file starts with its package and its class, read off the files beside it or the layout', async ({
    app,
    project,
  }) => {
    const shop = await project();
    shop.write('odd/Seen.kt', 'package org.example.seen\n');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'A Kotlin file']);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const box = app.files.getByRole('textbox', { name: 'Name of the new file' });
    const code = app.page.locator('.editor .cm-content');

    // With no file to read, the layout of the folders says the package.
    await pressGround(app);
    await app.files.getByRole('button', { name: 'New file', exact: true }).click();
    await box.fill('app/src/main/java/com/shop/Wallet.java');
    await box.press('Enter');
    await expect(app.tab('Wallet.java')).toHaveAttribute('aria-selected', 'true');
    await expect(code).toContainText('package com.shop;');
    await expect(code).toContainText('public class Wallet {');
    expect(readIn(folder, 'app/src/main/java/com/shop/Wallet.java')).toBe(
      'package com.shop;\n\npublic class Wallet {\n}\n',
    );

    // Next to a file that names its package, the new one is in the same.
    await app.files.getByRole('button', { name: 'New file in odd', exact: true }).click();
    await box.fill('Entry.kt');
    await box.press('Enter');
    await expect(app.tab('Entry.kt')).toHaveAttribute('aria-selected', 'true');
    await expect(code).toContainText('package org.example.seen');
    expect(readIn(folder, 'odd/Entry.kt')).toBe('package org.example.seen\n\nclass Entry\n');

    // A file of another kind starts empty.
    await app.files.getByRole('button', { name: 'New file in odd', exact: true }).click();
    await box.fill('notes.md');
    await box.press('Enter');
    await expect(app.tab('notes.md')).toHaveAttribute('aria-selected', 'true');
    expect(readIn(folder, 'odd/notes.md')).toBe('');
  });

  test('FL-20 a new folder inside a package of Python is offered its __init__.py, and gets it unless the tick is taken away', async ({
    app,
    project,
    browserName,
  }) => {
    const shop = await project();
    shop.write('app/__init__.py', '');
    shop.write('app/main.py', '');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'A package']);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const box = app.files.getByRole('textbox', { name: 'Name of the new folder' });
    const tick = app.files.getByRole('checkbox', { name: 'With __init__.py' });
    await app.files.getByRole('button', { name: 'app', exact: true }).click();

    // Inside the package the choice is there and ticked: the folder is made with the file.
    await app.files.getByRole('button', { name: 'New folder in app', exact: true }).click();
    await expect(tick).toBeChecked();
    await box.fill('repository');
    await box.press('Enter');
    await expect(app.files.getByRole('button', { name: 'repository', exact: true })).toBeVisible();
    await expect.poll(() => existsSync(path.join(folder, 'app/repository/__init__.py'))).toBe(true);

    // A press on the tick takes it away and does not apply the name; the folder is then made bare.
    await app.files.getByRole('button', { name: 'New folder in app', exact: true }).click();
    await box.fill('assets');
    await tick.click();
    await expect(tick).not.toBeChecked();
    await expect(box).toBeFocused();
    expect(existsSync(path.join(folder, 'app/assets'))).toBe(false);
    await box.press('Enter');
    await expect(app.files.getByRole('button', { name: 'assets', exact: true })).toBeVisible();
    expect(existsSync(path.join(folder, 'app/assets/__init__.py'))).toBe(false);

    // From the keyboard: Tab goes to the tick without applying, Space ticks, Enter makes the folder.
    await app.files.getByRole('button', { name: 'New folder in app', exact: true }).click();
    await box.fill('service');
    // WebKit on a Mac passes over a tick with Tab alone, as the system is set; with Option it stops at it.
    await box.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(tick).toBeFocused();
    expect(existsSync(path.join(folder, 'app/service'))).toBe(false);
    await app.page.keyboard.press('Space');
    await expect(tick).not.toBeChecked();
    await app.page.keyboard.press('Space');
    await expect(tick).toBeChecked();
    await app.page.keyboard.press('Enter');
    await expect.poll(() => existsSync(path.join(folder, 'app/service/__init__.py'))).toBe(true);

    // Outside of a package nothing is offered.
    await pressGround(app);
    await app.files.getByRole('button', { name: 'New folder', exact: true }).click();
    await expect(box).toBeFocused();
    await expect(tick).toHaveCount(0);
    await app.page.keyboard.press('Escape');
  });

  test('FL-25 the tree shows what git says of a file by the colour of its name and a letter: new, changed, in conflict, and nothing once it is committed', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, stdio: 'pipe' });
    const row = (name: string) =>
      app.files.getByRole('button', { name: new RegExp(`^${name.replace(/[.]/g, '\\.')}`) });
    const colourOf = (name: string) =>
      row(name)
        .locator('.label')
        .evaluate((label) => getComputedStyle(label).color);
    // Nothing differs from the last commit: no row is marked.
    await expect(row('README.md')).toBeVisible();
    await expect(app.files.locator('[data-git]')).toHaveCount(0);
    const plain = await colourOf('README.md');

    // Another program changes a file, makes one, and changes one inside a folder.
    writeFileSync(path.join(folder, 'README.md'), '# Shop\n\nChanged by hand.\n');
    writeFileSync(path.join(folder, 'notes.txt'), 'new\n');
    writeFileSync(path.join(folder, DEMO_FILE), DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await expect(row('README.md')).toHaveAttribute('data-git', 'modified');
    await expect(row('README.md').getByRole('img', { name: 'Changed since the last commit' })).toHaveText('M');
    await expect(row('notes.txt')).toHaveAttribute('data-git', 'added');
    await expect(row('notes.txt').getByRole('img', { name: 'New: not in the last commit' })).toHaveText('N');
    // The folder has the colour of what it holds, open or closed, and no letter.
    await expect(row('src')).toHaveAttribute('data-git', 'modified');
    await expect(row('src').getByRole('img')).toHaveCount(0);
    // A file that did not change stays as it was, and the three colours differ from it and from each other.
    await expect(row('package.json')).not.toHaveAttribute('data-git');
    const colours = [plain, await colourOf('README.md'), await colourOf('notes.txt')];
    expect(new Set(colours).size).toBe(3);

    // Committed, they are as the last commit has them: no marks.
    git('add', '-A');
    git('commit', '-q', '-m', 'Changes by hand');
    await app.comeBackToWindow();
    await expect(app.files.locator('[data-git]')).toHaveCount(0);

    // A merge that stops at a conflict: the file both sides changed says so, in a colour of its own.
    git('checkout', '-q', '-b', 'side');
    writeFileSync(path.join(folder, 'README.md'), '# Shop\n\nTheir line.\n');
    git('commit', '-q', '-am', 'Theirs');
    git('checkout', '-q', '-');
    writeFileSync(path.join(folder, 'README.md'), '# Shop\n\nMy line.\n');
    git('commit', '-q', '-am', 'Mine');
    expect(() => git('merge', 'side')).toThrow();
    await app.comeBackToWindow();
    await expect(row('README.md')).toHaveAttribute('data-git', 'conflict');
    await expect(row('README.md').getByRole('img', { name: /^In conflict/ })).toHaveText('!');
    expect(colours).not.toContain(await colourOf('README.md'));
  });

  test('FL-26 the list of changed files shows what git says of each file the same way, as one list and as a tree of folders', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    // Another program changes a file that is in the last commit and makes a new one in a new folder.
    writeFileSync(path.join(folder, 'README.md'), '# Shop\n\nChanged by hand.\n');
    mkdirSync(path.join(folder, 'app/api'), { recursive: true });
    writeFileSync(path.join(folder, 'app/api/wallets.py'), 'x = 1\n');
    await app.files.getByRole('button', { name: /^Changed/ }).click();
    // The rows of the list that is shown: the tree of all files stays behind it, out of sight.
    const row = (name: string) =>
      app.files.locator('.tree-row:visible', { has: app.page.getByText(name, { exact: true }) });
    const colourOf = (name: string) =>
      row(name)
        .locator('.label')
        .evaluate((label) => getComputedStyle(label).color);

    // One list: the changed file and the new one, each in its colour and with its letter.
    await expect(row('README.md')).toHaveAttribute('data-git', 'modified');
    await expect(row('README.md').getByRole('img', { name: 'Changed since the last commit' })).toHaveText('M');
    await expect(row('app/api/wallets.py')).toHaveAttribute('data-git', 'added');
    await expect(row('app/api/wallets.py').getByRole('img', { name: 'New: not in the last commit' })).toHaveText('N');
    expect(await colourOf('README.md')).not.toBe(await colourOf('app/api/wallets.py'));

    // A tree: the file under its folder keeps its colour and letter, and the folder has the colour of what it holds.
    await app.files
      .getByRole('group', { name: 'Show the changed files as' })
      .getByRole('button', { name: 'Tree' })
      .click();
    await expect(row('wallets.py')).toHaveAttribute('data-git', 'added');
    await expect(row('wallets.py').getByRole('img', { name: 'New: not in the last commit' })).toHaveText('N');
    await expect(row('app/api')).toHaveAttribute('data-git', 'added');
    await expect(row('app/api').getByRole('img')).toHaveCount(0);
    expect(await colourOf('app/api')).toBe(await colourOf('wallets.py'));
    await app.files
      .getByRole('group', { name: 'Show the changed files as' })
      .getByRole('button', { name: 'List' })
      .click();
  });

  test('FL-21 the tree is as it was left: open folders are open again after Home, after Settings and after a reload', async ({
    app,
    project,
  }) => {
    const shop = await project();
    for (const file of ['app/api/v1/routes.py', 'app/service/wallets.py', 'docs/notes.md']) shop.write(file, '');
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Folders']);
    await app.openHome();
    const title = unique('Describe the limiter');
    const taskId = await app.createTask({ text: title, folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const row = (name: string) => app.files.getByRole('button', { name, exact: true });
    const open = (name: string) => expect(row(name)).toHaveAttribute('aria-expanded', 'true');
    const closed = (name: string) => expect(row(name)).toHaveAttribute('aria-expanded', 'false');

    // Some folders are opened, one inside another, and one is left closed.
    await row('app').click();
    await row('api').click();
    await row('docs').click();
    await open('api');
    await closed('service');

    // To Home and back: the tree is as it was.
    await app.openHome();
    await app.openTask(taskId);
    await open('app');
    await open('api');
    await open('docs');
    await closed('service');
    await closed('v1');
    await expect(app.files.getByRole('button', { name: /^notes\.md/ })).toBeVisible();

    // A folder that is closed keeps what was open inside it: opened again, the inner one is open.
    await row('app').click();
    await expect(row('api')).toHaveCount(0);
    await app.openHome();
    await app.openTask(taskId);
    await closed('app');
    await row('app').click();
    await open('api');

    // From Settings there is a way straight back to the task, and the tree is as it was there too.
    await app.page.goto(`${app.core.url}/#/settings`);
    const back = app.page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: `Back to ${title}` });
    await back.click();
    await expect(app.page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    await open('app');
    await open('docs');

    // A reload keeps it, and a folder that is gone meanwhile is simply not there.
    rmSync(path.join(folder, 'docs'), { recursive: true });
    await app.page.reload();
    await open('app');
    await open('api');
    await expect(row('docs')).toHaveCount(0);
    // On a task's own page there is nowhere to go back to.
    await expect(
      app.page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: /^Back to/ }),
    ).toHaveCount(0);
  });
});

test.describe('The tree follows what happens on disk from outside the editor', () => {
  test('FL-09 what a terminal or another program makes, renames and removes shows in the tree and in "Changed", and nothing folds', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    // A row is named by its entry, and by who changed it when somebody did: "made.ts Changed by you".
    const row = (name: string) =>
      app.files.getByRole('button', { name: new RegExp(`^${name.replaceAll('.', '\\.')}${AFTER_NAME}$`) });
    const changed = app.files.getByRole('button', { name: /^Changed/ });

    // Something to keep: two folders open, a file picked.
    await app.openFile('README.md');
    await row('src').click();
    await row('middleware').click();
    await expect(row('rateLimit.ts')).toBeVisible();
    await expect(changed).toHaveText('Changed');

    // Made in the task's terminal, as in the report: the folder is there without a click.
    await app.openTerminal();
    await app.runInTerminal('mkdir from-terminal');
    await expect(row('from-terminal')).toBeVisible(SOON);

    // Made by another program, in the top folder and in an open one. A new file counts as changed; an empty folder does not.
    mkdirSync(path.join(folder, 'test2'));
    writeFileSync(path.join(folder, 'src/middleware/made.ts'), 'export const made = 1;\n');
    await expect(row('test2')).toBeVisible(SOON);
    await expect(row('made.ts')).toBeVisible(SOON);
    await expect(changed).toHaveText('Changed 1', SOON);
    // What was open is open, what was picked is picked.
    await expect(row('src')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('middleware')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('README.md')).toHaveAttribute('aria-current', 'true');

    // Renamed and removed outside: the rows follow, and so does the count.
    renameSync(path.join(folder, 'src/middleware/made.ts'), path.join(folder, 'src/middleware/renamed.ts'));
    await expect(row('renamed.ts')).toBeVisible(SOON);
    await expect(row('made.ts')).toHaveCount(0);
    await expect(changed).toHaveText('Changed 1', SOON);
    rmSync(path.join(folder, 'test2'), { recursive: true });
    rmSync(path.join(folder, 'src/middleware/renamed.ts'));
    await expect(row('test2')).toHaveCount(0, SOON);
    await expect(row('renamed.ts')).toHaveCount(0, SOON);
    await expect(changed).toHaveText('Changed', SOON);
    await expect(row('rateLimit.ts')).toBeVisible();

    // A folder that goes with what was open in it leaves nothing behind: made again, it is closed.
    mkdirSync(path.join(folder, 'docs/api'), { recursive: true });
    await row('docs').click();
    await expect(row('api')).toBeVisible(SOON);
    rmSync(path.join(folder, 'docs'), { recursive: true });
    await expect(row('docs')).toHaveCount(0, SOON);
    mkdirSync(path.join(folder, 'docs/other'), { recursive: true });
    await expect(row('docs')).toHaveAttribute('aria-expanded', 'false', SOON);

    // The open file was written by another program: the editor shows the new text.
    writeFileSync(path.join(folder, 'README.md'), '# Written elsewhere\n');
    await expect(app.editor).toContainText('Written elsewhere', SOON);
  });

  test('FL-10 in a folder without git a folder made in the terminal shows at once, and a name being typed is left alone', async ({
    app,
    project,
  }) => {
    const plain = await project({ git: false });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    const row = (name: string) => app.files.getByRole('button', { name, exact: true });
    await app.openTerminal();
    await app.runInTerminal('mkdir test2 && touch test2/inside.txt');
    await expect(row('test2')).toBeVisible(SOON);
    await row('test2').click();
    await expect(row('inside.txt')).toBeVisible();

    // A name is being typed in the tree while files appear next to it: the box keeps the keyboard and its text.
    await app.files.getByRole('button', { name: 'Rename README.md' }).click();
    const box = app.files.getByRole('textbox', { name: 'New name of README.md' });
    await box.fill('READ');
    writeFileSync(path.join(plain.dir, 'appeared.txt'), 'x\n');
    await expect(row('appeared.txt')).toBeVisible(SOON);
    await expect(box).toBeFocused();
    await expect(box).toHaveValue('READ');
    await app.page.keyboard.press('Escape');
    await expect(row('README.md')).toBeVisible();
  });

  test('FL-11 thousands of files at once, as an install makes them, do not flood the tree', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const row = (name: string) => app.files.getByRole('button', { name, exact: true });
    await row('src').click();
    await expect(row('middleware')).toBeVisible();

    // What the page asks the core and what the core tells it, counted from here on.
    const cdp = { reads: 0, batches: 0 };
    const count = (payload: string | Buffer, sent: boolean) => {
      if (typeof payload !== 'string') return;
      if (sent && payload.includes('"files.list"')) cdp.reads += 1;
      if (!sent && payload.includes('"files.disk"')) cdp.batches += 1;
    };
    // The page is loaded anew so that its connection is one this test listens to from its start.
    app.page.on('websocket', (socket) => {
      socket.on('framesent', (frame) => count(frame.payload, true));
      socket.on('framereceived', (frame) => count(frame.payload, false));
    });
    await app.page.reload();
    // The tree is as it was left: `src` is open again without a press.
    await expect(row('src')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('middleware')).toBeVisible();
    const before = { ...cdp };

    // Three thousand files in sixty folders of packages, written as fast as the disk takes them.
    for (let pack = 0; pack < 60; pack += 1) {
      const dir = path.join(folder, 'node_modules', `pack-${pack}`, 'lib');
      mkdirSync(dir, { recursive: true });
      for (let file = 0; file < 50; file += 1) writeFileSync(path.join(dir, `f${file}.js`), 'module.exports = 1;\n');
    }
    await expect(row('node_modules')).toBeVisible(SOON);
    // The flood has ended once the core has been quiet for a moment.
    await expect
      .poll(
        async () => {
          const seen = cdp.batches;
          await app.page.waitForTimeout(1500);
          return cdp.batches === seen;
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    // Told in a handful of batches, and the two folders on screen were read a few times each: not once for each file.
    expect(cdp.batches - before.batches).toBeLessThanOrEqual(12);
    expect(cdp.reads - before.reads).toBeLessThanOrEqual(24);
    // The page still answers, and what was open is open.
    await expect(row('middleware')).toBeVisible();
    await row('node_modules').click();
    await expect(row('pack-0')).toBeVisible();
    // The packages are not source: nothing of them counts as changed.
    await expect(app.files.getByRole('button', { name: /^Changed/ })).toHaveText('Changed');
  });
});

test.describe('Making a file or a folder where it was asked for', () => {
  for (const git of [true, false]) {
    test(`FL-13 a new entry goes into the folder whose row was used, next to what is picked, or to the top (${git ? 'a git project' : 'a folder without git'})`, async ({
      app,
      project,
    }) => {
      const shop = await project({ git });
      await app.openHome();
      const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
      const folder = await app.folderOf(taskId);
      const here = (file: string) => existsSync(path.join(folder, file));
      const row = (name: string) => app.files.getByRole('button', { name, exact: true });
      const inside = (of: string) => app.files.locator(`[data-folder="${of}"]`);
      const newFile = app.files.getByRole('button', { name: 'New file', exact: true });
      const newFolder = app.files.getByRole('button', { name: 'New folder', exact: true });
      const type = async (kind: 'file' | 'folder', within: string, name: string) => {
        // The name is typed inside the folder it will be in.
        const box = inside(within).getByRole('textbox', { name: `Name of the new ${kind}` });
        await expect(box).toBeFocused();
        await box.fill(name);
        await box.press('Enter');
        await expect(box).toHaveCount(0);
      };

      // An empty folder, as `mkdir app` in a terminal leaves it, opened in the tree.
      mkdirSync(path.join(folder, 'app'));
      await row('app').click();
      await expect(inside('app').getByText('Empty')).toBeVisible();

      // The plus of its row: the file is made in it, shown in it and opened.
      await app.files.getByRole('button', { name: 'New file in app', exact: true }).click();
      await type('file', 'app', '__init__.py');
      await expect(app.tab('__init__.py')).toHaveAttribute('aria-selected', 'true');
      await expect(inside('app').getByRole('button', { name: /^__init__\.py/ })).toBeVisible();
      expect(here('app/__init__.py')).toBe(true);
      expect(here('__init__.py')).toBe(false);

      // A folder is made in a folder too, by the button next to the plus.
      await app.files.getByRole('button', { name: 'New folder in app', exact: true }).click();
      await type('folder', 'app', 'routes');
      await expect(inside('app').getByRole('button', { name: 'routes', exact: true })).toBeVisible();
      expect(here('app/routes')).toBe(true);

      // A folder that was never opened: its plus opens it and takes the name inside.
      await expect(row('src')).toHaveAttribute('aria-expanded', 'false');
      await app.files.getByRole('button', { name: 'New file in src', exact: true }).click();
      await type('file', 'src', 'made.ts');
      await expect(row('src')).toHaveAttribute('aria-expanded', 'true');
      expect(here('src/made.ts')).toBe(true);
      // And a folder inside a folder.
      await app.files.getByRole('button', { name: 'New folder in src/middleware', exact: true }).click();
      await type('folder', 'src/middleware', 'deep');
      expect(here('src/middleware/deep')).toBe(true);

      // The buttons at the head of the tree make their entry in the folder that was pressed last,
      // also when that press closed it: it opens again for the name.
      await row('app').click();
      await expect(row('app')).toHaveAttribute('aria-expanded', 'false');
      await expect(newFile).toHaveAttribute('title', 'New file in app');
      await newFile.click();
      await type('file', 'app', 'main.py');
      expect(here('app/main.py')).toBe(true);
      expect(here('main.py')).toBe(false);
      await row('app').click();
      await row('app').click();
      await newFolder.click();
      await type('folder', 'app', 'models');
      expect(here('app/models')).toBe(true);

      // With a file picked they make it beside the file: in the folder the file is in.
      await app.openFile(DEMO_FILE);
      await expect(newFolder).toHaveAttribute('title', 'New folder in src/middleware');
      await newFolder.click();
      await type('folder', 'src/middleware', 'beside');
      expect(here('src/middleware/beside')).toBe(true);
      // The folders on the way are opened for the name, wherever the tree was folded.
      await app.files.getByRole('button', { name: 'Fold every folder' }).click();
      await newFile.click();
      await type('file', 'src/middleware', 'next.ts');
      expect(here('src/middleware/next.ts')).toBe(true);

      // With nothing picked they make it in the top folder.
      await pressGround(app);
      await expect(newFile).toHaveAttribute('title', 'New file');
      await newFile.click();
      const top = app.files.getByRole('textbox', { name: 'Name of the new file' });
      await expect(top).toBeFocused();
      expect(await top.evaluate((box) => box.closest('[data-folder]') === null)).toBe(true);
      await top.fill('top.txt');
      await top.press('Enter');
      await expect(app.tab('top.txt')).toHaveAttribute('aria-selected', 'true');
      expect(here('top.txt')).toBe(true);
    });
  }
});

test.describe('Moving files and folders in the tree', () => {
  /** The middle of a row of the tree, to press and to aim at. */
  // A box is where the row stands, seen or not: a row below the bottom of the list is shown first,
  // or the mouse would press whatever is there instead (where rows are taller, the list overflows).
  const middleOf = async (row: ReturnType<App['files']['getByRole']>) => {
    await row.scrollIntoViewIfNeeded();
    // And where it stays: what comes in above the tree (a file the task changed) moves it down, and a
    // press taken from where it was lands on whatever is there now.
    // The first look has nothing to compare with: the next one, a moment later, does.
    let box: Awaited<ReturnType<typeof row.boundingBox>> = null;
    await expect
      .poll(async () => {
        const was = box;
        box = await row.boundingBox();
        return was !== null && box !== null && was.x === box.x && was.y === box.y;
      })
      .toBe(true);
    box = box!;
    return { x: box.x + box.width / 3, y: box.y + box.height / 2 };
  };

  test('FL-14 a file is dragged into a folder and onto the empty ground; the folder under it is marked and opens when held over', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const here = (file: string) => existsSync(path.join(folder, file));
    const row = (name: string) =>
      app.files.getByRole('button', { name: new RegExp(`^${name.replaceAll('.', '\\.')}${AFTER_NAME}$`) });
    const { mouse } = app.page;
    const label = app.files.locator('.tree-drag');
    const marked = app.files.locator('.tree-line.drop');
    // The files the task changed are listed above the tree, a moment after a move. The tree moves down or
    // up with that list: a row is measured only once the list says what the move made of it.
    const changed = app.files.getByRole('list', { name: 'Changed by this task' }).getByRole('listitem');

    // A file that is open, with a line typed in it and not saved: it goes along.
    await app.openFile('README.md');
    await app.typeAtEndOf('# Shop', ' moved');
    await row('src').click();
    await expect(row('middleware')).toBeVisible();

    // Dragged onto a folder: its name follows the pointer, the folder is marked, nothing else is.
    const from = await middleOf(row('README.md'));
    await mouse.move(from.x, from.y);
    await mouse.down();
    const onSrc = await middleOf(row('src'));
    await mouse.move(onSrc.x, onSrc.y, { steps: 6 });
    await expect(label).toHaveText('README.md');
    await expect(marked).toHaveCount(1);
    await expect(marked.getByRole('button', { name: 'src', exact: true })).toBeVisible();
    if (process.env.SHOT) await app.page.screenshot({ path: process.env.SHOT });
    await mouse.up();
    await expect(label).toHaveCount(0);
    await expect(app.files.locator('[data-folder="src"]').getByRole('button', { name: /^README\.md/ })).toBeVisible();
    expect(here('src/README.md')).toBe(true);
    expect(here('README.md')).toBe(false);
    // Its tab followed it, with what was typed; the conversation says what happened, as for a rename.
    await app.tab('README.md').hover();
    await expect(app.page.getByRole('tooltip')).toContainText('src/README.md');
    expect(readIn(folder, 'src/README.md')).toContain('# Shop moved');
    await expect(app.activities.filter({ hasText: 'renamed' })).toContainText('src/README.md');
    // The drop was not a click: the folder it landed on is still open.
    await expect(row('src')).toHaveAttribute('aria-expanded', 'true');

    // Held over a closed folder, the folder opens; dropped on a file in it, it lands in that folder.
    await expect(row('middleware')).toHaveAttribute('aria-expanded', 'false');
    await expect(changed).toHaveCount(2);
    const pack = await middleOf(row('package.json'));
    await mouse.move(pack.x, pack.y);
    await mouse.down();
    const onMiddle = await middleOf(row('middleware'));
    await mouse.move(onMiddle.x, onMiddle.y, { steps: 6 });
    await expect(row('middleware')).toHaveAttribute('aria-expanded', 'true');
    const onFile = await middleOf(row('rateLimit.ts'));
    await mouse.move(onFile.x, onFile.y, { steps: 4 });
    await expect(marked.getByRole('button', { name: 'middleware', exact: true })).toBeVisible();
    await mouse.up();
    await expect(
      app.files.locator('[data-folder="src/middleware"]').getByRole('button', { name: /^package\.json/ }),
    ).toBeVisible();
    expect(here('src/middleware/package.json')).toBe(true);

    // Dropped on the empty ground of the tree, it goes to the top folder; the whole tree is marked.
    await expect(changed).toHaveCount(4);
    const back = await middleOf(row('package.json'));
    await mouse.move(back.x, back.y);
    await mouse.down();
    const tree = (await app.files.locator('.tree').boundingBox())!;
    await mouse.move(tree.x + tree.width / 2, tree.y + tree.height - 10, { steps: 8 });
    await expect(app.files.locator('.tree.drop')).toHaveCount(1);
    await expect(marked).toHaveCount(0);
    await mouse.up();
    await expect(app.files.locator('.tree > .tree-line').getByRole('button', { name: /^package\.json/ })).toBeVisible();
    expect(here('package.json')).toBe(true);
    expect(here('src/middleware/package.json')).toBe(false);

    // A folder moves with everything in it.
    await expect(changed).toHaveCount(2);
    const middle = await middleOf(row('middleware'));
    await mouse.move(middle.x, middle.y);
    await mouse.down();
    const ground = (await app.files.locator('.tree').boundingBox())!;
    await mouse.move(ground.x + ground.width / 2, ground.y + ground.height - 10, { steps: 8 });
    await expect(app.files.locator('.tree.drop')).toHaveCount(1);
    await mouse.up();
    await expect(
      app.files.locator('.tree > .tree-line').getByRole('button', { name: 'middleware', exact: true }),
    ).toBeVisible();
    expect(here('middleware/rateLimit.ts')).toBe(true);
    expect(here('src/middleware')).toBe(false);
  });

  test('FL-15 what cannot be is refused without a word; a taken name says so; Escape gives the drag up; a press is still a press', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const here = (file: string) => existsSync(path.join(folder, file));
    const row = (name: string) =>
      app.files.getByRole('button', { name: new RegExp(`^${name.replaceAll('.', '\\.')}${AFTER_NAME}$`) });
    const { mouse } = app.page;
    const marks = app.files.locator('.drop');
    const drag = async (from: string, to: string) => {
      const start = await middleOf(row(from).last());
      await mouse.move(start.x, start.y);
      await mouse.down();
      const end = await middleOf(row(to));
      await mouse.move(end.x, end.y, { steps: 6 });
      await expect(app.files.locator('.tree-drag')).toBeVisible();
    };
    await row('src').click();
    await expect(row('middleware')).toBeVisible();
    writeFileSync(path.join(folder, 'src/README.md'), 'another\n');
    await expect(row('README.md')).toHaveCount(2);
    // The new file is listed as changed above the tree, and the list grows with each change after it,
    // moving the tree down under a drag. Folded, it stays one line.
    await expect(app.files.getByRole('list', { name: 'Changed by this task' }).getByRole('listitem')).toHaveCount(1);
    await app.files.getByRole('button', { name: 'Fold the list' }).click();

    // A folder into a folder of its own, and a file onto the folder it is in: no mark, no move, no complaint.
    await drag('src', 'middleware');
    await expect(marks).toHaveCount(0);
    await mouse.up();
    await drag('app.ts', 'src');
    await expect(marks).toHaveCount(0);
    await mouse.up();
    expect(here('src/middleware/rateLimit.ts') && here('src/app.ts')).toBe(true);
    await expect(app.files.getByRole('alert')).toHaveCount(0);

    // A name that is taken where it would land: said as a rename says it, and nothing is overwritten.
    await drag('package.json', 'src');
    await mouse.up();
    await expect(
      app.files.locator('[data-folder="src"]').getByRole('button', { name: /^package\.json/ }),
    ).toBeVisible();
    writeFileSync(path.join(folder, 'package.json'), '{}\n');
    await expect(row('package.json')).toHaveCount(2);
    const top = app.files.locator('.tree > .tree-line').getByRole('button', { name: /^package\.json/ });
    const start = await middleOf(top);
    await mouse.move(start.x, start.y);
    await mouse.down();
    const onSrc = await middleOf(row('src'));
    await mouse.move(onSrc.x, onSrc.y, { steps: 6 });
    await mouse.up();
    await expect(app.files.getByRole('alert')).toContainText('There is already something called src/package.json');
    expect(readIn(folder, 'package.json')).toBe('{}\n');
    await app.files.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();

    // Escape gives a drag up, wherever it was; letting go afterwards neither moves nor presses anything.
    await drag('app.ts', 'middleware');
    await expect(marks).not.toHaveCount(0);
    await app.page.keyboard.press('Escape');
    await expect(app.files.locator('.tree-drag')).toHaveCount(0);
    await expect(marks).toHaveCount(0);
    await mouse.up();
    expect(here('src/app.ts')).toBe(true);
    await expect(row('middleware')).toHaveAttribute('aria-expanded', 'false');

    // A press without a drag is a press: a folder opens, a file opens, a name is changed in place.
    await row('middleware').click();
    await expect(row('middleware')).toHaveAttribute('aria-expanded', 'true');
    await row('app.ts').click();
    await expect(app.tab('app.ts')).toHaveAttribute('aria-selected', 'true');
    await app.files.getByRole('button', { name: 'Rename src/app.ts' }).click();
    const box = app.files.getByRole('textbox', { name: 'New name of src/app.ts' });
    await box.fill('main.ts');
    await box.press('Enter');
    await expect(app.tab('main.ts')).toHaveAttribute('aria-selected', 'true');
    expect(here('src/main.ts')).toBe(true);
  });

  test('FL-16 a row is cut and pasted with the keyboard, onto a folder or to the top', async ({ app, project }) => {
    const plain = await project({ git: false });
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    const folder = await app.folderOf(taskId);
    const here = (file: string) => existsSync(path.join(folder, file));
    const row = (name: string) => app.files.getByRole('button', { name, exact: true });
    const cut = app.files.getByRole('status');
    // Looks at the tree each time it is drawn, and notes a file that has a row in two folders at once.
    await app.files.evaluate((tree) => {
      const seen: string[] = ((window as unknown as { twice: string[] }).twice = []);
      new MutationObserver(() => {
        for (const name of ['README.md', 'package.json']) {
          const rows = [...tree.querySelectorAll<HTMLElement>('.tree-row[data-path]')].map((one) => one.dataset.path!);
          const found = rows.filter((path) => path.split('/').pop() === name);
          if (found.length > 1) seen.push(found.join(' and '));
        }
      }).observe(tree, { childList: true, subtree: true });
    });

    await row('README.md').focus();
    await app.page.keyboard.press('ControlOrMeta+x');
    await expect(cut).toContainText('README.md is cut.');
    // Pasted on a folder, it goes into it, and the folder opens to show it.
    await row('src').focus();
    await app.page.keyboard.press('ControlOrMeta+v');
    await expect(cut).toHaveCount(0);
    await expect.poll(() => here('src/README.md')).toBe(true);
    await expect(row('src')).toHaveAttribute('aria-expanded', 'true');
    await expect(row('README.md')).toHaveAttribute('data-path', 'src/README.md');

    // Pasted on a file, it lands beside the file. Escape, or "Leave it", lets a cut row be.
    await row('package.json').focus();
    await app.page.keyboard.press('ControlOrMeta+x');
    await app.page.keyboard.press('Escape');
    await expect(cut).toHaveCount(0);
    await app.page.keyboard.press('ControlOrMeta+x');
    await row('README.md').focus();
    await app.page.keyboard.press('ControlOrMeta+v');
    await expect(
      app.files.locator('[data-folder="src"]').getByRole('button', { name: 'package.json', exact: true }),
    ).toBeVisible();
    expect(here('src/package.json')).toBe(true);

    // And back to the top folder, which has no row to paste on.
    await row('package.json').focus();
    await app.page.keyboard.press('ControlOrMeta+x');
    await cut.getByRole('button', { name: 'To the top folder' }).click();
    await expect.poll(() => here('package.json')).toBe(true);
    expect(here('src/package.json')).toBe(false);
    await expect(row('package.json')).toHaveAttribute('data-path', 'package.json');
    // A file that moved was never shown in both places.
    expect(await app.page.evaluate(() => (window as unknown as { twice: string[] }).twice)).toEqual([]);

    // In the box a name is typed in, the same keys cut and paste text, as everywhere.
    await app.files.getByRole('button', { name: 'Rename package.json' }).click();
    const box = app.files.getByRole('textbox', { name: 'New name of package.json' });
    await expect(box).toBeFocused();
    // The name without its ending is selected as the box opens: that is what the key cuts.
    await expect.poll(() => box.evaluate((el: HTMLInputElement) => el.selectionEnd)).toBe('package'.length);
    await box.press('ControlOrMeta+x');
    await expect(box).toHaveValue('.json');
    await expect(cut).toHaveCount(0);
    await box.press('Escape');
  });
});

test.describe('Over the tree: the files the task changed, the open ones, or both', () => {
  /** The switch over the list: what it lists. */
  const which = (app: App) => app.files.getByRole('group', { name: 'Which files to list' });

  test('FL-27 the files this task changed are listed over the tree, each with what it adds and takes away, new and deleted, and what is not committed; a press opens one', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, stdio: 'pipe' });
    // Before the task changed anything the list says so, and the tree is under it as it always was.
    await expect(app.files.getByRole('heading', { name: 'Changed by this task' })).toBeVisible();
    await expect(which(app).getByRole('button', { name: 'Touched', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(app.files.getByText('This task has not changed a file yet.')).toBeVisible();
    await expect(app.files.getByRole('button', { name: 'src', exact: true })).toBeVisible();

    // The task's branch commits a change of one file, then makes a file and deletes one without committing.
    const composeLines = readIn(folder, 'compose.yaml').trimEnd().split('\n').length;
    writeFileSync(path.join(folder, 'README.md'), '# Shop\n\nChanged by the task.\n');
    git('commit', '-q', '-am', 'Say what changed');
    mkdirSync(path.join(folder, 'notes'));
    writeFileSync(path.join(folder, 'notes/plan.md'), 'one\ntwo\n');
    rmSync(path.join(folder, 'compose.yaml'));
    await app.comeBackToWindow();

    const list = app.files.getByRole('list', { name: 'Changed by this task' });
    await expect(list.getByRole('listitem')).toHaveCount(3);
    // The committed one: its lines, and no ring.
    const readme = list.getByRole('button', { name: /^Open README\.md/ });
    await expect(readme).toContainText('+1');
    await expect(readme).toContainText('−1');
    await expect(readme.getByRole('img', { name: 'Not committed' })).toHaveCount(0);
    // The new one: under its folder, said to be new, with the ring of what is not committed.
    const plan = list.getByRole('button', { name: /^Open plan\.md/ });
    await expect(plan).toContainText('notes');
    await expect(plan).toContainText('+2');
    await expect(plan).toContainText('new');
    await expect(plan.getByRole('img', { name: 'Not committed' })).toBeVisible();
    // The deleted one cannot be opened: it says what it was and that it is gone.
    await expect(list.getByRole('button', { name: /compose\.yaml/ })).toHaveCount(0);
    const gone = list.getByRole('listitem').filter({ hasText: 'compose.yaml' });
    await expect(gone).toContainText(`−${composeLines}`);
    await expect(gone).toContainText('deleted');
    // The head adds them up; the foot says what the ring means and leads to Changes.
    await expect(app.files.getByTitle(/^Lines added and taken away/)).toHaveText(`+3−${composeLines + 1}`);
    await expect(app.files.getByText('not committed', { exact: true })).toBeVisible();

    // The tree's own rows are still found by their names alone: the list names its rows by what a press does.
    await expect(app.files.getByRole('button', { name: /^README\.md/ })).toHaveCount(1);
    // A press opens the file to stay, and the row says it is the one in front.
    await readme.click();
    await expect(app.tab('README.md')).toHaveAttribute('aria-selected', 'true');
    await expect(readme).toHaveAttribute('aria-current', 'true');
    await expect(app.tab('README.md')).not.toHaveClass(/passing/);
    await app.files.getByRole('button', { name: 'Open Changes' }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/changes$/);
  });

  test('FL-28 the list shows the open files, or both with a mark on each; a press goes to the tab and a file is closed from here; the choice and the fold are kept', async ({
    app,
    project,
    browserName,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    writeFileSync(path.join(folder, 'README.md'), '# Shop\n\nChanged by the task.\n');
    await app.openFile('src/app.ts');
    await app.openFile('package.json');

    // Open: the files with a tab, in the order of the tabs, each with its folder.
    await which(app).getByRole('button', { name: 'Open', exact: true }).click();
    const open = app.files.getByRole('list', { name: 'Open in the editor' });
    await expect(open.getByRole('listitem')).toHaveCount(2);
    await expect(open.getByRole('button', { name: /^Open / })).toHaveText([/app\.ts\s*src/, /package\.json/]);
    await open.getByRole('button', { name: /^Open app\.ts/ }).click();
    await expect(app.tab('app.ts')).toHaveAttribute('aria-selected', 'true');
    // Closed from the list, the tab goes too.
    await open.getByRole('button', { name: 'Close the tab of package.json' }).click();
    await expect(app.tab('package.json')).toHaveCount(0);
    await expect(open.getByRole('listitem')).toHaveCount(1);
    // A file only looked at, by one press in the tree, is not listed: the tree stays still for a second press.
    await app.files.getByRole('button', { name: /^README\.md/ }).click();
    await expect(app.tab('README.md')).toHaveClass(/passing/);
    await expect(open.getByRole('listitem')).toHaveCount(1);

    // Both: the changed file first, then the open one, each with a mark that says which it is.
    await which(app).getByRole('button', { name: 'Both', exact: true }).click();
    const both = app.files.getByRole('list', { name: 'Changed or open' });
    await expect(both.getByRole('listitem')).toHaveCount(2);
    const marks = (index: number) => both.getByRole('listitem').nth(index).locator('.touched-mark');
    await expect(both.getByRole('listitem').nth(0)).toContainText('README.md');
    await expect(marks(0)).toHaveText(['touched']);
    await expect(both.getByRole('listitem').nth(1)).toContainText('app.ts');
    await expect(marks(1)).toHaveText(['open']);
    // Opened, the changed file is both; only an open file can be closed from here.
    await expect(both.getByRole('button', { name: /^Close the tab of/ })).toHaveCount(1);
    await both.getByRole('button', { name: /^Open README\.md/ }).click();
    await expect(app.tab('README.md')).toHaveAttribute('aria-selected', 'true');
    await expect(marks(0)).toHaveText(['both']);
    await expect(both.getByRole('button', { name: 'Close the tab of README.md' })).toBeVisible();

    // Every row has a name, and the text stands out from its ground, in both themes.
    if (browserName === 'chromium') {
      for (const theme of ['dark', 'light'] as const) {
        if (theme === 'light') {
          await app.page.evaluate(() => localStorage.setItem('ae.theme', 'light'));
          await app.page.reload();
        }
        await expect(app.page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(both.getByRole('listitem')).toHaveCount(2);
        const found = await new AxeBuilder({ page: app.page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .include('.touched-block')
          .analyze();
        expect(
          found.violations.map((rule) => `${rule.id}: ${rule.nodes.map((node) => node.target).join(' ')}`),
        ).toEqual([]);
      }
    }

    // The choice is there after a reload; so is the fold.
    await app.page.reload();
    await expect(which(app).getByRole('button', { name: 'Both', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await app.files.getByRole('button', { name: 'Fold the list' }).click();
    await expect(which(app)).toBeHidden();
    await expect(both).toBeHidden();
    // Folded, the head still says what the list holds.
    await expect(app.files.getByRole('heading', { name: 'Changed or open' })).toBeVisible();
    await app.page.reload();
    await expect(app.files.getByRole('button', { name: 'Unfold the list' })).toHaveAttribute('aria-expanded', 'false');
    await expect(both).toBeHidden();
    await app.files.getByRole('button', { name: 'Unfold the list' }).click();
    await expect(both.getByRole('listitem')).toHaveCount(2);
  });

  test('FL-29 a task in the folder of its project, on the branch it started from, lists what is not committed; a folder without git says why', async ({
    app,
    project,
  }) => {
    /** Opens a folder to work on by hand, as it is. */
    const byHand = async (dir: string) => {
      await app.openHome();
      await app.page.getByLabel('Agent', { exact: true }).selectOption({ label: 'No agent: I work by hand' });
      await app.page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
      await app.page.getByLabel('Folder of the new project').fill(dir);
      await app.page.getByRole('button', { name: 'Open', exact: true }).click();
      await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    };
    const shop = await project();
    await byHand(shop.dir);
    writeFileSync(path.join(shop.dir, 'README.md'), '# Shop\n\nChanged by hand.\n');
    await app.comeBackToWindow();
    // There is no branch to compare with: the list is what is not committed, and says so.
    const list = app.files.getByRole('list', { name: 'Not committed' });
    await expect(list.getByRole('button', { name: /^Open README\.md/ })).toContainText('+1');
    // Every file of it is not committed: no ring on each, and no line about the ring.
    await expect(list.getByRole('img', { name: 'Not committed' })).toHaveCount(0);
    await expect(app.files.getByText('not committed', { exact: true })).toHaveCount(0);
    await expect(app.files.getByRole('button', { name: 'Open Changes' })).toBeVisible();

    const plain = await project({ git: false });
    await byHand(plain.dir);
    await expect(
      app.files.getByText('This task works in a folder without git, so there is nothing to compare with'),
    ).toBeVisible();
    // The open files are listed all the same.
    await app.openFile('README.md');
    await which(app).getByRole('button', { name: 'Open', exact: true }).click();
    await expect(
      app.files.getByRole('list', { name: 'Open in the editor' }).getByRole('button', { name: /^Open README\.md/ }),
    ).toBeVisible();
  });

  test('FL-30 a change that comes between the two presses on a file does not move the tree: the file that was pressed opens', async ({
    app,
    project,
  }) => {
    const { page } = app;
    // How often the core has answered what the task changed: the list is drawn from that.
    const asked = new Set<unknown>();
    let answers = 0;
    page.on('websocket', (socket) => {
      const read = (payload: string | Buffer) => JSON.parse(String(payload)) as { id?: unknown; method?: string };
      socket.on('framesent', ({ payload }) => {
        const { id, method } = read(payload);
        if (method === 'git.files') asked.add(id);
      });
      socket.on('framereceived', ({ payload }) => {
        if (asked.delete(read(payload).id)) answers += 1;
      });
    });
    await page.clock.install();
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await expect(app.files.getByText('This task has not changed a file yet.')).toBeVisible();
    const row = app.files.getByRole('button', { name: /^README\.md/ });
    const top = async () => (await row.boundingBox())!.y;

    // The page's clock stands still, so however slow the computer is, the second press comes in time.
    await page.clock.pauseAt(Date.now() + 60_000);
    const box = (await row.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    writeFileSync(path.join(folder, 'package.json'), '{}\n');
    const before = answers;
    await app.comeBackToWindow();
    await page.clock.runFor(200);
    await expect.poll(() => answers).toBeGreaterThan(before);
    expect(await top()).toBe(box.y);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await expect(app.tab('README.md')).toHaveAttribute('aria-selected', 'true');
    await expect(app.tab('README.md')).not.toHaveClass(/passing/);
    await expect(page.getByRole('group', { name: 'Open files' }).getByRole('tab')).toHaveCount(1);

    // With both presses made, the list says what changed and the tree makes room for it.
    await page.clock.runFor(1);
    await expect(
      app.files
        .getByRole('list', { name: 'Changed by this task' })
        .getByRole('button', { name: /^Open package\.json/ }),
    ).toBeVisible();
    expect(await top()).toBeGreaterThan(box.y);

    // One press is held for as long as a second may follow, and no longer.
    await row.click();
    writeFileSync(path.join(folder, 'compose.yaml'), '{}\n');
    await app.comeBackToWindow();
    const soFar = answers;
    await page.clock.runFor(200);
    await expect.poll(() => answers).toBeGreaterThan(soFar);
    const listed = app.files.getByRole('list', { name: 'Changed by this task' }).getByRole('listitem');
    await expect(listed).toHaveCount(1);
    await page.clock.runFor(500);
    await expect(listed).toHaveCount(2);
  });
});
