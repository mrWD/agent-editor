import AxeBuilder from '@axe-core/playwright';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, unique, type App, type Project, type ProjectOptions } from './support/fixtures';

/**
 * The panel under the code as the design has it ("Bottom panel" A, B and C): tabs that say how
 * things stand, the services at the left of Run with what the picked one prints at the right,
 * the problems by file, and a terminal beside them. The practice language server marks every
 * FIXME in a `.practice` file as an error; the `docker` stand-in lets `worker` stop with code 3.
 */

const NOTES = 'notes.practice';
/** The red of a pill on a tab, in the dark theme: the red of bad news, a shade nearer the text. */
const RED_WORDS = 'color(srgb 0.985882 0.597059 0.599412)';

/** A project with a file the practice language server finds two errors in, in its first commit. */
async function withNotes(project: (options?: ProjectOptions) => Promise<Project>, options: ProjectOptions = {}) {
  const shop = await project(options);
  shop.write(NOTES, 'alpha\nbeta FIXME gamma\nlast FIXME\n');
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'Practice files']);
  return shop;
}

/** A tab of the panel by its name, whatever it says after it. */
const tab = (app: App, name: string) => app.bottom.getByRole('button', { name: new RegExp(`^${name}( |$)`) });
const problems = (app: App) => app.bottom.getByRole('region', { name: 'Problems', exact: true });
const beside = (app: App) => app.bottom.getByRole('region', { name: 'Terminal beside the problems' });
const sideBySide = (app: App) => app.bottom.getByRole('button', { name: 'Side by side' });

