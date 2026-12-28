import AxeBuilder from '@axe-core/playwright';
import type { Locator } from '@playwright/test';
import { expect, test, unique, type App } from './support/fixtures';

const open = async (app: App, section: 'Agents' | 'Automations' | 'Health') => {
  await app.page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: section }).click();
  await expect(app.page.getByRole('heading', { level: 1 })).toBeVisible();
};

/** Opens one of the parts under the daily budget on Agents, unless it is open already. */
const openUnderBudget = async (app: App, part: RegExp) => {
  const button = app.page.getByRole('button', { name: part });
  await expect(button).toBeVisible();
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
};

/** The second practice agent, as the core with `twoAgents` names it. */
const SECOND = 'Second practice agent';

test.describe('Agents: who is doing what', () => {
  // What an agent is doing depends on every task there is, so this test shares its core with nobody.
  test.use({ freshCore: true });

  test('W-01 every agent is listed with what it is doing; one that is not installed says so', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Describe the limiter');
    await app.createTask({ text: title, folder: shop.dir });
    await open(app, 'Agents');

    // A card for the agent at work: idle now, its task waits for the user, it costs nothing.
    const practice = app.page.getByRole('region', { name: 'Practice agent', exact: true });
    await expect(practice).toContainText('Idle');
    await expect(practice).toContainText('Nothing. One task waits on others.');
    await expect(practice).toContainText(`${title} waits for your next message.`);
    await expect(practice).toContainText('Tasks · 1');
    await expect(practice.getByRole('img', { name: 'Your turn' })).toBeVisible();
    await expect(practice.getByRole('link', { name: title })).toHaveAttribute('href', /#\/task\//);
    await expect(practice).toContainText('costs nothing');
    // The agents that are not installed have no card: they are named under the cards, with why.
    await expect(app.page.getByRole('region', { name: 'Claude', exact: true })).toHaveCount(0);
    await expect(app.page.getByText('Claude, Codex and Gemini, which are not installed')).toContainText(
      'Needs Node.js: the npx command was not found.',
    );
    await expect(app.page.getByText('Antigravity, which is not installed')).toContainText(
      'Needs the Antigravity CLI: the agy command was not found.',
    );
    await openUnderBudget(app, /^Cost by task/);
    await expect(app.page.getByText('No task has cost anything today.')).toBeVisible();
    await expect(app.page.getByRole('heading', { level: 1 })).toContainText('nothing spent today');
  });
});

test.describe('Agents: cost and the daily budget', () => {
  test.use({ practiceCost: 0.25 });

  test('W-02 W-03 cost is shown by agent and by task; over the budget a new task asks first', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Describe the limiter');
    await app.createTask({ text: title, folder: shop.dir });
    // Inside the task the cost sits next to the agent's name.
    await expect(app.conversation.getByRole('meter', { name: 'Context used' })).toHaveText(/^\d+% · \$0\.25$/);

    await open(app, 'Agents');
    await expect(app.page.getByRole('heading', { level: 1 })).toContainText('$0.25 spent today');
    const practice = app.page.getByRole('region', { name: 'Practice agent', exact: true });
    await expect(practice).toContainText('Today$0.25');
    await expect(practice).toContainText('This week$0.25');
    // The task on its card says what it cost today.
    await expect(practice.getByRole('listitem').filter({ hasText: title })).toContainText('$0.25');
    // Cost by task opens under the budget, and stays open when the screen is opened again.
    await openUnderBudget(app, /^Cost by task/);
    const row = app.page.locator('.cost-row', { hasText: title });
    await expect(row).toContainText('$0.25');
    await expect(app.page.locator('.cost-row.total')).toContainText('$0.25');

    // A budget below what is spent: the next task asks before it starts.
    const budget = app.page.getByRole('textbox', { name: 'Daily budget, in dollars' });
    await budget.fill('0.2');
    await budget.press('Enter');
    await expect(app.page.getByRole('region', { name: 'Daily budget' })).toContainText('$0.05 over the budget today');
    await app.page.reload();
    await expect(app.page.getByRole('textbox', { name: 'Daily budget, in dollars' })).toHaveValue('0.2');
    await expect(app.page.getByRole('button', { name: 'Cost by task' })).toHaveAttribute('aria-expanded', 'true');

    await app.goHome();
    await app.page.getByRole('textbox', { name: 'New task' }).fill(unique('One more look'));
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: shop.name });
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(app.page.getByRole('status')).toContainText(
      'You have spent $0.25 today; your daily budget is $0.20. The budget is set under Agents.',
    );
    await expect(app.page).toHaveURL(/#\/$/);
    await app.page.getByRole('button', { name: 'Start anyway' }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    await app.turnEnds();

    // With the question turned off, a task starts at once.
    await open(app, 'Agents');
    await app.page.getByRole('checkbox', { name: 'Ask before starting a new task once it is reached' }).uncheck();
    await app.goHome();
    await app.createTask({ text: unique('And another'), project: shop.name });
  });
});

test.describe('Handing a task to another agent', () => {
  test.use({ twoAgents: true });

  test('W-04 the agent of a task is changed in the head of the conversation; the new one is told what was said', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const title = unique('Describe the limiter');
    await app.createTask({ text: title, folder: shop.dir });

    await app.conversation.getByLabel('The agent of this task').selectOption({ label: 'Second practice agent' });
    const second = app.page.getByRole('complementary', { name: 'Conversation with Second practice agent' });
    await expect(second).toBeVisible();
    await expect(second).toContainText(
      'The task was handed from Practice agent to Second practice agent. With your next message Second practice agent is told what was said so far.',
    );
    await expect(second.getByRole('heading', { name: 'No agent is running' })).toBeVisible();

    await second.getByRole('textbox', { name: 'Message Second practice agent' }).fill('And who calls it?');
    await second.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(second.getByText('Second practice agent finished this turn.')).toBeVisible();
    // The practice agent repeats what it was sent: the earlier conversation is in it.
    // What the agent was sent is read from its thought, and a thought is shown only with every step.
    await app.allSteps();
    await expect(second.locator('.thought').last()).toContainText(`User: ${title}`);
    // The core knows who has the task now, and so does every other window.
    expect((await core.request<{ id: string; agentId: string }[]>('tasks.list')).at(-1)?.agentId).toBe('mock-2');
  });
});

