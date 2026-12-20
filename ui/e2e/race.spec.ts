import AxeBuilder from '@axe-core/playwright';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Locator } from '@playwright/test';
import type { Core } from './support/core';
import { AGENT, AGENT_LINE, DEMO_FILE, expect, test, unique, type App, type Project } from './support/fixtures';

/** The second practice agent, as the core with `twoAgents` names it. */
const SECOND = 'Second practice agent';
/** The third practice agent, there with `threeAgents`. */
const THIRD = 'Third practice agent';
/** What the practice agent says after an edit it was allowed to make. */
const DONE = 'Done. The limit now comes from config instead of a fixed 5. One file changed.';
const NOT_ALLOWED = 'I left the file as it was, because the edit was not allowed.';

type Listed = { id: string; agentId: string; title: string; cwd: string; branch: string; race: unknown };

const pane = (app: App, agent: string) =>
  app.page.getByRole('complementary', { name: `Conversation with ${agent}`, exact: true });
const talkingTo = (app: App) => app.page.getByRole('group', { name: 'Talking to' });
/** The card that ends a race over the conversation: in every view of an entrant but Compare. */
const pickCard = (app: App) => app.page.getByRole('region', { name: 'Pick a result' });
/** The race's own bar over the comparison. */
const raceBar = (app: App) => app.page.getByRole('region', { name: 'The race', exact: true });
const board = (app: App) => app.page.getByRole('table', { name: 'The results side by side' });
/** What can be done with one result, under its column of the table. */
const actions = (app: App, agent: string) => app.page.getByRole('group', { name: `${agent}'s result`, exact: true });
const tab = (app: App, name: string) => app.page.getByRole('tab', { name: new RegExp(`^${name}`) });
const verdict = (app: App) => app.page.getByRole('region', { name: 'Your turn' });

/**
 * One cell of the table: the row named `row`, in the column of `agent`. The columns are found by
 * their heads, the first practice agent's name being part of no other.
 */
function cell(app: App, row: string, agent: string): Locator {
  const column = agent === AGENT ? 2 : 3;
  return board(app)
    .getByRole('row', { name: new RegExp(`^${row}`) })
    .locator(`> :nth-child(${column})`);
}
const views = (app: App) => app.page.getByRole('navigation', { name: 'Views of this task' });
const raceButton = (app: App) => app.page.getByRole('button', { name: 'Race', exact: true });

/** Writes a file into one entrant's copy of the code, as if its agent had. */
function writeIn(entrant: Listed, file: string, text: string) {
  writeFileSync(path.join(entrant.cwd, file), text);
}
/** The branches the core made for tasks of a project and has not removed. */
const taskBranches = (shop: Project) =>
  shop.git(['branch', '--list', 'task/*', '--format=%(refname:short)']).split('\n').filter(Boolean);

/** The entrants of the race with this task text, the first practice agent's first. */
async function entrants(core: Core, title: string): Promise<Listed[]> {
  const tasks = await core.request<Listed[]>('tasks.list');
  return tasks.filter((task) => task.title === title).sort((a, b) => a.agentId.localeCompare(b.agentId));
}

/**
 * Starts a race through the form on Home: both practice agents get the same
 * text. It ends on the Compare view of the first agent's task.
 */
async function startRace(app: App, options: { text: string; folder?: string; project?: string }) {
  const { page } = app;
  await page.getByRole('textbox', { name: 'New task' }).fill(options.text);
  const projects = page.getByLabel('Project', { exact: true });
  if (options.folder) {
    await projects.selectOption({ label: 'Another folder' });
    await page.getByLabel('Folder of the new project').fill(options.folder);
  } else if (options.project) {
    await projects.selectOption({ label: options.project });
  }
  await raceButton(app).click();
  const ticks = page.getByRole('group', { name: 'Agents in the race' });
  // The agent picked for one task is in already; the others are ticked by hand.
  await expect(ticks.getByRole('checkbox', { name: AGENT, exact: true })).toBeChecked();
  await expect(ticks.getByRole('checkbox', { name: SECOND })).not.toBeChecked();
  await ticks.getByRole('checkbox', { name: SECOND }).check();
  await page.getByRole('button', { name: 'Start the race' }).click();
}