test.describe('The panel under the code as the design has it', () => {
  test('BP-01 each tab says after its name how things stand: what runs, what did not start, and errors', async ({
    app,
    project,
  }) => {
    const shop = await withNotes(project, { worker: true });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openBottom('Run');
    await expect(app.services).toBeVisible();

    // Nothing runs, nothing was tested, no file is open: the tabs say nothing after their names.
    await expect(tab(app, 'Run')).toHaveText('Run');
    await expect(tab(app, 'Tests')).toHaveText('Tests');
    await expect(tab(app, 'Problems')).toHaveText('Problems');

    // A service that runs: how many, with a green dot.
    await app.service('dev').getByRole('button', { name: 'Start' }).click();
    await expect(tab(app, 'Run')).toHaveText('Run 1 running');
    await expect(tab(app, 'Run').locator('.bottom-dot')).toHaveCSS('background-color', 'rgb(91, 208, 138)');

    // One that did not start is said first, in red: it is what wants a look.
    await app.service('worker').getByRole('button', { name: 'Start' }).click();
    await expect(app.service('worker')).toContainText('did not start');
    await expect(app.service('worker')).toContainText('It stopped with code 3. The log says why.');
    await expect(tab(app, 'Run')).toHaveText('Run 1 failed');
    await expect(tab(app, 'Run').locator('.bottom-pill')).toHaveCSS('color', RED_WORDS);

    // Errors in an open file: how many, in red.
    await app.openFile(NOTES);
    await expect(tab(app, 'Problems')).toHaveText('Problems 2');
    await expect(tab(app, 'Problems').locator('.bottom-pill')).toHaveCSS('color', RED_WORDS);

    // Stopped on purpose, a service is no failure: the tab says what still runs.
    await app.service('dev').getByRole('button', { name: 'Stop' }).click();
    await expect(app.service('dev')).toContainText('stopped');
    await expect(tab(app, 'Run')).toHaveText('Run 1 failed');
  });

  test('BP-02 the name of a service shows what it prints at the right; Clear empties it, Open in Preview goes there', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openBottom('Run');

    // Nothing runs: the column at the right says how to show something.
    await expect(app.bottom.getByRole('region', { name: 'Output', exact: true })).toContainText(
      'Press the name of a service to see what it prints.',
    );

    // A command that runs shows by itself what it prints, and its row is the picked one.
    const dev = app.service('dev');
    await dev.getByRole('button', { name: 'Start' }).click();
    const devOutput = app.bottom.getByRole('region', { name: 'Output of dev' });
    await expect(devOutput.locator('.xterm-rows')).toContainText('Local: http://localhost:4567/');
    await expect(dev.getByRole('button', { name: 'dev', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(devOutput).toContainText('follows as it prints');

    // Clear empties what is shown, as "Clear" of the terminal's menu does.
    await devOutput.getByRole('button', { name: 'Clear' }).click();
    await expect(devOutput.locator('.xterm-rows')).not.toContainText('Local: http://localhost:4567/');

    // Another service: its name picks it. A database is not what Preview shows, so it has no way there.
    const db = app.service('db');
    await db.getByRole('button', { name: 'Start' }).click();
    await expect(db.getByText(/^localhost:\d+$/)).toBeVisible();
    await db.getByRole('button', { name: 'db', exact: true }).click();
    const dbOutput = app.bottom.getByRole('region', { name: 'Output of db' });
    await expect(dbOutput.locator('.xterm-rows')).toContainText('database system is ready to accept connections');
    await expect(db.getByRole('button', { name: 'db', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(dev.getByRole('button', { name: 'dev', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(dbOutput.getByRole('link', { name: 'Open in Preview' })).toHaveCount(0);

    // The dev server's output has the way to the Preview, which shows that server.
    await dev.getByRole('button', { name: 'dev', exact: true }).click();
    await devOutput.getByRole('link', { name: 'Open in Preview' }).click();
    await expect(app.page).toHaveURL(/\/preview$/);
    await app.showView('Code');
    await app.bottom.getByRole('button', { name: 'Stop all' }).click();
  });

  test('BP-03 problems are grouped by file, which says when it is not committed; a file goes to the agent', async ({
    app,
    project,
  }) => {
    const shop = await withNotes(project);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    // A file of the task alone, in no commit yet.
    writeFileSync(path.join(await app.folderOf(taskId), 'more.practice'), 'one FIXME\n');
    await app.openFile(NOTES);
    await app.openFile('more.practice');
    await expect(tab(app, 'Problems')).toHaveText('Problems 3');
    await app.openBottom('Problems');

    // How many, of what kind, in how many files; then each file with its own.
    const list = problems(app);
    await expect(list).toContainText('3 problems');
    await expect(list).toContainText('3 errors');
    await expect(list).toContainText('in 2 files');
    await expect(list).toContainText('From failed checks, and from the language servers of open files.');
    const notes = list.getByRole('group', { name: NOTES, exact: true });
    const more = list.getByRole('group', { name: 'more.practice', exact: true });
    await expect(notes.locator('.problem')).toHaveText([
      /FIXME: finish this before it ships.*2:6.*practice/,
      /FIXME: finish this before it ships.*3:6.*practice/,
    ]);
    await expect(more.locator('.problem')).toHaveText([/FIXME: finish this before it ships.*1:5.*practice/]);
    await expect(more).toContainText('not committed');
    await expect(notes).not.toContainText('not committed');

    // A file folds away and comes back.
    const fold = notes.getByRole('button', { name: NOTES, exact: true });
    await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(notes.locator('.problem')).toHaveCount(0);
    await fold.click();
    await expect(notes.locator('.problem')).toHaveCount(2);

    // A press opens the file at the problem, and the row stays marked.
    await notes.locator('.problem').nth(1).click();
    await expect(app.tab(NOTES)).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 3, column 6', { exact: true })).toBeVisible();
    await expect(notes.locator('.problem').nth(1)).toHaveAttribute('aria-current', 'true');

    // Errors only: every problem here is one, so all stay.
    const errorsOnly = list.getByRole('button', { name: 'Errors only' });
    await errorsOnly.click();
    await expect(errorsOnly).toHaveAttribute('aria-pressed', 'true');
    await expect(list.locator('.problem')).toHaveCount(3);
    await errorsOnly.click();
    await expect(errorsOnly).toHaveAttribute('aria-pressed', 'false');

    // One file's problems go to the task's agent, each with its place, kind and source.
    await more.getByRole('button', { name: 'Ask Practice agent to fix this file' }).click();
    await expect(app.messages.last()).toContainText('The editor shows this problem in more.practice:');
    await expect(app.messages.last()).toContainText('- 1:5 error: FIXME: finish this before it ships (practice)');
    await expect(app.messages.last()).toContainText('Fix it, then say what you changed.');
  });

  test('BP-06 a terminal stands beside the problems, takes keys, and what it printed can go with a message', async ({
    app,
    project,
  }) => {
    const shop = await withNotes(project);
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openFile(NOTES);
    // The switch is offered on the Problems tab only.
    await app.openBottom('Run');
    await expect(sideBySide(app)).toHaveCount(0);
    await app.openBottom('Problems');
    await expect(sideBySide(app)).toHaveAttribute('aria-pressed', 'false');

    await sideBySide(app).click();
    await expect(sideBySide(app)).toHaveAttribute('aria-pressed', 'true');
    const rows = beside(app).locator('.xterm-rows').first();
    await expect(rows).toHaveText(/\S/);
    await expect(problems(app).locator('.problem')).toHaveCount(2);
    // Side by side: the list at the left, the terminal at the right.
    const [left, right] = [(await problems(app).boundingBox())!, (await beside(app).boundingBox())!];
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width - 1);
    expect(Math.abs(right.y - left.y)).toBeLessThan(2);

    // It takes keys.
    await beside(app).getByRole('textbox', { name: 'Terminal input' }).first().focus();
    await app.page.keyboard.type('echo beside-$((6*7))');
    await app.page.keyboard.press('Enter');
    await expect(rows).toContainText('beside-42');

    // What it printed can go with the next message to the agent.
    await beside(app).getByRole('button', { name: 'Add the output to your message' }).click();
    await expect(
      app.conversation.getByRole('list', { name: 'Goes with your message', exact: true }).getByRole('listitem'),
    ).toHaveText([/^Output of Terminal\d+ lines?×$/]);

    // It is the shell of the Terminal tab, not another one.
    await app.openBottom('Terminal');
    await expect(app.terminal).toContainText('beside-42');
    await expect(app.bottom.locator('.bottom-shell')).toHaveCount(1);

    // Back on Problems it stands beside them again, until the split is closed.
    await app.openBottom('Problems');
    await expect(beside(app)).toBeVisible();
    await beside(app).getByRole('button', { name: 'Close the split' }).click();
    await expect(beside(app)).toHaveCount(0);
    await expect(sideBySide(app)).toHaveAttribute('aria-pressed', 'false');
    await expect(problems(app).locator('.problem')).toHaveCount(2);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`BP-07 Run, and the problems with a terminal beside them, pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      const shop = await withNotes(project, { worker: true });
      await app.openHome();
      await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
      await expect(app.page.locator('html')).toHaveAttribute('data-theme', theme);
      const read = async () => {
        const found = await new AxeBuilder({ page: app.page })
          .include('.bottom')
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .exclude('.xterm')
          .analyze();
        return found.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        );
      };
      await app.openBottom('Run');
      await app.bottom.getByRole('button', { name: 'Start all' }).click();
      await expect(app.service('worker')).toContainText('did not start');
      await expect(app.bottom.getByRole('region', { name: 'Output of dev' })).toBeVisible();
      expect.soft(await read(), 'Run, with one service that did not start').toEqual([]);

      await app.openFile(NOTES);
      await app.openBottom('Problems');
      await sideBySide(app).click();
      await expect(beside(app).locator('.xterm-rows').first()).toHaveText(/\S/);
      expect.soft(await read(), 'Problems with a terminal beside them').toEqual([]);
      await app.openBottom('Run');
      await app.bottom.getByRole('button', { name: 'Stop all' }).click();
    });
  }
});