test.describe('Agents: limits, what waits for a decision, and races', () => {
  // Both practice agents say each turn cost a quarter, so either can take a task the other's limit stopped.
  test.use({ twoAgents: true, practiceCost: 0.25 });

  test('W-23 an agent near its limit is said on top, with its window on its card; new tasks can start with another agent', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    // The practice agent then leaves the note Claude leaves: 84% of this week's Opus limit is used.
    await app.createTask({ text: unique('Come close to your limit'), folder: shop.dir });
    await open(app, 'Agents');

    const near = app.page.getByRole('status').filter({ hasText: 'has used 84%' });
    await expect(near).toContainText("Practice agent has used 84% of this week's Opus limit.");
    await expect(near).toContainText(/It resets (tomorrow|on \w+) at \d\d:\d\d\./);
    const practice = app.page.getByRole('region', { name: 'Practice agent', exact: true });
    const opus = practice.getByRole('meter', { name: 'This week, opus' });
    await expect(opus).toHaveAttribute('aria-valuetext', '84% used');
    await expect(practice).toContainText(/resets \w{3} \d\d:\d\d/);
    await expect(practice).toContainText('As Practice agent told it just now.');
    // Near is not over: nothing stopped, and the agent is not said to have hit its limit.
    await expect(practice).toContainText('Idle');
    await expect(app.page.getByRole('heading', { level: 1 })).toContainText('No agent is working, $0.25 spent today');

    // New tasks start with the practice agent, the first installed: they can start with the other one instead.
    await near.getByRole('button', { name: `Start new tasks with ${SECOND}` }).click();
    await expect(near).toContainText(`New tasks start with ${SECOND}.`);
    await expect(near.getByRole('button')).toHaveCount(0);
    expect((await core.request<{ defaultAgent: string | null }>('settings.get')).defaultAgent).toBe('mock-2');
    await app.goHome();
    await expect(app.page.getByLabel('Agent', { exact: true }).locator('option:checked')).toHaveText(SECOND);
  });

  test("W-24 tasks an agent's limit stopped wait for a decision: Wait puts it off, Continue hands them to another agent", async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    // The practice agent then leaves the note of a limit that refused it for the next hour.
    const first = unique('Use up your limit');
    const firstId = await app.createTask({ text: first, folder: shop.dir });
    await open(app, 'Agents');
    await expect(app.page.getByRole('heading', { level: 1 })).toHaveText('Practice agent hit its limit');
    const decide = app.page.getByRole('region', { name: 'Practice agent hit its limit' });
    await expect(decide).toContainText(`Practice agent hit its limit and stopped “${first}”.`);
    await expect(decide).toContainText(/It resets (at|tomorrow at) \d\d:\d\d\./);
    const practice = app.page.getByRole('region', { name: 'Practice agent', exact: true });
    await expect(practice).toContainText('Hit its limit');
    await expect(practice).toContainText('Nothing. Its limit stopped a task.');
    await expect(practice.getByRole('listitem').filter({ hasText: first }).getByRole('img')).toHaveAccessibleName(
      'Stopped at its limit',
    );
    await expect(practice.getByRole('meter', { name: '5-hour window' })).toHaveAttribute('aria-valuetext', '100% used');

    // Waiting puts the question away, here and after a reload; the card still says what stopped.
    await decide.getByRole('button', { name: 'Wait' }).click();
    await expect(decide).toBeHidden();
    await app.page.reload();
    await expect(practice).toContainText('Tasks · 1');
    await expect(decide).toBeHidden();

    // A task stopped later asks again, for both.
    await app.goHome();
    const second = unique('Use up your limit');
    const secondId = await app.createTask({ text: second, project: shop.name });
    await open(app, 'Agents');
    await expect(decide).toContainText('Practice agent hit its limit; 2 tasks stopped.');
    await decide.getByRole('button', { name: `Continue both with ${SECOND}` }).click();
    await expect(decide).toBeHidden();

    // Both are the second agent's now; it was told what was said and goes on.
    await expect
      .poll(async () =>
        (await core.request<{ id: string; agentId: string }[]>('tasks.list'))
          .filter((task) => task.id === firstId || task.id === secondId)
          .map((task) => task.agentId),
      )
      .toEqual(['mock-2', 'mock-2']);
    const other = app.page.getByRole('region', { name: SECOND, exact: true });
    await expect(other).toContainText('Tasks · 2');
    // Each task's new session counts from zero: the second agent's first turn in each is its own quarter.
    await expect(other).toContainText('Today$0.50');
    await expect(other.getByRole('listitem').filter({ hasText: first })).toContainText('$0.25');
    await expect(practice).toContainText('Today$0.50');
    // The limit itself holds until its window starts again: it is still said on top, with no question in it.
    await expect(app.page.getByRole('heading', { level: 1 })).toHaveText('Practice agent hit its limit');
    await expect(
      app.page.getByRole('status').filter({ hasText: 'Practice agent hit its 5-hour limit.' }),
    ).toBeVisible();
    await app.page.goto(`${app.core.url}/#/task/${firstId}/code`);
    const pane = app.page.getByRole('complementary', { name: `Conversation with ${SECOND}` });
    await expect(pane).toContainText(`The task was handed from Practice agent to ${SECOND}.`);
    await expect(pane).toContainText('Go on with this task where it stopped.');
    await expect(pane.getByText(`${SECOND} finished this turn.`)).toBeVisible();
  });

  test("W-26 when its rule says so, a task an agent's limit stopped goes to another agent with no question; the card says what it did", async ({
    app,
    core,
    project,
    browserName,
  }) => {
    const shop = await project();
    await app.openHome();
    await open(app, 'Agents');
    const practice = app.page.getByRole('region', { name: 'Practice agent', exact: true });
    const rule = practice.getByRole('combobox', { name: 'When Practice agent hits its limit' });
    // Asking is the rule until another is picked.
    await expect(rule).toHaveValue('ask');
    await expect(rule).toHaveAccessibleDescription('You are asked on top of this screen.');
    await expect(rule.getByRole('option')).toHaveText([
      'Ask me',
      `Switch by itself to ${SECOND}`,
      'Wait for the reset',
    ]);
    await rule.selectOption({ label: `Switch by itself to ${SECOND}` });
    await expect(rule).toHaveAccessibleDescription(
      new RegExp(`^Its task goes to ${SECOND} at once, and ${SECOND} goes on with it\\.`),
    );
    const told = async () =>
      (await core.request<{ agents: { id: string; onLimit: unknown }[] }>('usage.summary')).agents.find(
        (agent) => agent.id === 'mock',
      )?.onLimit;
    await expect.poll(told).toEqual({ then: 'switch', to: 'mock-2' });

    // The limit refuses: the task is the second agent's at once, and nobody is asked.
    await app.goHome();
    const title = unique('Use up your limit');
    const id = await app.createTask({ text: title, folder: shop.dir, until: 'started' });
    await expect
      .poll(
        async () =>
          (await core.request<{ id: string; agentId: string }[]>('tasks.list')).find((t) => t.id === id)?.agentId,
      )
      .toBe('mock-2');
    const pane = app.page.getByRole('complementary', { name: `Conversation with ${SECOND}` });
    await expect(pane).toContainText(
      `Practice agent hit its limit. As its rule says, ${SECOND} goes on with the task.`,
    );
    await expect(pane).toContainText(`The task was handed from Practice agent to ${SECOND}.`);
    await expect(pane).toContainText('Go on with this task where it stopped.');
    await expect(pane.getByText(`${SECOND} finished this turn.`)).toBeVisible();

    await open(app, 'Agents');
    await expect(app.page.getByRole('region', { name: 'Practice agent hit its limit' })).toBeHidden();
    await expect(
      app.page.getByRole('status').filter({ hasText: 'Practice agent hit its 5-hour limit.' }),
    ).toBeVisible();
    const did = practice.getByRole('list', { name: 'What the rule for Practice agent did' });
    await expect(did.getByRole('listitem')).toHaveText([new RegExp(`^Handed “${title}” to ${SECOND} · just now$`)]);
    await expect(app.page.getByRole('region', { name: SECOND, exact: true })).toContainText('Tasks · 1');
    await expect(rule).toHaveValue('switch:mock-2');

    // The cards with their rules pass the rules people who use a screen reader depend on.
    if (browserName === 'chromium') {
      const found = await new AxeBuilder({ page: app.page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(found.violations.flatMap((one) => one.nodes.map((node) => `${one.id}: ${node.target.join(' ')}`))).toEqual(
        [],
      );
    }

    // Back to asking: a task stopped later is a question again.
    await rule.selectOption({ label: 'Ask me' });
    await expect.poll(told).toEqual({ then: 'ask', to: null });
    await app.goHome();
    const later = unique('Use up your limit');
    await app.createTask({ text: later, project: shop.name });
    await open(app, 'Agents');
    await expect(app.page.getByRole('region', { name: 'Practice agent hit its limit' })).toContainText(
      `Practice agent hit its limit and stopped “${later}”.`,
    );
  });

  test('W-27 when its rule says to wait, a task goes on by itself once the limit resets, also after the core restarts', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await open(app, 'Agents');
    const practice = app.page.getByRole('region', { name: 'Practice agent', exact: true });
    const rule = practice.getByRole('combobox', { name: 'When Practice agent hits its limit' });
    await rule.selectOption({ label: 'Wait for the reset' });
    await expect(rule).toHaveAccessibleDescription(
      /^Its task waits for the limit to reset, then goes on with it by itself\./,
    );

    // The practice agent's limit refuses it for twelve seconds.
    await app.goHome();
    const title = unique('Use up your limit for 12 seconds');
    const id = await app.createTask({ text: title, folder: shop.dir });
    await expect(app.conversation).toContainText(
      /Practice agent hit its limit\. As its rule says, the task waits for the reset at \d\d:\d\d and then goes on by itself\./,
    );
    await open(app, 'Agents');
    // Nobody is asked: it is said on top what waits, and until when. It can still go to another agent at once.
    await expect(app.page.getByRole('region', { name: 'Practice agent hit its limit' })).toBeHidden();
    const waits = app.page.getByRole('region', { name: 'Practice agent waits for its limit to reset' });
    await expect(waits).toContainText(`Practice agent hit its limit; “${title}” waits for the reset.`);
    await expect(waits).toContainText(/It goes on by itself at \d\d:\d\d\./);
    await expect(waits.getByRole('button', { name: `Continue it with ${SECOND} now` })).toBeVisible();
    await expect(practice.getByRole('listitem').filter({ hasText: title }).getByRole('img')).toHaveAccessibleName(
      'Waits for the reset',
    );
    const did = practice.getByRole('list', { name: 'What the rule for Practice agent did' });
    await expect(did).toContainText(new RegExp(`Put “${title}” off until the reset at \\d\\d:\\d\\d`));

    // The core stops and starts again before the reset: the task still waits for it.
    await core.restart();
    await app.page.reload();
    const waiting = async () =>
      (await core.request<{ agents: { id: string; waiting: { taskId: string }[] }[] }>('usage.summary')).agents
        .find((agent) => agent.id === 'mock')
        ?.waiting.map((task) => task.taskId);
    expect(await waiting()).toEqual([id]);

    // Once it resets, the same agent is asked to go on, and does.
    await expect(did.getByRole('listitem').first()).toContainText(`Went on with “${title}” after the reset`, {
      timeout: 25_000,
    });
    await expect(waits).toBeHidden();
    expect(await waiting()).toEqual([]);
    await app.openTask(id);
    await expect(app.conversation).toContainText(
      "Practice agent's limit has reset. The task goes on where it stopped.",
    );
    await expect(app.conversation).toContainText('Go on with this task where it stopped. Your usage limit has reset.');
    await app.turnEnds();
  });

  test('W-25 a card says how many races its agent won', async ({ app, core, project }) => {
    const shop = await project();
    const projectId = await app.addProject(shop.dir);
    await app.openHome();
    const started = await core.request<{ race: { id: string; tasks: string[] } }>('race.start', {
      projectId,
      agentIds: ['mock', 'mock-2'],
      text: unique('Describe the limiter'),
    });
    // The user takes the second agent's result; the first agent's task is cleaned up.
    await core.request('race.pick', { raceId: started.race.id, taskId: started.race.tasks[1] });
    await open(app, 'Agents');
    await expect(app.page.getByRole('region', { name: SECOND, exact: true })).toContainText('Won the one race it ran');
    await expect(app.page.getByRole('region', { name: 'Practice agent', exact: true })).toContainText(
      'Lost the one race it ran',
    );
  });
});

