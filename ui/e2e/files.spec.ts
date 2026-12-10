import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEMO_FILE, DEMO_TEXT, expect, readIn, test, unique, type App } from './support/fixtures';

/** Presses the empty ground of the tree, under its last row: after that nothing in the tree is picked. */
async function pressGround(app: App) {
  const tree = app.files.locator('.tree');
  const box = (await tree.boundingBox())!;
  await tree.click({ position: { x: box.width / 2, y: box.height - 8 } });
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
    const row = (name: string) => tree.getByRole('button', { name, exact: true });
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
    const changed = tree.getByRole('button', { name: 'notes/plan.md', exact: true });
    await expect(changed.locator('.file-icon')).toHaveAttribute('data-tone', 'words');
    expect(taskId).toBeTruthy();
  });
});

/** How soon the tree shows what happened on disk. The promise is "about a second". */
const SOON = { timeout: 3000 };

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
      app.files.getByRole('button', { name: new RegExp(`^${name.replaceAll('.', '\\.')}( Changed by you)?$`) });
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
    await expect(row('src')).toBeVisible();
    await row('src').click();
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
