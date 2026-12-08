import type { Locator } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Core } from './support/core';
import { expect, test, unique, type App } from './support/fixtures';

// The limit is a setting of the whole core: every test here has a core of its own.
test.use({ freshCore: true });

/**
 * Says what the load of the computer is. No processor is heated: the core of a test reads the
 * load from this file, five times a second, and averages it over two seconds.
 */
const setLoad = (
  core: Core,
  busy: number,
  tasks: Record<string, number> = {},
  memory?: { used: number; tasks: Record<string, number> },
  battery?: boolean,
) => writeFileSync(path.join(core.root, 'load.json'), JSON.stringify({ busy, tasks, memory, battery }));

/** The load in the header, by the sentence it is named with. */
const chip = (app: App): Locator =>
  app.page.getByRole('button', { name: /^(Processor: \d+% busy|Memory: \d+% taken)/ });
const panel = (app: App): Locator => app.page.getByRole('region', { name: 'The load of this computer' });

const openSettings = async (app: App) => {
  await app.page.goto(`${app.core.url}/#/settings`);
  await expect(app.page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await expect(app.page.getByRole('region', { name: 'The computer' })).toBeVisible();
};

test.describe('A limit on the processor', () => {
  test('LD-01 the limit is set in Settings, and the header shows the load, the limit and what takes it', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Describe the limiter');
    const taskId = await app.createTask({ text: title, folder: shop.dir });
    setLoad(core, 45, { [taskId]: 20 });

    // No limit, as it is at first: nothing in the header.
    await openSettings(app);
    const computer = app.page.getByRole('region', { name: 'The computer' });
    const limit = computer.getByLabel('Limit on the processor', { exact: true });
    await expect(limit).toHaveValue('off');
    await expect(chip(app)).toHaveCount(0);
    await expect(computer).toContainText('The task on screen and the last task at work are never held back.');

    await limit.selectOption('70');
    await expect(chip(app)).toHaveAccessibleName('Processor: 45% busy, your limit is 70%.');
    await expect(chip(app)).toContainText('45% / 70%');

    // What stands behind the two numbers.
    await chip(app).click();
    await expect(panel(app)).toContainText('45% of all processors are busy, averaged over 2 s. Your limit is 70%.');
    await expect(panel(app).getByRole('status')).toHaveText('Under your limit.');
    await expect(panel(app).getByRole('list', { name: 'What takes it' }).getByRole('listitem')).toHaveText([
      `${title}Important20%`,
      'Everything else on this computer25%',
    ]);
    await app.page.keyboard.press('Escape');
    await expect(panel(app)).toHaveCount(0);

    // A number of one's own: what is wrong with it is said, and a sound one is taken.
    await limit.selectOption('own');
    const own = computer.getByRole('textbox', { name: 'Limit on the processor, in percent' });
    await own.fill('5');
    await own.blur();
    await expect(computer.getByRole('alert')).toHaveText('A limit is between 10 and 100 percent.');
    await expect(chip(app)).toContainText('45% / 70%');
    await own.fill('80');
    await own.blur();
    await expect(computer.getByRole('alert')).toHaveCount(0);
    await expect(chip(app)).toContainText('45% / 80%');
    await app.page.reload();
    await expect(computer.getByLabel('Limit on the processor', { exact: true })).toHaveValue('own');
    await expect(computer.getByRole('textbox', { name: 'Limit on the processor, in percent' })).toHaveValue('80');

    // No limit again: nothing is measured and nothing is shown.
    await computer.getByLabel('Limit on the processor', { exact: true }).selectOption('off');
    await expect(chip(app)).toHaveCount(0);
  });

  test('LD-02 over the limit the editor asks the agent of the heaviest task once, and says so in the header and in the conversation', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Describe the limiter');
    const taskId = await app.createTask({ text: title, folder: shop.dir });
    // The user looks at something else: the task on screen would be left alone.
    await app.goHome();
    await core.request('settings.set', { cpuLimit: 70 });
    setLoad(core, 85, { [taskId]: 40 });

    await expect(chip(app)).toHaveAccessibleName(/^Processor: 85% busy, your limit is 70%\. Over the limit\.$/);
    await chip(app).click();
    await expect(panel(app).getByRole('status')).toContainText(/^Over your limit/);
    // After a moment over the limit: nothing new is started, and the agent of the task is asked.
    await expect(panel(app)).toContainText('The editor starts nothing new by itself until the load falls.');
    await expect(panel(app)).toContainText(`Asked to lighten the load, once: “${title}”`);
    // It has nothing running that could be slowed and no next turn to hold: the editor says it is done.
    await expect(panel(app)).toContainText('The editor has no step left to take.');
    await app.page.keyboard.press('Escape');

    // In the task: the line of the editor with the numbers, and the agent's answer to it.
    await app.openTask(taskId);
    // The line stands in the conversation, and in "where you stopped" above it too, there with when it was said.
    const asked = app.conversation.getByText(/^The editor asked Practice agent to lighten the load: /).first();
    await expect(asked).toHaveText(
      /the processor has been above your limit of 70% for \d+ s \(85% now\), and what this task runs took 40% of the machine\. It is asked once\./,
    );
    // The agent took it as a turn of its own and has finished it.
    await app.turnEnds();

    // The load falls: the header is quiet again, and the agent was asked exactly once.
    setLoad(core, 30, { [taskId]: 5 });
    await expect(chip(app)).toHaveAccessibleName('Processor: 30% busy, your limit is 70%.');
    await chip(app).click();
    await expect(panel(app).getByRole('status')).toHaveText('Under your limit.');
    await expect(panel(app)).not.toContainText('starts nothing new');
    const history = await core.request<{ events: { load?: { step: string } }[] }>('tasks.history', { taskId });
    expect(history.events.filter((event) => event.load?.step === 'told')).toHaveLength(1);
  });
});