test.describe('Automations', () => {
  test("W-05 W-06 the built-in ones are listed and off; a switch is kept; one of the user's own is added and removed", async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    await app.openHome();
    await open(app, 'Automations');

    const rules = app.page.getByRole('complementary', { name: 'Automations' });
    const merged = rules.locator('.auto-item', { hasText: 'When a merge request is merged' });
    await expect(merged).toContainText('archive the task and delete its working copy and branch');
    await expect(merged).toContainText('All projects · never ran');
    // Opened, a built-in one says what it does in words: it is only turned on and off.
    await merged.getByRole('button', { name: /^When a merge request is merged,/ }).click();
    const builtIn = app.page.getByRole('form', { name: 'When a merge request is merged' });
    await expect(builtIn).toContainText('Built in');
    await expect(builtIn).toContainText('It holds back when files are not committed');
    await expect(builtIn.getByRole('textbox')).toHaveCount(0);
    const opens = rules.locator('.auto-item', { hasText: 'When a merge request opens' });
    await expect(opens).toContainText('start the end-to-end tests of the task');

    const turn = opens.getByRole('button', { name: /^When a merge request opens: o(n|ff)$/ });
    const before = await turn.getAttribute('aria-pressed');
    await turn.click();
    await expect(turn).toHaveAttribute('aria-pressed', before === 'true' ? 'false' : 'true');
    await app.page.reload();
    await expect(
      app.page
        .getByRole('complementary', { name: 'Automations' })
        .locator('.auto-item', { hasText: 'When a merge request opens' })
        .getByRole('button', { name: /: o(n|ff)$/ }),
    ).toHaveAttribute('aria-pressed', before === 'true' ? 'false' : 'true');

    // One of the user's own. A form with nothing in it says what is missing.
    await app.page.getByRole('button', { name: 'New automation' }).click();
    const form = app.page.getByRole('form', { name: 'New automation' });
    await form.getByRole('button', { name: 'Create and turn on' }).click();
    await expect(app.page.getByRole('alert')).toContainText('Give the automation a name');
    const name = unique('Bugs get a test');
    await form.getByRole('textbox', { name: 'Name' }).fill(name);
    await form.getByRole('radio', { name: 'A new issue has a label' }).check();
    await form.getByRole('textbox', { name: 'Label' }).fill('bug');
    await form
      .getByRole('textbox', { name: 'What to tell it after the issue itself' })
      .fill('Write a failing test first');
    await form.getByRole('checkbox', { name: shop.name }).check();
    // The foot reads the rule as one sentence before it is made.
    await expect(form).toContainText(
      `When a new issue in ${shop.name} has the label bug, Practice agent starts a task on it.`,
    );
    await form.getByRole('button', { name: 'Create and turn on' }).click();

    const own = rules.locator('.auto-item', { hasText: name });
    await expect(own).toContainText('When a new issue has the label bug, start a task on it with Practice agent');
    await expect(own).toContainText(shop.name);
    await expect(own.getByRole('button', { name: 'When a new issue has the label bug: on' })).toBeVisible();
    // What was made is open beside the list, as it was typed.
    const made = app.page.getByRole('form', { name: 'When a new issue has the label bug' });
    await expect(made.getByRole('textbox', { name: 'Name' })).toHaveValue(name);
    await expect(made.getByRole('textbox', { name: 'What to tell it after the issue itself' })).toHaveValue(
      'Write a failing test first',
    );
    await expect(made.getByRole('region', { name: 'What it did' })).toContainText('It has not run yet.');
    await made.getByRole('button', { name: 'Remove' }).click();
    await expect(own).toHaveCount(0);
  });

  test('W-07 "every day at a time" starts a task at that time and writes the run down', async ({ app, project }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    await app.openHome();
    await open(app, 'Automations');
    await app.page.getByRole('button', { name: 'New automation' }).click();
    const form = app.page.getByRole('form', { name: 'New automation' });
    const name = unique('Morning look');
    const what = unique('Describe the limiter by yourself');
    await form.getByRole('textbox', { name: 'Name' }).fill(name);
    // The time is now, on the clock of this browser: it is due at once.
    const now = await app.page.evaluate(() => {
      const date = new Date();
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    });
    await form.getByLabel('Time of day').fill(now);
    await form.getByRole('textbox', { name: 'What to tell it' }).fill(what);
    await form.getByRole('checkbox', { name: shop.name }).check();
    await form.getByRole('button', { name: 'Create and turn on' }).click();

    const own = app.page.locator('.auto-item', { hasText: name });
    await expect(own).toContainText(`Every day at ${now}`);
    await expect(own).toContainText('1 run in 7 days', { timeout: 20_000 });
    const did = app.page.getByRole('region', { name: 'What it did' });
    await expect(did).toContainText(`Started “${what}” in ${shop.name}`);
    await expect(did.locator('.auto-outcome').first()).toHaveText('Done');
    // What it started is a task like any other.
    await app.goHome();
    await expect(app.homeTasks.filter({ hasText: what })).toBeVisible();
    // It does not start a second one the same day.
    await app.page.waitForTimeout(4000);
    await expect(app.homeTasks.filter({ hasText: what })).toHaveCount(1);
  });

  test('W-20 a rule of your own is changed beside the list; Run now starts its task and leaves its time; what it did opens the task', async ({
    app,
    project,
  }) => {
    // Its time is 23:59 on this browser's clock: later today, so it does not run by itself while the test runs.
    const late = await app.page.evaluate(() => new Date().getHours() * 60 + new Date().getMinutes() >= 23 * 60 + 50);
    test.skip(late, 'a rule for 23:59 would be due while the test runs');
    const shop = await project();
    await app.addProject(shop.dir);
    await app.openHome();
    await open(app, 'Automations');
    await app.page.getByRole('button', { name: 'New automation' }).click();
    const form = app.page.getByRole('form', { name: 'New automation' });
    const name = unique('Late look');
    const what = unique('Look at the limiter late');
    await form.getByRole('textbox', { name: 'Name' }).fill(name);
    await form.getByLabel('Time of day').fill('23:59');
    await form.getByRole('textbox', { name: 'What to tell it' }).fill(what);
    await form.getByRole('checkbox', { name: shop.name }).check();
    await expect(form).toContainText(`Every day at 23:59, Practice agent starts a task in ${shop.name}.`);
    await form.getByRole('button', { name: 'Create and turn on' }).click();

    const own = app.page.getByRole('complementary', { name: 'Automations' }).locator('.auto-item', { hasText: name });
    const opened = app.page.getByRole('form', { name: 'Every day at 23:59' });
    await expect(opened).toContainText('On');
    await expect(opened).toContainText('Next: today at 23:59');
    await expect(opened.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    // Changed to weekdays: saved in place, under the same name.
    await opened.getByRole('radio', { name: 'Every weekday at a time' }).check();
    await expect(opened).toContainText(`Every weekday at 23:59, Practice agent starts a task in ${shop.name}.`);
    await opened.getByRole('button', { name: 'Save changes' }).click();
    const weekdays = app.page.getByRole('form', { name: 'Every weekday at 23:59' });
    await expect(own).toContainText('Every weekday at 23:59, start a task with Practice agent');
    const day = await app.page.evaluate(() => new Date().getDay());
    const next = day === 0 ? 'tomorrow' : day === 6 ? 'Monday' : 'today';
    await expect(weekdays).toContainText(`Next: ${next} at 23:59`);
    await expect(weekdays.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    // What is typed and not saved can be taken back.
    await weekdays.getByRole('textbox', { name: 'Name' }).fill('Something else');
    await weekdays.getByRole('button', { name: 'Undo changes' }).click();
    await expect(weekdays.getByRole('textbox', { name: 'Name' })).toHaveValue(name);

    // Run now starts its task at once; its own time stays as it was.
    await weekdays.getByRole('button', { name: 'Run now' }).click();
    const did = weekdays.getByRole('region', { name: 'What it did' });
    await expect(did).toContainText(`Started “${what}” in ${shop.name} · run by hand`);
    await expect(own).toContainText('1 run in 7 days');
    await expect(weekdays).toContainText(`Next: ${next} at 23:59`);
    // The task it started opens from there.
    await did.getByRole('link', { name: `Open “${what}”` }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    await expect(app.messages.first()).toContainText(what);

    await open(app, 'Automations');
    await own.getByRole('button', { name: /^Every weekday at 23:59,/ }).click();
    await weekdays.getByRole('button', { name: 'Remove' }).click();
    await expect(own).toHaveCount(0);
  });

  test('W-21 a rule being made stays in the list while another is looked at; Cancel drops it', async ({ app }) => {
    await app.openHome();
    await open(app, 'Automations');
    const rules = app.page.getByRole('complementary', { name: 'Automations' });
    await app.page.getByRole('button', { name: 'New automation' }).click();
    const form = app.page.getByRole('form', { name: 'New automation' });
    const name = unique('Tests on merge');
    await form.getByRole('textbox', { name: 'Name' }).fill(name);
    await form.getByRole('radio', { name: 'A merge request is merged' }).check();
    // A request acts on its task: no agent and no text, but which checks.
    await expect(form.getByRole('textbox', { name: /What to tell it/ })).toHaveCount(0);
    await form.getByRole('radio', { name: 'Start the end-to-end tests of the task' }).check();
    await expect(form).toContainText('When a merge request is merged, the end-to-end tests of its task start.');
    const draft = rules.locator('.auto-item.draft');
    await expect(draft).toContainText('When a merge request is merged, start the end-to-end tests of the task');
    await expect(draft).toContainText('New · not saved yet');

    // Another rule is looked at; the draft waits in the list, as it was typed.
    await rules
      .getByRole('button', { name: /^When a merge request opens,/ })
      .first()
      .click();
    await expect(app.page.getByRole('form', { name: 'When a merge request opens' })).toBeVisible();
    await expect(draft).toContainText('New · not saved yet');
    await draft.getByRole('button').click();
    await expect(form.getByRole('textbox', { name: 'Name' })).toHaveValue(name);
    await expect(form.getByRole('radio', { name: 'Start the end-to-end tests of the task' })).toBeChecked();

    await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(draft).toHaveCount(0);
    await expect(rules.locator('.auto-item', { hasText: name })).toHaveCount(0);
    await expect(app.page.getByRole('form', { name: 'When a merge request is merged' })).toBeVisible();
  });
});

/** The place of a project in a row of Health: the cell of the row under the project's column. */
const placeIn = async (table: Locator, row: string, project: string) => {
  const heads = await table
    .getByRole('columnheader')
    .evaluateAll((all) => all.map((one) => one.querySelector('.health-project')?.textContent ?? ''));
  expect(heads).toContain(project);
  return table
    .getByRole('row', { name: new RegExp(`^${row}`) })
    .getByRole('cell')
    .nth(heads.indexOf(project) - 1);
};

test.describe('Health: what the projects are missing', () => {
  test('W-08 W-09 findings are read from the files; Fix starts a task with what is missing; Ignore hides one', async ({
    app,
    project,
  }) => {
    // A test command but no lint: one thing is missing. (No remote, so no pipeline is expected.)
    const shop = await project({ scripts: { test: 'echo ok' } });
    await app.addProject(shop.dir);
    await app.openHome();
    await app.page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Health' }).click();

    // A row for each thing the editor looks for, a place in it for each project.
    const table = app.page.getByRole('table', { name: 'What the editor looks for' });
    await expect(table).toBeVisible();
    // The core has the projects of every test before this one, a hundred of them and more, and reads the ones on
    // screen first. As a person would, the test goes to the column of its own project instead of waiting for all.
    await table.getByRole('columnheader', { name: new RegExp(`^${shop.name} `) }).scrollIntoViewIfNeeded();
    const fix = app.page.getByRole('button', { name: `Fix: There is no lint command, in ${shop.name}` });
    const place = table.getByRole('cell').filter({ has: fix });
    await expect(place).toContainText('None in its files');
    await expect(table.getByRole('row').filter({ has: fix })).toContainText('A command runs lint');
    await expect(table.getByRole('rowgroup').filter({ has: fix })).toContainText('Tests');
    await expect(app.page.getByRole('main')).toContainText(/(thing is|things are) missing/);
    // What is in place is named as the project's files name it.
    await expect(await placeIn(table, 'A command runs the tests', shop.name)).toContainText(
      'npm run test from package.json',
    );

    // The checks of the project, with their switches.
    const unit = table.getByRole('switch', { name: `Unit tests pass in ${shop.name}` });
    await expect(unit).toHaveAttribute('aria-checked', 'true');
    await unit.click();
    await expect(unit).toHaveAttribute('aria-checked', 'false');
    // With no test command that is on... the command is still there, so nothing new is missing.
    await expect(fix).toHaveCount(1);

    // Ignore takes the finding off its place, says so there and how many are hidden; they can be shown again.
    await table.getByRole('button', { name: `Ignore: There is no lint command, in ${shop.name}` }).click();
    await expect(fix).toHaveCount(0);
    const again = app.page.getByRole('button', { name: `Show again: A command runs lint, in ${shop.name}` });
    await expect(table.getByRole('cell').filter({ has: again })).toContainText('Ignored');
    await expect(app.page.getByRole('main')).toContainText(/(One finding is|\d+ findings are) ignored\./);
    await app.page.getByRole('button', { name: 'Show them again' }).click();
    await expect(fix).toHaveCount(1);

    // Fix starts a task in that project and tells the agent what is missing.
    await fix.click();
    await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    await expect(app.messages.first()).toContainText('This project has no lint command.');
    await expect(app.page.locator('.subbar .project')).toHaveText(shop.name);
  });

  test('W-22 a place says what is in place by the name it has in the files, and one ignored is shown again by itself', async ({
    app,
    project,
  }) => {
    // A pipeline of GitLab with two jobs; the lint runs in one, the tests in none. The project lives on GitLab.
    const shop = await project({ scripts: { lint: 'eslint .', test: 'vitest run' } });
    shop.write(
      '.gitlab-ci.yml',
      'stages: [check]\nlint:\n  image: node:latest\n  script: npm run lint\nbuild:\n  image: node:latest\n  script: npm run build\n',
    );
    shop.git(['add', '.']);
    shop.git(['commit', '-qm', 'Pipeline']);
    shop.git(['remote', 'add', 'origin', `https://gitlab.com/group/${shop.name}.git`]);
    await app.addProject(shop.dir);
    await app.page.goto(`${app.core.url}/#/health`);

    const table = app.page.getByRole('table', { name: 'What the editor looks for' });
    // Where it lives is said over its column.
    await expect(table.getByRole('columnheader', { name: new RegExp(`^${shop.name} `) })).toContainText(
      `group/${shop.name}`,
    );
    const fix = app.page.getByRole('button', { name: `Fix: Tests do not run before merging, in ${shop.name}` });
    const tests = table.getByRole('cell').filter({ has: fix });
    await expect(tests).toContainText('Never runs them');
    // The other places of the same column: what is in place, by its name in the files.
    const place = (row: string) => placeIn(table, row, shop.name);
    await expect(await place('A pipeline checks merge requests')).toHaveText('.gitlab-ci.yml 2 jobs');
    // The lint runs in the job "lint"; "latest" in the name of an image is no test.
    await expect(await place('It runs lint')).toHaveText('job lint');
    await expect(await place('A .gitignore keeps local files out')).toHaveText('.gitignore');
    await expect(await place('Dependencies are locked')).toContainText('None');
    await expect(await place('Known vulnerabilities')).toHaveText('No package-lock.json to audit');
    // The part says how much there is to fix in it.
    await expect(table.getByRole('rowgroup').filter({ has: fix }).getByRole('row').first()).toContainText(
      /Pipeline.*\d+ to fix/,
    );

    // Ignored, the place says so with a press of its own that shows it again; the rest stays ignored.
    await table.getByRole('button', { name: `Ignore: Tests do not run before merging, in ${shop.name}` }).click();
    const again = app.page.getByRole('button', { name: `Show again: It runs the tests, in ${shop.name}` });
    await expect(table.getByRole('cell').filter({ has: again })).toContainText('Ignored');
    await again.click();
    await expect(fix).toBeVisible();
    await expect(again).toHaveCount(0);
  });
});

test.describe('Health on many projects', () => {
  // Which projects are read, and when, depends on every project of the core: this test shares it with nobody.
  test.use({ freshCore: true });

  test('W-28 Health opens on what the core kept, and reads the projects whose files changed one by one, those on screen first', async ({
    app,
    project,
  }) => {
    // More projects than fit across the window, each with a test command and no lint.
    const names = new Map<string, string>();
    const made = [];
    for (let n = 0; n < 8; n++) {
      const one = await project({ scripts: { test: 'echo ok' } });
      names.set(await app.addProject(one.dir), one.name);
      made.push(one);
    }
    // The projects the screen asks the core to read, in the order it asks.
    const asked: string[] = [];
    app.page.on('websocket', (socket) =>
      socket.on('framesent', (frame) => {
        const text = String(frame.payload);
        if (text.includes('"health.project"')) asked.push(names.get(JSON.parse(text).params.projectId) ?? '');
      }),
    );
    /** From now on, notes whether any place of the table ever says it is being read. */
    const watchReading = () =>
      app.page.evaluate(() => {
        const seen = { reading: false };
        const look = () => (seen.reading ||= document.body.innerText.includes('Reading…'));
        new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
        (window as unknown as { readingSeen: typeof seen }).readingSeen = seen;
      });
    const readingSeen = () =>
      app.page.evaluate(() => (window as unknown as { readingSeen: { reading: boolean } }).readingSeen.reading);
    const table = app.page.getByRole('table', { name: 'What the editor looks for' });
    const noLint = app.page.getByRole('button', { name: /^Fix: There is no lint command, in / });

    // The first time, every project is read; each column is filled in as it is.
    await app.page.goto(`${app.core.url}/#/health`);
    await expect(table).toBeVisible();
    await expect(table.getByText('Reading…')).toHaveCount(0);
    await expect(noLint).toHaveCount(8);
    expect(new Set(asked)).toEqual(new Set(names.values()));
    await expect(app.page.getByRole('main')).toContainText('Eight things are missing, one in each project.');

    // What was written a moment ago is never kept as read: once the files have settled, a reading is kept.
    await app.page.waitForTimeout(2500);
    await app.page.reload();
    await expect(noLint).toHaveCount(8);
    await expect(table.getByText('Reading…')).toHaveCount(0);

    // A new window opens on all of it at once: nothing is read again, no column ever says it is being read.
    asked.length = 0;
    await app.page.goto(`${app.core.url}/#/`);
    await app.page.reload();
    await expect(app.page.getByRole('textbox', { name: 'New task' })).toBeVisible();
    await watchReading();
    await open(app, 'Health');
    await expect(noLint).toHaveCount(8);
    expect(await readingSeen()).toBe(false);
    expect(asked).toEqual([]);

    // The files of every project change while the table is scrolled to its last columns. The projects on screen
    // are read first; every column keeps what it said until it is read again.
    const scroller = app.page.locator('.health-scroll');
    // The columns are in the order of the projects' names.
    const columns = await table.locator('thead .health-project').allTextContents();
    const [first, last] = [columns[0], columns[columns.length - 1]];
    /** Scrolls the table to its last column, and gives the projects whose columns are on screen then. */
    const atTheEnd = () =>
      scroller.evaluate((element) => {
        element.scrollLeft = element.scrollWidth;
        const box = element.getBoundingClientRect();
        return [...element.querySelectorAll('thead th[scope="col"] .health-project')]
          .filter((name) => {
            const place = name.closest('th')!.getBoundingClientRect();
            return place.right > box.left && place.left < box.right;
          })
          .map((name) => name.textContent ?? '');
      });
    await expect.poll(atTheEnd).not.toContain(first);
    const onScreen = await atTheEnd();
    expect(onScreen.length).toBeGreaterThan(0);
    expect(onScreen).toContain(last);
    for (const one of made)
      one.write('package.json', JSON.stringify({ scripts: { test: 'echo ok', lint: 'echo ok' } }));
    // Turning a check of one of them reads Health again.
    await table.getByRole('switch', { name: `Unit tests pass in ${last}` }).click();
    await expect(noLint).toHaveCount(0);
    expect(asked.slice(0, onScreen.length).sort()).toEqual([...onScreen].sort());
    expect(new Set(asked)).toEqual(new Set(names.values()));
    expect(await readingSeen()).toBe(false);
    await expect(app.page.getByRole('main')).toContainText('Nothing is missing that the editor can see.');
  });
});

test.describe("The editor's own tools for agents", () => {
  test('W-10 W-11 a note an agent leaves is in the conversation; a problem it reports is on Health', async ({
    app,
    project,
  }) => {
    const shop = await project({ scripts: { lint: 'echo ok', test: 'echo ok' } });
    await app.openHome();
    const title = unique('Describe the limiter');
    await app.createTask({ text: title, folder: shop.dir });

    await app.say('Please leave a note for whoever comes next');
    const note = app.conversation.locator('.team-note');
    await expect(note).toContainText('Note · Practice agent, for whoever works on this next');
    await expect(note).toContainText('The limit lives in config/limits.ts. Do not put the number back.');
    await expect(app.answers.last()).toHaveText('The note is kept with the task. Whoever works on it next is told.');

    await app.say('Please report a problem you noticed');
    await app.page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Health' }).click();
    // By its name the button is the one of this project; filters below look for it inside a row.
    const fix = app.page.getByRole('button', { name: `Fix: POST /register has no rate limit, in ${shop.name}` });
    const row = app.page.getByRole('row').filter({ has: fix });
    await expect(row).toContainText('POST /register has no rate limit');
    await expect(row).toContainText(`Noticed by Practice agent while it worked on “${title}”.`);
    await expect(app.page.getByRole('rowgroup').filter({ has: fix })).toContainText('Noticed by agents');
  });
});

test.describe('Rows are as tall as what they say', () => {
  test('W-14 a finding of Health and an automation take no more room than their words', async ({ app, project }) => {
    // A project with a test command and no lint: Health finds something to say about it.
    const shop = await project({ scripts: { test: 'node --test' } });
    await app.addProject(shop.dir);
    await app.openHome();

    await open(app, 'Health');
    const finding = app.page
      .getByRole('cell')
      .filter({ has: app.page.getByRole('button', { name: `Fix: There is no lint command, in ${shop.name}` }) });
    await expect(finding).toBeVisible();
    // A line of words with its buttons beside them: well under a hundred pixels.
    expect((await finding.boundingBox())!.height).toBeLessThan(100);

    await open(app, 'Automations');
    const automation = app.page.locator('.auto-item').first();
    await expect(automation).toBeVisible();
    expect((await automation.boundingBox())!.height).toBeLessThan(100);
  });
});

test.describe('Coming back to a screen', () => {
  /** The words a screen shows while it has nothing yet. */
  const EMPTY = [
    'Reading the issues',
    'Looking at the projects',
    'Reading the automations',
    'Reading what the agents cost',
    'Reading the settings',
    'Reading the changes',
    'Reading the code',
    'Reading what this project can run',
  ];

  /** From now on, notes every one of those words that is ever drawn, however briefly. */
  const watch = (app: App) =>
    app.page.evaluate((words) => {
      const seen = new Set<string>();
      const look = () => {
        const text = document.body.innerText;
        for (const word of words) if (text.includes(word)) seen.add(word);
      };
      new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
      (window as unknown as { emptySeen: Set<string> }).emptySeen = seen;
    }, EMPTY);
  const seenEmpty = (app: App) =>
    app.page.evaluate(() => [...(window as unknown as { emptySeen: Set<string> }).emptySeen]);

  test('W-18 a section opens on what it showed last time, never on an empty screen', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const sections = app.page.getByRole('navigation', { name: 'Sections' });
    const visit = async (name: string, shows: string | RegExp, where = app.page.getByRole('main')) => {
      await sections.getByRole('link', { name }).click();
      await expect(where).toContainText(shows);
    };
    const all = async () => {
      // Issues says when it synced at the foot of its sources, beside the list.
      await visit('Issues', 'Synced', app.page.getByRole('complementary', { name: 'Sources and filters' }));
      await visit('Health', /missing|Nothing is missing/i);
      await visit('Automations', 'When a merge request is merged');
      await visit('Agents', 'Practice agent');
      await app.page.getByRole('link', { name: 'Settings' }).click();
      await expect(app.page.getByRole('main')).toContainText('Change it in New tasks');
    };

    // The first time each one has to read: that is where the words of an empty screen belong.
    await all();
    await watch(app);
    // The second time each is there at once.
    await all();
    expect(await seenEmpty(app)).toEqual([]);
  });

  test('W-19 the views of a task open on what they showed last time too', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Change the limit'), folder: shop.dir, until: 'question' });
    await app.answer('Allow this edit');
    await app.turnEnds();
    const all = async () => {
      await app.showView('Changes');
      // The tab itself: the Code view, hidden behind, also says "not committed" in its list of files.
      await expect(app.page.getByRole('button', { name: /^Not committed/ })).toBeVisible();
      await app.showView('Map');
      await expect(app.page.getByRole('region', { name: 'Map of this task' })).toContainText('rateLimit.ts');
      await app.showView('Code');
      await app.openBottom('Run');
      await expect(app.bottom).toContainText(/dev|compose/i);
    };
    await all();
    // Away from the task altogether, and back: the task's screen is made anew.
    await app.goHome();
    await app.openTask(taskId);
    await watch(app);
    await all();
    expect(await seenEmpty(app)).toEqual([]);
  });
});

test.describe('Setting the editor up with an agent', () => {
  test.use({ freshCore: true });

  test('W-17 the offer is a button on the home screen and never a form that opens by itself', async ({ app }) => {
    await app.openHome();
    // An editor with nothing in it yet: the first run has its own dialogs, so this one waits to be asked for.
    const offer = app.page.getByRole('button', { name: 'Set up with an agent' });
    const form = app.page.getByRole('form', { name: 'Set up the editor with an agent' });
    await expect(offer).toBeVisible();
    await expect(form).toHaveCount(0);

    await offer.click();
    await expect(form.getByRole('textbox', { name: 'What does your team use?' })).toBeVisible();
    // Without a project there is only a folder to give, and starting without one says so.
    await expect(form.getByRole('combobox', { name: 'Project the agent works from' })).toHaveValue('__new__');
    await form.getByRole('button', { name: 'Start setting up' }).click();
    await expect(form.getByRole('alert')).toHaveText(
      'Give the folder of one of your repositories, for example /Users/you/code/app.',
    );
    // It can always be put away again.
    await form.getByRole('button', { name: 'Not now' }).click();
    await expect(form).toHaveCount(0);
    await expect(offer).toBeVisible();
  });
});
