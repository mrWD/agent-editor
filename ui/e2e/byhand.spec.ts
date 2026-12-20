import { existsSync } from 'node:fs';
import path from 'node:path';
import { AGENT, expect, PLAIN_ANSWER, readIn, test, unique, type App } from './support/fixtures';

/** A task nobody but the user works on: a folder, a new branch or a working copy, opened with no agent. */

const NO_AGENT = 'No agent: I work by hand';
/** The pane at the right of a task that has no agent. */
const pane = (app: App) => app.page.getByRole('complementary', { name: /^What was done in this task/ });
const note = (app: App) => app.page.getByRole('region', { name: 'Nobody works on this task' });

/** Fills the row of Home for work by hand and opens the task. */
async function openByHand(
  app: App,
  options: { folder?: string; project?: string; text?: string; where?: RegExp; branch?: string },
): Promise<string> {
  const { page } = app;
  await page.getByLabel('Agent', { exact: true }).selectOption({ label: NO_AGENT });
  const projects = page.getByLabel('Project', { exact: true });
  if (options.folder) {
    await projects.selectOption({ label: 'Another folder' });
    await page.getByLabel('Folder of the new project').fill(options.folder);
  } else if (options.project) {
    await projects.selectOption({ label: options.project });
  }
  if (options.text) await page.getByRole('textbox', { name: 'New task' }).fill(options.text);
  if (options.where) {
    // The places are asked of the core once the project is picked.
    const where = page.getByLabel('Where to work');
    const one = where.locator('option').filter({ hasText: options.where });
    await expect(one).toHaveCount(1);
    // The option's own text, read from it alone: Firefox's page crashes when all the options of this row
    // are read at once after a pick in it.
    const label = await one.textContent();
    await where.selectOption({ label: label! });
  }
  if (options.branch) await page.getByLabel('Name of the new branch').fill(options.branch);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.waitForURL(/#\/task\/[^/]+\/code$/);
  await expect(pane(app)).toBeVisible();
  return app.taskId();
}

test.describe('Working by hand, with no agent', () => {
  test('BH-01 BH-02 a folder without git is opened with no agent: the workbench works, nothing is started, and it is handed to an agent later', async ({
    app,
    project,
  }) => {
    const plain = await project({ git: false });
    await app.openHome();
    // Nothing has to be described, and nothing is said about tokens: there is no agent to spend them.
    const taskId = await openByHand(app, { folder: plain.dir });
    const task = await app.core.task(taskId);
    expect(task.cwd).toBe(plain.dir);
    expect(task.state).toBe('asleep');
    expect(task.branch).toBeNull();

    // The pane says plainly that nobody works on it, offers to hand it over, and has no box to write in.
    await expect(note(app)).toContainText('Nobody is working on this task but you.');
    await expect(note(app).getByRole('button', { name: `Hand the task to ${AGENT}` })).toBeVisible();
    await expect(app.page.getByRole('textbox', { name: /^Message / })).toBeHidden();
    await expect(pane(app)).not.toContainText('Your turn');
    await expect(pane(app)).not.toContainText('No agent is running');
    await expect(app.page.locator('.subbar .state')).toHaveText('by hand');
    await expect(app.page.getByText('Pick a file on the left')).toBeVisible();
    await expect(app.page.locator('.center-note')).not.toContainText('is told what you changed');
    if (process.env.SHOT) await app.page.screenshot({ path: process.env.SHOT });

    // The workbench is all there: a file is edited and saved, the terminal runs in the folder.
    await app.openFile('README.md');
    await app.typeAtEndOf('# Shop', ' by hand');
    await app.saveWithKeyboard();
    expect(readIn(plain.dir, 'README.md')).toContain('# Shop by hand');
    await expect(app.files.getByRole('button', { name: /^Changed/ })).toHaveText('Changed 1');
    await app.openTerminal();
    await app.runInTerminal('echo "in-$(basename "$PWD")"');
    await expect(app.terminal).toContainText(`in-${path.basename(plain.dir)}`);

    // No agent was started by any of it.
    const { events } = await app.core.request<{ events: { type: string }[] }>('tasks.history', { taskId });
    expect(events.some((event) => event.type === 'agent_started')).toBe(false);

    // Home lists it apart from the tasks an agent has finished a turn of.
    await app.goHome();
    await expect(app.stageRow('By hand', `By hand in ${plain.name}`)).toContainText(plain.dir);
    await expect(app.stageRow('Your turn', `By hand in ${plain.name}`)).toHaveCount(0);
    // Opening the same folder again leads to the task that is there.
    expect(await openByHand(app, { project: plain.name })).toBe(taskId);

    // Handed to an agent, it is a task like any other: the agent starts with the first message.
    await note(app)
      .getByRole('button', { name: `Hand the task to ${AGENT}` })
      .click();
    await expect(app.conversation).toBeVisible();
    await expect(app.conversation).toContainText(`The task was handed from nobody to ${AGENT}.`);
    await app.say('What does the limiter allow?');
    await expect(app.answers.last()).toHaveText(PLAIN_ANSWER);
  });

  test('BH-03 in a git project the work goes on in its folder, on a new branch or in a working copy it has', async ({
    app,
    project,
    core,
  }) => {
    const shop = await project();
    // A working copy made outside the editor, as `git worktree add` makes it.
    const extra = path.join(path.dirname(shop.dir), `${shop.name}-extra`);
    shop.git(['worktree', 'add', '-q', '-b', 'feat/extra', extra]);
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.goHome();

    // A new branch with a name of the user's: a working copy of its own, as a task with an agent gets.
    const title = unique('Try a cache');
    const onBranch = await openByHand(app, {
      project: shop.name,
      text: title,
      where: /^On a new branch/,
      branch: 'feat/by-hand',
    });
    const first = await core.task(onBranch);
    expect(first.branch).toBe('feat/by-hand');
    expect(first.cwd.startsWith(path.join(core.dataDir, 'worktrees'))).toBe(true);
    expect(shop.git(['symbolic-ref', '--short', 'HEAD'], first.cwd)).toBe('feat/by-hand');
    await expect(app.page.locator('.subbar')).toContainText('feat/by-hand');
    // Its changes are seen and committed by hand; nobody is there to be asked for the message.
    await app.openFile('README.md');
    await app.typeAtEndOf('# Shop', ' cached');
    await app.saveWithKeyboard();
    await app.showView('Changes');
    await expect(app.page.getByRole('region', { name: 'Git: what goes in, commit, push' })).toContainText('README.md');
    await expect(app.page.getByRole('button', { name: /to write it$/ })).toHaveCount(0);

    // The project's folder itself, on the branch it is on.
    await app.goHome();
    const inFolder = await openByHand(app, { project: shop.name, where: /^In the project's folder, on main$/ });
    const second = await core.task(inFolder);
    expect(second.cwd).toBe(shop.dir);
    expect(second.branch).toBe('main');
    await expect(app.files.getByRole('button', { name: 'package.json', exact: true })).toBeVisible();

    // A working copy the project has already: the task works there, and it is offered by its folder and branch.
    await app.goHome();
    const inCopy = await openByHand(app, { project: shop.name, where: /-extra, on feat\/extra$/ });
    const third = await core.task(inCopy);
    expect(third.cwd).toBe(extra);
    expect(third.branch).toBe('feat/extra');

    // All three stand under "By hand" on Home; archiving them leaves the user's folders where they are.
    await app.goHome();
    await expect(app.tasksAt('By hand')).toHaveCount(3);
    await expect(app.stageRow('By hand', title)).toContainText('On feat/by-hand');
    await app.stageRow('By hand', 'By hand on feat/extra').getByRole('button', { name: 'Archive' }).click();
    await expect(app.tasksAt('By hand')).toHaveCount(2);
    expect(existsSync(path.join(extra, 'README.md'))).toBe(true);
  });
});