test.describe('A limit on memory', () => {
  test('LD-04 memory has a limit of its own: the header shows it beside the processor, and over it the agent is asked to free memory', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Describe the limiter');
    const taskId = await app.createTask({ text: title, folder: shop.dir });
    setLoad(core, 30, { [taskId]: 5 }, { used: 60, tasks: { [taskId]: 20 } });

    // A setting of its own. With it alone, the header shows memory alone.
    await openSettings(app);
    const computer = app.page.getByRole('region', { name: 'The computer' });
    const limit = computer.getByLabel('Limit on memory', { exact: true });
    await expect(limit).toHaveValue('off');
    await limit.selectOption('70');
    await expect(chip(app)).toHaveAccessibleName('Memory: 60% taken, your limit is 70%.');
    await expect(chip(app)).toContainText('mem 60% / 70%');

    // With a limit on the processor too, both stand in the header, each with what holds it.
    await computer.getByLabel('Limit on the processor', { exact: true }).selectOption('90');
    await expect(chip(app)).toContainText('30% / 90% · mem 60% / 70%');
    await chip(app).click();
    await expect(panel(app)).toContainText('60% of the memory of this computer is taken. Your limit is 70%.');
    await expect(
      panel(app).getByRole('list', { name: 'What holds the memory of this computer' }).getByRole('listitem'),
    ).toHaveText([`${title}20%`, 'Everything else on this computer40%']);
    await app.page.keyboard.press('Escape');

    // Memory fills up while the processor idles: that is over the limit all the same, and the
    // agent of the task that holds most is asked to free some.
    setLoad(core, 30, { [taskId]: 5 }, { used: 85, tasks: { [taskId]: 40 } });
    await expect(chip(app)).toHaveAccessibleName(
      'Processor: 30% busy, your limit is 90%. Memory: 85% taken, your limit is 70%. Over the limit.',
    );
    await expect
      .poll(async () => {
        const history = await core.request<{ events: { load?: { step: string; of: string } }[] }>('tasks.history', {
          taskId,
        });
        return history.events.filter((event) => event.load?.step === 'told').map((event) => event.load?.of);
      })
      .toEqual(['memory']);
    await app.openTask(taskId);
    await expect(app.conversation.getByText(/^The editor asked Practice agent to free memory: /).first()).toHaveText(
      /the memory of this computer has been above your limit of 70% for \d+ s \(\d+% now\), and what this task runs held \d+% of it\. It is asked once\./,
    );
    await app.turnEnds();
  });
});

test.describe('What matters, and the battery', () => {
  test('LD-05 a task is marked as important in the panel, and on battery the limit is lower when that is asked for', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Describe the limiter');
    const taskId = await app.createTask({ text: title, folder: shop.dir });
    await app.goHome();
    await core.request('settings.set', { cpuLimit: 70 });
    setLoad(core, 45, { [taskId]: 20 }, undefined, true);
    await expect(chip(app)).toContainText('45% / 70%');

    // The mark is set on the task's row, and the core keeps it.
    await chip(app).click();
    const mark = () => panel(app).getByRole('button', { name: 'Important' });
    await expect(mark()).toHaveAttribute('aria-pressed', 'false');
    await mark().click();
    await expect(mark()).toHaveAttribute('aria-pressed', 'true');
    await app.page.reload();
    await chip(app).click();
    await expect(mark()).toHaveAttribute('aria-pressed', 'true');
    await app.page.keyboard.press('Escape');

    // The computer runs on its battery. That changes nothing until the user asks for a lower limit there.
    await openSettings(app);
    const lower = app.page.getByRole('button', { name: /^A lower limit on battery: o(n|ff)$/ });
    await expect(lower).toHaveAttribute('aria-pressed', 'false');
    await expect(chip(app)).toContainText('45% / 70%');
    await lower.click();
    await expect(lower).toHaveAttribute('aria-pressed', 'true');
    await expect(chip(app)).toContainText('45% / 50%');
    await chip(app).click();
    await expect(panel(app)).toContainText('On battery: your limit of 70% is 50% for now.');
    await app.page.keyboard.press('Escape');

    // Plugged in: the limit is the one that was set.
    setLoad(core, 45, { [taskId]: 20 }, undefined, false);
    await expect(chip(app)).toContainText('45% / 70%');
  });
});