/** Starts a race whose entrants only answer a question, and waits until both have. */
async function finishedRace(app: App, folder: string): Promise<{ title: string; first: Listed; second: Listed }> {
  const title = unique('Describe the limiter');
  await app.openHome();
  await startRace(app, { text: title, folder });
  await app.page.waitForURL(/#\/task\/[^/]+\/compare$/);
  await expect(raceBar(app).getByRole('status')).toHaveText(/^Finished /);
  const [first, second] = await entrants(app.core, title);
  return { title, first: first!, second: second! };
}

/**
 * Starts a race in which both agents make the change, and waits until both have. The second
 * agent's result then does more, by hand: a line at the top of the demo file, a file of its own
 * and a dependency. It ends on the Compare view of the first agent's task, read anew.
 */
async function twoResults(app: App, folder: string): Promise<{ title: string; first: Listed; second: Listed }> {
  const title = unique('Fix the login limit');
  await app.openHome();
  await startRace(app, { text: title, folder });
  await app.page.waitForURL(/#\/task\/[^/]+\/compare$/);
  await app.answer('Allow this edit');
  await talkingTo(app).getByRole('button', { name: SECOND }).click();
  await pane(app, SECOND).getByRole('button', { name: 'Allow this edit', exact: true }).click();
  await expect(raceBar(app).getByRole('status')).toHaveText(/^Finished /);
  const [first, second] = await entrants(app.core, title);
  const demo = readFileSync(path.join(second!.cwd, DEMO_FILE), 'utf8');
  writeIn(second!, DEMO_FILE, `// Login limits come from config.\n${demo}`);
  writeIn(second!, 'src/limits.ts', 'export const limits = { login: 5 };\n');
  writeIn(second!, 'requirements.txt', 'slowapi==0.1.9\n');
  await app.openTask(first!.id, 'compare');
  await expect(cell(app, 'Lines changed', SECOND)).toContainText('in 3 files');
  return { title, first: first!, second: second! };
}

test.describe('A race: one task, several agents', () => {
  test.use({ twoAgents: true });

  test('RC-01 a race is started from Home; both agents answer; Compare shows each with its numbers and the diff of one', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Fix the login limit');
    await startRace(app, { text: title, folder: shop.dir });

    // It lands on the Compare view of the first agent's task: first in the switcher, and the one shown.
    await app.page.waitForURL(/#\/task\/[^/]+\/compare$/);
    await expect(views(app).getByRole('link').first()).toHaveText('Compare');
    await expect(views(app).getByRole('link', { name: 'Compare' })).toHaveAttribute('aria-current', 'page');
    await expect(raceBar(app)).toContainText('Same task, two agents, each in its own copy of the code');
    await expect(raceBar(app).getByRole('status')).toHaveText('Two wait for your answer');
    await expect(cell(app, 'Time', AGENT)).toHaveText('waits for you');
    await expect(cell(app, 'What it says', SECOND)).toHaveText('It asked a question and waits for your answer.');
    // The results' table is where a result is taken: the card over the conversation stays away.
    await expect(pickCard(app)).toHaveCount(0);

    // Two ordinary tasks with the same text, each in its own working copy on its own branch.
    const [first, second] = await entrants(core, title);
    expect([first!.agentId, second!.agentId]).toEqual(['mock', 'mock-2']);
    expect(first!.cwd).not.toBe(second!.cwd);
    expect(first!.branch).not.toBe(second!.branch);
    expect(app.taskId()).toBe(first!.id);

    // The first agent may edit: its column gets what it said, how long it took and what it changed.
    await app.answer('Allow this edit');
    await expect(cell(app, 'What it says', AGENT)).toHaveText(DONE);
    await expect(cell(app, 'Lines changed', AGENT)).toHaveText('+1 −1 in 1 file');
    await expect(cell(app, 'Time', AGENT)).toHaveText(/^\d+ (s|min)/);
    await expect(cell(app, 'Checks', AGENT)).toHaveText('No checks');
    await expect(cell(app, 'New dependencies', AGENT)).toHaveText('None');
    // The practice agent reports what it costs: nothing.
    await expect(cell(app, 'Cost', AGENT)).toHaveText('$0.00');
    await expect(cell(app, 'Tests', AGENT)).toHaveText('Not run here');
    await expect(raceBar(app).getByRole('status')).toHaveText('One waits for your answer');

    // "Diff" shows its change, line by line, in By agent.
    await actions(app, AGENT).getByRole('button', { name: 'Diff', exact: true }).click();
    await expect(tab(app, 'By agent')).toHaveAttribute('aria-selected', 'true');
    const change = app.page.getByRole('region', { name: `${AGENT}'s change to ${DEMO_FILE}` });
    await expect(change).toContainText(DEMO_FILE);
    await expect(change.locator('.race-oline.removed', { hasText: 'limit: 5,' })).toBeVisible();
    await expect(change.locator('.race-oline.added', { hasText: AGENT_LINE.trim() })).toBeVisible();
    await expect(change.locator('.race-oline.same', { hasText: 'windowMs: 60 * 1000,' })).toBeVisible();

    // The second agent is not allowed to: its column says so and shows no change.
    await tab(app, 'Results').click();
    await talkingTo(app).getByRole('button', { name: SECOND }).click();
    await app.page.waitForURL(new RegExp(`#/task/${second!.id}/compare$`));
    await pane(app, SECOND).getByRole('button', { name: 'Do not edit', exact: true }).click();
    await expect(cell(app, 'What it says', SECOND)).toHaveText(NOT_ALLOWED);
    await expect(cell(app, 'Lines changed', SECOND)).toHaveText('No file changed');
    await expect(cell(app, 'Time', SECOND)).toHaveText(/^\d+ (s|min)/);
    await expect(raceBar(app).getByRole('status')).toHaveText('Finished just now');
    // The first agent's numbers are still in its column, next to the second's; the column of the one in the chat says so.
    await expect(cell(app, 'Lines changed', AGENT)).toHaveText('+1 −1 in 1 file');
    await expect(board(app).getByRole('columnheader', { name: /in the chat/ })).toContainText(SECOND);

    // The change is in the first agent's copy only.
    expect(shop.read(DEMO_FILE)).toContain('limit: 5,');
    expect(existsSync(first!.cwd) && existsSync(second!.cwd)).toBe(true);
  });

  test('RC-02 "Talking to" goes from one entrant to the other and keeps the view; the checks of each are its own', async ({
    app,
    project,
  }) => {
    const shop = await project({ scripts: { lint: "echo 'no problems found'" } });
    const { first, second } = await finishedRace(app, shop.dir);

    // The first agent's task is on screen: its column is the one in the chat, and the conversation is with it.
    await expect(board(app).getByRole('columnheader', { name: /in the chat/ })).toContainText(AGENT);
    await expect(pane(app, AGENT)).toBeVisible();
    await expect(talkingTo(app).getByRole('button', { name: AGENT, exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(talkingTo(app).getByRole('button', { name: SECOND })).toHaveAttribute('aria-pressed', 'false');

    // "Talking to" the other shows the same comparison, with the conversation of the other.
    await talkingTo(app).getByRole('button', { name: SECOND }).click();
    await app.page.waitForURL(new RegExp(`#/task/${second.id}/compare$`));
    await expect(board(app).getByRole('columnheader', { name: /in the chat/ })).toContainText(SECOND);
    await expect(pane(app, SECOND)).toBeVisible();

    // "Talking to" keeps the view: from the code of one entrant to the code of the other.
    await views(app).getByRole('link', { name: /^Code/ }).click();
    await app.page.waitForURL(new RegExp(`#/task/${second.id}/code$`));
    // Away from Compare, the card that takes a result stands over the conversation.
    await expect(pickCard(app).getByRole('button', { name: `Use ${SECOND}'s result` })).toBeVisible();
    await talkingTo(app).getByRole('button', { name: AGENT, exact: true }).click();
    await app.page.waitForURL(new RegExp(`#/task/${first.id}/code$`));
    await expect(pane(app, AGENT)).toBeVisible();
    await expect(app.files).toBeVisible();
    // The link "Race" at the head of the conversation leads back to the comparison.
    await pane(app, AGENT).getByRole('link', { name: 'Race', exact: true }).click();
    await app.page.waitForURL(new RegExp(`#/task/${first.id}/compare$`));

    // The checks of each entrant are its own: run for one, they show in its column only.
    await expect(cell(app, 'Checks', AGENT)).toHaveText('Checks not run yet');
    await cell(app, 'Checks', AGENT).getByRole('link', { name: 'Checks not run yet' }).click();
    await app.page.waitForURL(new RegExp(`#/task/${first.id}/checks$`));
    await app.page
      .getByRole('region', { name: 'How the checks stand' })
      .getByRole('button', { name: 'Run all', exact: true })
      .click();
    await views(app).getByRole('link', { name: 'Compare' }).click();
    await expect(cell(app, 'Checks', AGENT)).toContainText('All checks passed');
    await expect(cell(app, 'Checks', SECOND)).toHaveText('Checks not run yet');
    // Every check passed for one of them only: that is the best of the row.
    await expect(cell(app, 'Checks', AGENT)).toContainText('best');
  });

  test('RC-03 Home lists the entrants as ordinary tasks and marks them as a race', async ({ app, project }) => {
    const shop = await project();
    const { title, first } = await finishedRace(app, shop.dir);
    await app.goHome();

    const rows = app.tasksAt('Your turn').filter({ hasText: title });
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: `Race · ${AGENT}` }).first()).toBeVisible();
    await expect(rows.filter({ hasText: `Race · ${SECOND}` })).toHaveCount(1);
    // The mark opens the comparison; the name opens the task as any other.
    await rows.getByRole('link', { name: `Race · ${AGENT}`, exact: true }).click();
    await app.page.waitForURL(new RegExp(`#/task/${first.id}/compare$`));
    await expect(board(app).getByRole('columnheader', { name: new RegExp(`^${AGENT}`) })).toBeVisible();
  });

  test('RC-04 picking a result asks twice, then the other entrant is gone from Home and from disk', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const { title, first, second } = await finishedRace(app, shop.dir);
    expect(taskBranches(shop)).toHaveLength(2);

    await expect(verdict(app).getByRole('heading', { name: 'Pick a result' })).toBeVisible();
    await expect(verdict(app)).toContainText('Taking one removes the other copy of the code.');
    await expect(
      cell(app, 'Review notes', AGENT).getByRole('button', { name: `Ask ${SECOND} to review it` }),
    ).toBeVisible();
    await expect(app.page.getByRole('button', { name: 'Discard both' })).toBeVisible();

    // The first press only asks; nothing is removed by it.
    const take = actions(app, AGENT);
    await take.getByRole('button', { name: 'Take this one' }).click();
    await expect(take.getByRole('button', { name: 'Really remove the other copy?' })).toBeVisible();
    expect(await entrants(core, title)).toHaveLength(2);
    await take.getByRole('button', { name: 'Really remove the other copy?' }).click();

    // The picked task is an ordinary one now: no Compare, no card, and its changes are on screen.
    await app.page.waitForURL(new RegExp(`#/task/${first.id}/changes$`));
    await expect(views(app).getByRole('link', { name: 'Compare' })).toHaveCount(0);
    await expect(pickCard(app)).toHaveCount(0);
    await expect(talkingTo(app)).toHaveCount(0);
    await expect(pane(app, AGENT)).toBeVisible();

    // The other one is archived, and its working copy and branch are removed.
    const left = await entrants(core, title);
    expect(left.map((task) => task.id)).toEqual([first.id]);
    expect(left[0]!.race).toBeNull();
    expect(existsSync(second.cwd)).toBe(false);
    expect(existsSync(first.cwd)).toBe(true);
    expect(taskBranches(shop)).toEqual([first.branch]);

    await app.goHome();
    const rows = app.homeTasks.filter({ hasText: title });
    await expect(rows).toHaveCount(1);
    await expect(rows.locator('.race-tag')).toHaveCount(0);
    // A link to the comparison that is no more shows the task's changes instead.
    await app.openTask(first.id, 'compare');
    await app.page.waitForURL(new RegExp(`#/task/${first.id}/changes$`));
  });

  test('RC-05 another entrant reviews a result first: it gets the change as text, in its own conversation', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Fix the login limit');
    await startRace(app, { text: title, folder: shop.dir });
    await app.page.waitForURL(/#\/task\/[^/]+\/compare$/);
    await app.answer('Allow this edit');
    await expect(cell(app, 'Lines changed', AGENT)).toHaveText('+1 −1 in 1 file');

    // The other agent is still waiting for an answer, so it cannot review yet.
    const ask = cell(app, 'Review notes', AGENT).getByRole('button', { name: `Ask ${SECOND} to review it` });
    await expect(ask).toBeDisabled();
    await expect(verdict(app)).toContainText('One of two is still at work');
    await expect(cell(app, 'Review notes', AGENT)).toContainText('None yet.');
    await talkingTo(app).getByRole('button', { name: SECOND }).click();
    await pane(app, SECOND).getByRole('button', { name: 'Do not edit', exact: true }).click();
    await expect(cell(app, 'What it says', SECOND)).toHaveText(NOT_ALLOWED);
    // A result that changed nothing has nothing to review.
    await expect(
      cell(app, 'Review notes', SECOND).getByRole('button', { name: `Ask ${AGENT} to review it` }),
    ).toBeDisabled();

    await talkingTo(app).getByRole('button', { name: AGENT, exact: true }).click();
    await expect(ask).toBeEnabled();
    await ask.click();
    await expect(app.page.locator('.race-note[role="status"]')).toHaveText(
      `${SECOND} is reviewing ${AGENT}'s result. Its answer comes in its own conversation.`,
    );
    // What it said comes into the table, under the result it is about.
    await expect(cell(app, 'Review notes', AGENT)).toContainText(
      `${SECOND}: The limiter allows five attempts a minute and answers 429 after that. Nothing was changed.`,
    );

    // The reviewer's conversation holds the request, with the change in it, and its answer.
    await talkingTo(app).getByRole('button', { name: SECOND }).click();
    const reviewer = pane(app, SECOND);
    const request = reviewer.locator('.bubble').last();
    await expect(request).toContainText(`Another agent, ${AGENT}, worked on the same task as you`);
    await expect(request).toContainText(title);
    await expect(request).toContainText(`--- ${DEMO_FILE} (modified, +1 -1)`);
    await expect(request).toContainText('-  limit: 5,');
    await expect(request).toContainText(`+${AGENT_LINE}`);
    await expect(reviewer).toContainText(`You asked for a review of ${AGENT}'s result.`);
    await expect(reviewer.getByRole('article').last()).toContainText('Nothing was changed.');

    // Nothing else changed: both are still in the race, and the reviewer's column still tells of its own work.
    await expect(cell(app, 'What it says', SECOND)).toHaveText(NOT_ALLOWED);
    await expect(cell(app, 'What it says', AGENT)).toHaveText(DONE);
    await expect(app.page.getByRole('button', { name: 'Discard both' })).toBeVisible();
  });

  test('RC-06 discarding a race asks twice, then every entrant is gone from Home and from disk', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const { title, first, second } = await finishedRace(app, shop.dir);

    await app.page.getByRole('button', { name: 'Discard both' }).click();
    await expect(app.page.getByRole('button', { name: 'Really discard?' })).toBeVisible();
    expect(await entrants(core, title)).toHaveLength(2);
    await app.page.getByRole('button', { name: 'Really discard?' }).click();

    await app.page.waitForURL(/#\/$/);
    await expect(app.page.getByRole('textbox', { name: 'New task' })).toBeVisible();
    await expect(app.homeTasks.filter({ hasText: title })).toHaveCount(0);
    expect(await entrants(core, title)).toHaveLength(0);
    expect(existsSync(first.cwd) || existsSync(second.cwd)).toBe(false);
    expect(taskBranches(shop)).toEqual([]);
    // The project itself is as it was.
    expect(shop.git(['status', '--porcelain'])).toBe('');
  });

  test('RC-07 "Run the race again" starts a new race with the same text and agents; the old one stays', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const { title, first } = await finishedRace(app, shop.dir);

    await raceBar(app).getByRole('button', { name: 'Run the race again' }).click();
    await app.page.waitForURL((url) => /#\/task\/[^/]+\/compare$/.test(url.hash) && !url.hash.includes(first.id));
    await expect(raceBar(app).getByRole('status')).toHaveText(/^Finished /);
    await expect(actions(app, AGENT)).toBeVisible();
    await expect(actions(app, SECOND)).toBeVisible();

    const all = await entrants(core, title);
    expect(all.map((task) => task.agentId)).toEqual(['mock', 'mock', 'mock-2', 'mock-2']);
    const races = new Set(all.map((task) => JSON.stringify(task.race)));
    expect(races.size).toBe(2);
    // "Talking to" of the new race offers its own two entrants only.
    await expect(talkingTo(app).getByRole('button')).toHaveCount(2);
    await app.goHome();
    await expect(app.homeTasks.filter({ hasText: title })).toHaveCount(4);
  });

  test('RC-13 Files lists what each result changed; By file lays one file of each along the base; By agent marks the lines the other changed too', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const { second } = await twoResults(app, shop.dir);

    // Files: every file once, with what each result did to it.
    await tab(app, 'Files').click();
    await expect(app.page.getByRole('region', { name: 'Files changed' })).toContainText(
      '3 in all: 1 changed by both, 2 by one agent alone',
    );
    const files = app.page.getByRole('table', { name: 'The files each result changed' });
    const demo = files.getByRole('row', { name: /^rateLimit\.ts both/ });
    await expect(demo.getByRole('cell').nth(0)).toHaveText('+1 −1');
    await expect(demo.getByRole('cell').nth(1)).toHaveText('+2 −1');
    const manifest = files.getByRole('row', { name: new RegExp(`^requirements\\.txt only ${SECOND}`) });
    await expect(manifest.getByRole('cell').nth(0)).toHaveText('not touched');
    await expect(manifest.getByRole('cell').nth(1)).toContainText('new');
    await expect(manifest.getByRole('cell').nth(1)).toContainText('adds slowapi');
    await tab(app, 'Results').click();
    await expect(cell(app, 'New dependencies', SECOND)).toHaveText('slowapi');
    await expect(cell(app, 'New dependencies', AGENT)).toContainText('None');
    await tab(app, 'Files').click();
    // Only those one agent changed alone, then all of them as a list.
    const which = app.page.getByRole('group', { name: 'Which files' });
    await which.getByRole('button', { name: /^By one agent/ }).click();
    await expect(demo).toHaveCount(0);
    await which.getByRole('button', { name: /^All/ }).click();
    await app.page.getByRole('group', { name: 'Show the files' }).getByRole('button', { name: 'List' }).click();
    await expect(files.getByRole('row', { name: /^src\/middleware\/rateLimit\.ts both/ })).toBeVisible();

    // "Side by side" opens the file in By file: each result's lines on the base's rows.
    await files
      .getByRole('row', { name: /^src\/middleware\/rateLimit\.ts both/ })
      .getByRole('button', { name: 'Side by side' })
      .click();
    await expect(tab(app, 'By file')).toHaveAttribute('aria-selected', 'true');
    const byFile = app.page.getByRole('region', { name: 'By file' });
    await expect(byFile.getByRole('combobox')).toHaveValue(DEMO_FILE);
    await expect(byFile).toContainText('Lines 1 to 4');
    await expect(byFile).toContainText('changed by both');
    await expect(byFile.locator('.race-acell.added', { hasText: '// Login limits come from config.' })).toHaveCount(1);
    await expect(byFile.locator('.race-acell.removed', { hasText: 'limit: 5,' })).toHaveCount(2);
    // The result in the chat is the one kept; a file can be taken from the other.
    await expect(byFile.getByRole('group', { name: `${AGENT}'s file`, exact: true })).toContainText(
      'The file that is kept',
    );
    await expect(
      byFile
        .getByRole('group', { name: `${SECOND}'s file`, exact: true })
        .getByRole('button', { name: `Take this file from ${SECOND}` }),
    ).toBeVisible();
    // Shown alone, the other's lines go.
    await byFile.getByRole('group', { name: 'Show' }).getByRole('button', { name: SECOND }).click();
    await expect(byFile).toContainText(`changed by ${AGENT}`);
    await expect(byFile.locator('.race-acell.added', { hasText: '// Login limits come from config.' })).toHaveCount(0);
    await byFile.getByRole('group', { name: 'Show' }).getByRole('button', { name: SECOND }).click();

    // By agent: the second's whole change, with marks where the first changed the same lines.
    await tab(app, 'By agent').click();
    const byAgent = app.page.getByRole('region', { name: 'By agent' });
    await byAgent.getByRole('combobox').selectOption({ label: `${SECOND}'s change` });
    await expect(byAgent.getByRole('navigation', { name: `Files of ${SECOND}'s change` })).toContainText(
      `${SECOND} changed 3`,
    );
    await byAgent.getByRole('button', { name: /^rateLimit\.ts/ }).click();
    const change = byAgent.getByRole('region', { name: `${SECOND}'s change to ${DEMO_FILE}` });
    await expect(change.locator('.race-oline.removed', { hasText: 'limit: 5,' })).toContainText('takes it out too');
    await expect(change.locator('.race-oline.added', { hasText: AGENT_LINE.trim() })).toContainText('the same line');
    await expect(change.locator('.race-oline.added', { hasText: '// Login limits' }).locator('.race-mark')).toHaveCount(
      0,
    );
    // A line's number opens the result's own file at that line.
    await change
      .locator('.race-oline.added', { hasText: '// Login limits' })
      .getByRole('button', { name: '1', exact: true })
      .click();
    await app.page.waitForURL(new RegExp(`#/task/${second.id}/code$`));
  });

  test('RC-14 parts of another result are taken into the one kept: the mix is written into its copy, the other is removed', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const { title, first, second } = await twoResults(app, shop.dir);
    await tab(app, 'By file').click();
    const byFile = app.page.getByRole('region', { name: 'By file' });
    await byFile.getByRole('combobox').selectOption(DEMO_FILE);
    await byFile.getByRole('button', { name: 'Against each other' }).click();

    // The one in the chat against the other: one part differs, the line only the second has.
    const part = byFile.getByRole('region', { name: 'Part 1 of 1' });
    await expect(part).toContainText(`only in ${SECOND}'s`);
    await expect(part).toContainText(`Now: left out`);
    await part.getByRole('button', { name: `Take this part from ${SECOND}` }).click();
    await expect(part).toContainText(`Taken from ${SECOND}`);
    const mix = app.page.getByRole('group', { name: 'The mix' });
    await expect(mix).toContainText(`Mix: ${AGENT}'s result + 1 part from ${SECOND}`);
    // A whole file of the second's too.
    await byFile.getByRole('combobox').selectOption('src/limits.ts');
    await byFile.getByRole('button', { name: `Take this file from ${SECOND}` }).click();
    await expect(mix).toContainText(`Mix: ${AGENT}'s result + 1 file and 1 part from ${SECOND}`);
    // Nothing is written before the mix is taken.
    expect(readFileSync(path.join(first.cwd, DEMO_FILE), 'utf8')).not.toContain('// Login limits');

    await mix.getByRole('button', { name: 'Take this mix' }).click();
    await mix.getByRole('button', { name: 'Really remove the other copy?' }).click();
    await app.page.waitForURL(new RegExp(`#/task/${first.id}/changes$`));
    const mixed = readFileSync(path.join(first.cwd, DEMO_FILE), 'utf8');
    expect(mixed.startsWith('// Login limits come from config.\n')).toBe(true);
    expect(mixed).toContain(AGENT_LINE);
    expect(readFileSync(path.join(first.cwd, 'src/limits.ts'), 'utf8')).toBe('export const limits = { login: 5 };\n');
    // What was not taken stays out, and the other result is gone.
    expect(existsSync(path.join(first.cwd, 'requirements.txt'))).toBe(false);
    expect(existsSync(second.cwd)).toBe(false);
    expect((await entrants(core, title)).map((task) => task.id)).toEqual([first.id]);
    await expect(pane(app, AGENT)).toContainText(
      `Taken into this result from the others: ${DEMO_FILE} from ${SECOND}, one part; src/limits.ts from ${SECOND}, the whole file.`,
    );
  });

  test('RC-15 a result is archived and brought back with its copy; one removed for good is gone and the race goes on', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const { title, second } = await finishedRace(app, shop.dir);

    await actions(app, SECOND).getByRole('button', { name: 'Archive' }).click();
    await expect(cell(app, 'Checks', SECOND)).toContainText('archived');
    await expect(cell(app, 'Checks', SECOND)).toContainText('Its copy of the code is kept.');
    await expect(cell(app, 'What it says', SECOND)).toHaveText('');
    await expect(raceBar(app).getByRole('status')).toHaveText(/^Finished .* · One set aside$/);
    expect(existsSync(second.cwd)).toBe(true);
    await expect(verdict(app)).toContainText('the archived one too');
    // With one result left there is nothing to pick between.
    await app.page.getByRole('button', { name: 'Ask an agent to pick the best' }).click();
    await expect(app.page.getByRole('menuitem', { name: AGENT, exact: true })).toBeDisabled();
    await app.page.keyboard.press('Escape');
    await expect(app.page.getByRole('menu')).toHaveCount(0);

    await actions(app, SECOND).getByRole('button', { name: 'Bring it back' }).click();
    await expect(cell(app, 'What it says', SECOND)).toHaveText(/^The limiter allows five attempts/);
    await expect(raceBar(app).getByRole('status')).toHaveText(/^Finished [^·]*$/);

    // Removed for good: asked twice, then its task, copy and branch are gone; the race goes on.
    await actions(app, SECOND).getByRole('button', { name: 'Archive' }).click();
    await actions(app, SECOND).getByRole('button', { name: 'Remove for good' }).click();
    await actions(app, SECOND).getByRole('button', { name: 'Really remove it?' }).click();
    await expect(actions(app, SECOND)).toHaveCount(0);
    expect(existsSync(second.cwd)).toBe(false);
    expect(await entrants(core, title)).toHaveLength(1);
    expect(taskBranches(shop)).toHaveLength(1);
    await expect(raceBar(app)).toContainText('The same task went to several agents. One result is left.');
    await expect(actions(app, AGENT).getByRole('button', { name: 'Take this one' })).toBeVisible();
  });

  test('RC-16 an agent picks the best result and says why; its pick is put away with "Not this one" or taken', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const { title, first } = await finishedRace(app, shop.dir);

    await app.page.getByRole('button', { name: 'Ask an agent to pick the best' }).click();
    await app.page.getByRole('menuitem', { name: SECOND }).click();
    await expect(verdict(app)).toContainText(`${SECOND} picks ${AGENT}'s result`);
    await expect(verdict(app)).toContainText(
      'You asked it to pick the best of the two results. Its own result was one of them.',
    );
    const reasons = verdict(app).getByRole('listitem');
    await expect(reasons).toHaveCount(2);
    await expect(reasons.nth(0)).toContainText('For it: It does what the task asks, and no more.');
    await expect(reasons.nth(1)).toContainText('A doubt: No test shows that the limit holds.');
    // The question and the answer are in its own conversation; picking is not its own work.
    await talkingTo(app).getByRole('button', { name: SECOND }).click();
    await expect(pane(app, SECOND)).toContainText('You asked it to pick the best of two results.');
    await expect(pane(app, SECOND).locator('.bubble').last()).toContainText('### Result 1: Practice agent');
    await expect(cell(app, 'What it says', SECOND)).toHaveText(/^The limiter allows five attempts/);

    await verdict(app).getByRole('button', { name: 'Not this one' }).click();
    await expect(verdict(app).getByRole('heading', { name: 'Pick a result' })).toBeVisible();

    // Asked again, of the other agent: its pick is taken, and the other result goes.
    await app.page.getByRole('button', { name: 'Ask an agent to pick the best' }).click();
    await app.page.getByRole('menuitem', { name: AGENT, exact: true }).click();
    await expect(verdict(app)).toContainText(`${AGENT} picks ${AGENT}'s result`);
    await verdict(app).getByRole('button', { name: 'Take its pick' }).click();
    await verdict(app).getByRole('button', { name: 'Really remove the other copy?' }).click();
    await app.page.waitForURL(new RegExp(`#/task/${first.id}/changes$`));
    expect((await entrants(core, title)).map((task) => task.id)).toEqual([first.id]);
  });

  test('RC-17 "Fix it by hand" takes one result and hands its task to you: no agent works on it any more', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const { title, first, second } = await finishedRace(app, shop.dir);

    await actions(app, SECOND).getByRole('button', { name: 'Fix it by hand' }).click();
    await actions(app, SECOND).getByRole('button', { name: 'Really remove the other copy?' }).click();
    await app.page.waitForURL(new RegExp(`#/task/${second.id}/code$`));
    const yours = app.page.getByRole('complementary', { name: 'What was done in this task. No agent works on it' });
    await expect(yours).toContainText(`You took ${SECOND}'s result to finish it by hand.`);
    const left = await entrants(core, title);
    expect(left.map((task) => [task.id, task.agentId])).toEqual([[second.id, 'hand']]);
    expect(existsSync(first.cwd)).toBe(false);
    expect(existsSync(second.cwd)).toBe(true);
    await expect(views(app).getByRole('link', { name: 'Compare' })).toHaveCount(0);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`RC-18 every tab of Compare passes the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      const shop = await project();
      await twoResults(app, shop.dir);
      const problems = async () => {
        const found = await new AxeBuilder({ page: app.page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .exclude('.xterm')
          .exclude('.cm-editor')
          .analyze();
        return found.violations.flatMap((rule) => rule.nodes.map((node) => `${rule.id}: ${node.target.join(' ')}`));
      };
      expect.soft(await problems(), 'Results').toEqual([]);
      await tab(app, 'Files').click();
      await expect(app.page.getByRole('table', { name: 'The files each result changed' })).toBeVisible();
      expect.soft(await problems(), 'Files').toEqual([]);
      await tab(app, 'By file').click();
      await expect(app.page.getByRole('region', { name: 'By file' })).toContainText('changed by');
      expect.soft(await problems(), 'By file, against the base').toEqual([]);
      await app.page.getByRole('button', { name: 'Against each other' }).click();
      await expect(app.page.getByRole('region', { name: /^Part 1 of/ }).first()).toBeVisible();
      expect.soft(await problems(), 'By file, against each other').toEqual([]);
      await tab(app, 'By agent').click();
      await expect(app.page.locator('.race-oline').first()).toBeVisible();
      expect.soft(await problems(), 'By agent').toEqual([]);
    });
  }

  test('RC-08 a folder without git cannot hold a race, and the form says why', async ({ app, core, project }) => {
    const shop = await project({ git: false });
    await app.openHome();
    const title = unique('Describe the limiter');
    await startRace(app, { text: title, folder: shop.dir });

    await expect(app.page.getByRole('alert')).toContainText(
      `A race needs git: each agent works in its own copy of the code, and ${shop.name} is a folder without git`,
    );
    await expect(app.page).toHaveURL(/#\/$/);
    expect(await entrants(core, title)).toHaveLength(0);

    // With one agent ticked it is no race, and the form says so before anything starts.
    const ticks = app.page.getByRole('group', { name: 'Agents in the race' });
    await ticks.getByRole('checkbox', { name: SECOND }).uncheck();
    await app.page.getByRole('button', { name: 'Start the race' }).click();
    await expect(app.page.getByRole('alert')).toHaveText('Tick at least two agents for a race.');

    // Turning the race off gives the form for one agent back, and that works in such a folder.
    await raceButton(app).click();
    await expect(ticks).toHaveCount(0);
    await expect(app.page.getByLabel('Agent', { exact: true })).toBeVisible();
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    await app.turnEnds();
    await expect(views(app).getByRole('link', { name: 'Compare' })).toHaveCount(0);
  });

  test('E-17 a race from a branch: every agent starts from it, each on a branch of its own, and the branch stays as it was', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    // Work under way on a branch, which the project's folder has left again.
    shop.git(['checkout', '-q', '-b', 'feat/pages']);
    shop.write('pages.txt', 'fifty a page\n');
    shop.git(['add', 'pages.txt']);
    shop.git(['commit', '-q', '-m', 'Pages of fifty']);
    const tip = shop.git(['rev-parse', 'feat/pages']);
    shop.git(['checkout', '-q', 'main']);
    await app.addProject(shop.dir);
    await app.openHome();
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: shop.name });
    await raceButton(app).click();
    await app.page.getByRole('group', { name: 'Agents in the race' }).getByRole('checkbox', { name: SECOND }).check();

    // The branch is picked as for one task; for a race, each agent gets a branch of its own made from it.
    await app.page.getByLabel('Start from', { exact: true }).selectOption({ label: 'A branch' });
    const picker = app.page.getByRole('region', { name: 'Branches to start from' });
    await picker
      .getByRole('list', { name: 'Branches' })
      .getByRole('button')
      .filter({ hasText: /^feat\/pages/ })
      .click();
    await expect(picker.getByRole('status')).toHaveText(
      'Each agent starts from feat/pages in a copy of the code of its own, on a branch of its own. The result you keep is compared with feat/pages.',
    );
    // The project's folder has main checked out; a race may start from it all the same.
    await picker.getByRole('list', { name: 'Branches' }).getByRole('button').filter({ hasText: /^main/ }).click();
    await expect(app.page.getByRole('button', { name: 'Start the race' })).toBeEnabled();
    await picker
      .getByRole('list', { name: 'Branches' })
      .getByRole('button')
      .filter({ hasText: /^feat\/pages/ })
      .click();
    await app.page.getByRole('button', { name: 'Start the race' }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/compare$/);

    // Nothing was written: both are told to go on with the branch, from its last commit.
    const title = 'Go on with the branch feat/pages';
    const started = await entrants(core, title);
    expect(started).toHaveLength(2);
    for (const one of started) {
      expect(one.branch).toMatch(/^task\//);
      expect((await core.task(one.id)).baseBranch).toBe('feat/pages');
      expect(readFileSync(path.join(one.cwd, 'pages.txt'), 'utf8')).toBe('fifty a page\n');
    }
    expect(started[0]!.branch).not.toBe(started[1]!.branch);
    expect(shop.git(['rev-parse', 'feat/pages'])).toBe(tip);
    await expect(raceBar(app)).toContainText('Same task, two agents, each in its own copy of the code');
  });
});

test.describe('A race of three', () => {
  test.use({ threeAgents: true });

  test('RC-19 one file against two other results at once: parts are taken from both, and where those two differ, from one of them', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const limits = 'src/limits.ts';
    const base =
      'export const limits = {\n  login: 5,\n  signup: 3,\n  reset: 2,\n};\n\nexport const windows = {\n  login: 60,\n  signup: 600,\n  reset: 3600,\n};\n';
    shop.write(limits, base);
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Limits']);
    const title = unique('Describe the limits');
    await app.openHome();
    await app.page.getByRole('textbox', { name: 'New task' }).fill(title);
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
    await app.page.getByLabel('Folder of the new project').fill(shop.dir);
    await raceButton(app).click();
    const ticks = app.page.getByRole('group', { name: 'Agents in the race' });
    await ticks.getByRole('checkbox', { name: SECOND }).check();
    await ticks.getByRole('checkbox', { name: THIRD }).check();
    await app.page.getByRole('button', { name: 'Start the race' }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/compare$/);
    await expect(raceBar(app).getByRole('status')).toHaveText(/^Finished /);
    const [first, second, third] = await entrants(core, title);

    // Each changes the file in its own place; the third also changes the line the first changed, its own way.
    const kept = base.replace('login: 5,', 'login: 10,');
    writeIn(first!, limits, kept);
    writeIn(second!, limits, base.replace('login: 60,', 'login: 30,'));
    writeIn(third!, limits, base.replace('login: 5,', 'login: 8,').replace('reset: 3600,', 'reset: 900,'));
    await app.openTask(first!.id, 'compare');
    await tab(app, 'By file').click();
    const byFile = app.page.getByRole('region', { name: 'By file' });
    const file = byFile.getByRole('combobox', { name: 'File' });
    await expect(file.locator('option', { hasText: limits })).toHaveCount(1);
    await file.selectOption(limits);
    await byFile.getByRole('button', { name: 'Against each other' }).click();

    // The one in the chat against both others at once, a column each.
    await expect(byFile.getByRole('combobox', { name: 'Against' })).toHaveValue('');
    for (const name of [AGENT, SECOND, THIRD]) await expect(byFile).toContainText(`${name}'s file`);
    const part = (n: number) => byFile.getByRole('region', { name: `Part ${n} of 3` });
    await expect(part(1)).toContainText(`${SECOND} and ${THIRD} differ here`);
    await expect(part(2)).toContainText(`only in ${SECOND}'s`);
    await expect(part(3)).toContainText(`only in ${THIRD}'s`);
    await expect(part(3)).toContainText(`As in ${AGENT}'s`);

    // Where the two differ, one of them: taking the third's takes it instead of the second's.
    await part(1)
      .getByRole('button', { name: `Take this part from ${SECOND}` })
      .click();
    await expect(part(1)).toContainText(`Taken from ${SECOND}`);
    await part(1)
      .getByRole('button', { name: `Take this part from ${THIRD}` })
      .click();
    await expect(part(1)).toContainText(`Taken from ${THIRD}`);
    await expect(part(1).getByRole('button', { name: `Take this part from ${SECOND}` })).toBeVisible();
    await part(1)
      .getByRole('button', { name: `Keep ${AGENT}'s` })
      .click();
    await expect(part(1)).toContainText(`Now: ${AGENT}'s`);
    // A part from each of the two others, in the same file.
    await part(2)
      .getByRole('button', { name: `Take this part from ${SECOND}` })
      .click();
    await part(3)
      .getByRole('button', { name: `Take this part from ${THIRD}` })
      .click();
    const mix = app.page.getByRole('group', { name: 'The mix' });
    await expect(mix).toContainText(`Mix: ${AGENT}'s result + 1 part from ${SECOND} + 1 part from ${THIRD}`);

    // Against one of them alone, the parts are numbered anew and the mix says what it holds.
    await byFile.getByRole('combobox', { name: 'Against' }).selectOption({ label: THIRD });
    await expect(byFile.getByRole('region', { name: 'Part 2 of 2' })).toContainText('reset: 900,');
    await expect(byFile).toContainText(
      `In the mix this file takes from ${SECOND} and ${THIRD}. Taking a part here starts it again.`,
    );
    await byFile.getByRole('combobox', { name: 'Against' }).selectOption({ label: 'All the others' });
    await expect(part(2)).toContainText(`Taken from ${SECOND}`);
    await expect(part(3)).toContainText(`Taken from ${THIRD}`);
    expect(readFileSync(path.join(first!.cwd, limits), 'utf8')).toBe(kept);

    await mix.getByRole('button', { name: 'Take this mix' }).click();
    await mix.getByRole('button', { name: 'Really remove the other two?' }).click();
    await app.page.waitForURL(new RegExp(`#/task/${first!.id}/changes$`));
    // Its own change, the second's and the third's, in one file.
    expect(readFileSync(path.join(first!.cwd, limits), 'utf8')).toBe(
      kept.replace('login: 60,', 'login: 30,').replace('reset: 3600,', 'reset: 900,'),
    );
    expect(existsSync(second!.cwd) || existsSync(third!.cwd)).toBe(false);
    expect((await entrants(core, title)).map((task) => task.id)).toEqual([first!.id]);
    await expect(pane(app, AGENT)).toContainText(
      `Taken into this result from the others: ${limits} from ${SECOND}, one part, and from ${THIRD}, one part.`,
    );
  });
});

test.describe('With one agent there is nothing to race', () => {
  test('RC-09 the form on Home has no "Race" when only one agent is available', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    await expect(app.page.getByLabel('Agent', { exact: true })).toBeVisible();
    await expect(raceButton(app)).toHaveCount(0);
    await expect(app.page.getByRole('group', { name: 'Agents in the race' })).toHaveCount(0);

    // The form is as it was: one task, one agent, no Compare view.
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await expect(views(app).getByRole('link', { name: 'Compare' })).toHaveCount(0);
    await expect(talkingTo(app)).toHaveCount(0);
    await expect(pickCard(app)).toHaveCount(0);
  });
});