test.describe('A task the editor holds back', () => {
  // Slow enough for two tasks to be caught at work at the same time.
  test.use({ mockDelayMs: 900 });

  test('LD-03 a held task says so on the rail and in the header, and is let go by hand', async ({
    app,
    core,
    project,
  }) => {
    test.slow();
    const shop = await project();
    await app.openHome();
    const teamTitle = unique('Take the login limit from config');
    // An agent this slow takes a while over its first turn.
    const teamTask = await app.createTask({ text: teamTitle, folder: shop.dir, until: 'started' });
    await expect(app.conversation.getByText('Practice agent finished this turn.')).toBeVisible({ timeout: 60_000 });
    await app.goHome();
    const otherTask = await app.createTask({
      text: unique('Describe the limiter'),
      folder: shop.dir,
      until: 'started',
    });
    await app.goHome();
    await core.request('settings.set', { cpuLimit: 70 });
    // Two tasks at work: a team whose planner has begun, and the other task in its first turn.
    await core.request('team.start', { taskId: teamTask, plan: 'mock', build: 'mock' });
    setLoad(core, 90, { [teamTask]: 40, [otherTask]: 10 });

    // The team's task is held: its next turn will not begin. The other one is the last at work and is left alone.
    await expect(chip(app)).toHaveAccessibleName(
      'Processor: 90% busy, your limit is 70%. Over the limit. 1 task held back by the editor.',
    );
    await expect(chip(app)).toContainText('1 held');
    await expect(app.rail.getByRole('link', { name: new RegExp(`^${teamTitle}: .*held back$`) })).toBeVisible();
    await chip(app).click();
    const held = panel(app).getByRole('list', { name: 'Held back by the editor' }).getByRole('listitem');
    await expect(held).toHaveCount(1);
    await expect(held).toContainText(teamTitle);
    await expect(held).toContainText(
      /Its next turn waits: the processor was above 70% for \d+ s \(90%\), and this task took 40%\. Nothing is lost; it is let go when the load falls\./,
    );

    // Let go by hand: it is not held any more, although the load is as high as it was.
    await held.getByRole('button', { name: 'Let it go on' }).click();
    await expect(panel(app).getByRole('list', { name: 'Held back by the editor' })).toHaveCount(0);
    await expect(chip(app)).not.toContainText('held');
    await app.page.keyboard.press('Escape');

    // Both steps are lines of the task's conversation, with the numbers.
    await app.openTask(teamTask);
    const pane = app.page.getByRole('complementary', { name: /^Conversation with / });
    // Each may stand twice: in the conversation, and in "where you stopped" above it.
    await expect(pane.getByText(/^Held by the editor after this turn: /).first()).toHaveText(
      /the processor has been above your limit of 70% for \d+ s \(90% now\), and what this task runs took 40% of the machine\. The turn that is under way finishes; the next one begins when the load falls\. Nothing is lost\./,
    );
    await expect(pane.getByText('Let go: you let this task go on.').first()).toBeVisible();
    await core.request('team.stop', { taskId: teamTask });
  });
});

test.describe('A race while the computer is too busy', () => {
  test.use({ twoAgents: true });

  test('LD-06 over the limit a race begins with one agent, and the other joins when the load falls', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await core.request('settings.set', { cpuLimit: 70 });
    setLoad(core, 95);
    // Over the limit for a moment: from then on the editor starts nothing new by itself.
    await chip(app).click();
    await expect(panel(app)).toContainText('The editor starts nothing new by itself until the load falls');
    await app.page.keyboard.press('Escape');

    // The user starts a race of both practice agents.
    const title = unique('Describe the limiter');
    await app.page.getByRole('textbox', { name: 'New task' }).fill(title);
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
    await app.page.getByLabel('Folder of the new project').fill(shop.dir);
    await app.page.getByRole('button', { name: 'Race', exact: true }).click();
    await app.page
      .getByRole('group', { name: 'Agents in the race' })
      .getByRole('checkbox', { name: 'Second practice agent' })
      .check();
    await app.page.getByRole('button', { name: 'Start the race' }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/compare$/);

    // One agent runs, because the user started the race; the other is named as waiting, and why.
    const result = (agent: string) => app.page.getByRole('article', { name: `${agent}'s result`, exact: true });
    const waits = app.page.getByText(/^Second practice agent starts when the computer is less busy\./);
    await expect(waits).toHaveText(
      'Second practice agent starts when the computer is less busy. It is over the limit you set, so the race began with one agent.',
    );
    await expect(result('Practice agent')).toBeVisible();
    await expect(result('Second practice agent')).toHaveCount(0);
    const listed = await core.request<{ title: string }[]>('tasks.list');
    expect(listed.filter((task) => task.title === title)).toHaveLength(1);

    // The load falls: the second agent joins the same race by itself.
    setLoad(core, 20);
    await expect(result('Second practice agent')).toBeVisible({ timeout: 30_000 });
    await expect(waits).toHaveCount(0);
  });
});
