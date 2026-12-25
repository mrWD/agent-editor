import AxeBuilder from '@axe-core/playwright';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Core } from './support/core';
import { expect, test, type App } from './support/fixtures';

/**
 * The first run: what greets a user who opens the editor for the first time.
 * Agents and code are connected first, in two dialogs back to back; then hints
 * on Home show where a task starts, and pressing Start moves them on; once the
 * first task's agent has had its first turn, hints in that task show how it is
 * reviewed; then the tracker is connected, hints on Issues follow, and the last
 * hint shows where all of it is played again. Each test here has a core of its
 * own that has not been through it; every other test starts with it behind.
 */
test.use({ firstRun: true });

/** The dialog of the setup on screen. */
const dialog = (app: App) => app.page.locator('.first-run');
/** The card of the hint on screen. */
const hint = (app: App) => app.page.locator('.tour-card');
const ring = (app: App) => app.page.locator('.tour-ring');
/** The card of a part of the tour that waits for something first. */
const waiting = (app: App) => app.page.locator('.tour-waiting');
const press = (app: App, name: string | RegExp) => dialog(app).getByRole('button', { name }).click();
const nextHint = (app: App) => hint(app).getByRole('button', { name: 'Next' }).click();
const parts = (where: ReturnType<typeof dialog>) => where.getByRole('list', { name: 'Parts of the tour' });

/** Opens the editor the way a new user does. */
async function open(app: App) {
  await app.page.goto(`${app.core.url}/`);
  await expect(dialog(app).getByRole('heading', { name: 'Connect your agents' })).toBeVisible();
}

/** From the agents' dialog to the tracker's, past the hints on Home. */
async function toTracker(app: App) {
  await press(app, 'Next: your code');
  await press(app, 'Skip the hints');
  await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
}

/** Makes GitHub's program say nobody is signed in, so there is no code host whose issues could be shown. */
function signOutOfGitHub(core: Core) {
  const gh = path.join(core.toolsDir, 'gh');
  writeFileSync(gh, '#!/bin/sh\necho "You are not logged into any GitHub hosts." >&2\nexit 1\n');
  chmodSync(gh, 0o755);
}

/** Whether the ring is drawn around this element: its box, a little wider. */
async function expectRingAround(app: App, selector: string) {
  await expect(ring(app)).toBeVisible();
  await expect
    .poll(async () => {
      const [around, thing] = await Promise.all([
        ring(app).boundingBox(),
        app.page.locator(selector).first().boundingBox(),
      ]);
      if (!around || !thing) return 'nothing to compare';
      const inside =
        around.x <= thing.x &&
        around.y <= thing.y &&
        around.x + around.width >= thing.x + thing.width &&
        around.y + around.height >= thing.y + thing.height;
      const close = around.width - thing.width <= 12 && around.height - thing.height <= 12;
      return inside && close ? 'around it' : `ring ${JSON.stringify(around)} thing ${JSON.stringify(thing)}`;
    })
    .toBe('around it');
}

/** Checks a part of the first run against the accessibility rules. */
async function readable(app: App, what: string, selector: string) {
  const found = await new AxeBuilder({ page: app.page })
    .include(selector)
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    found.violations.flatMap((rule) => rule.nodes.map((node) => `${rule.id}: ${node.target.join(' ')}`)),
    what,
  ).toEqual([]);
}

test.describe('The first run', () => {
  test('FR-01 the editor greets a new user with the agents; the tracker comes last, where a key Linear does not take is not kept; with nothing connected there is nothing to show', async ({
    app,
    core,
  }) => {
    signOutOfGitHub(core);
    await open(app);
    await expect(dialog(app)).toContainText('Set up · 1 of 3');
    await expect(parts(dialog(app)).getByRole('listitem').filter({ hasText: 'Tasks' })).toHaveAttribute(
      'aria-current',
      'step',
    );
    await expect(app.page.locator('.tour-keys')).toContainText('Esc puts it aside');
    await toTracker(app);
    await expect(dialog(app)).toContainText('Set up · 3 of 3');
    await expect(parts(dialog(app)).getByRole('listitem').filter({ hasText: 'Issues' })).toHaveAttribute(
      'aria-current',
      'step',
    );
    const linear = dialog(app).getByRole('group', { name: 'Linear' });
    await expect(linear).toContainText('Not connected');

    // Linear cannot be reached from the tests: the key is refused, said so, and forgotten.
    await linear.getByLabel('Linear API key').fill('lin_api_not_a_real_key');
    await linear.getByRole('button', { name: 'Connect Linear' }).click();
    await expect(dialog(app).getByRole('alert')).toContainText('Linear did not take the key');
    await expect(linear).toContainText('Not connected');
    const status = await core.request<{ linear: { hasKey: boolean } }>('integrations.status');
    expect(status.linear.hasKey).toBe(false);

    // Nothing was connected and no code host is signed in, so Issues has nothing to point at: only the last hint is left.
    await expect(dialog(app).getByRole('button', { name: 'Show me Issues' })).toHaveCount(0);
    await expect(dialog(app).getByRole('button', { name: 'Skip the hints' })).toHaveCount(0);
    await press(app, 'Not now');
    await expect(hint(app)).toContainText('Settings plays it again');
    await expect(hint(app)).toContainText('Last hint');
    await expect(hint(app).getByRole('button', { name: 'Back' })).toHaveCount(0);
    await app.page.waitForURL(/#\/settings\/about$/);
    await expectRingAround(app, '.about-first-run');
    await hint(app).getByRole('button', { name: 'Start using the editor' }).click();
    await expect(hint(app)).toHaveCount(0);
    await expect(dialog(app)).toHaveCount(0);
    await app.page.waitForURL(/#\/$/);
  });

  test('FR-02 with Linear connected, hints on Issues show where the issues are: Next, Back, and pressing the ringed thing itself; then the last hint', async ({
    app,
    core,
  }) => {
    // A key is kept already, as after a connection that worked.
    await core.request('integrations.setLinearKey', { key: 'lin_api_kept_for_the_test' });
    await open(app);
    await toTracker(app);
    await expect(dialog(app).getByRole('group', { name: 'Linear' })).toContainText('Connected');
    await press(app, 'Show me Issues');

    // The dialog is gone; the interface is there, dimmed, with one thing ringed and a card beside it.
    await expect(dialog(app)).toHaveCount(0);
    await expect(hint(app)).toContainText('Your issues are in Issues');
    await expect(hint(app)).toContainText(
      'The ones assigned to you in Linear, and the open issues of your projects on GitHub',
    );
    await expect(hint(app)).toContainText('1 of 3');
    await expectRingAround(app, '.header-nav a[href="#/issues"]');
    // Nothing else can be pressed meanwhile.
    await app.page
      .getByRole('textbox', { name: 'New task' })
      .click({ force: true, trial: false })
      .catch(() => {});
    await expect(app.page.getByRole('textbox', { name: 'New task' })).not.toBeFocused();

    // Pressing the ringed thing is the way on: it goes to its page, and the tour to its next hint.
    await app.page.locator('.header-nav a[href="#/issues"]').click();
    await app.page.waitForURL(/#\/issues$/);
    await expect(hint(app)).toContainText('The issues assigned to you');
    await expectRingAround(app, '.issues-connect-line.host-linear');

    // Back and Next move between the hints, and between their pages.
    await hint(app).getByRole('button', { name: 'Back' }).click();
    await expect(hint(app)).toContainText('1 of 3');
    await app.page.waitForURL(/#\/$/);
    await nextHint(app);
    await expect(hint(app)).toContainText('2 of 3');
    await nextHint(app);
    await expect(hint(app)).toContainText('A task from an issue lives on Home');

    // After the last hint on Issues comes the last of all, which can go back to it.
    await nextHint(app);
    await expect(hint(app)).toContainText('Settings plays it again');
    await expect(hint(app).getByRole('list', { name: 'Parts of the tour' }).getByRole('listitem')).toHaveCount(3);
    await hint(app).getByRole('button', { name: 'Back' }).click();
    await expect(hint(app)).toContainText('A task from an issue lives on Home');
    await nextHint(app);
    await hint(app).getByRole('button', { name: 'Start using the editor' }).click();
    await expect(hint(app)).toHaveCount(0);
    await expect(dialog(app)).toHaveCount(0);
  });

  test('FR-03 agents: the ones the editor knows, a program found on this computer, the long lists folded; then hints at where an agent is picked', async ({
    app,
    core,
  }) => {
    // A command-line agent the user already has. It is only looked for here, never started.
    const claude = path.join(core.toolsDir, 'claude');
    writeFileSync(claude, '#!/bin/sh\nexit 0\n');
    chmodSync(claude, 0o755);
    await open(app);

    await expect(dialog(app).getByRole('group', { name: 'Practice agent' })).toContainText('Installed');
    // The tests have no Node, so the agents the editor comes with say what they miss.
    const builtIn = dialog(app).getByRole('group', { name: 'Claude', exact: true });
    await expect(builtIn).toContainText('Not installed');
    await expect(builtIn).toContainText('npx command was not found');
    const withKey = dialog(app).getByRole('group', { name: 'Claude with an Anthropic API key' });
    await expect(withKey).toContainText('Needs Node.js');
    await expect(withKey.getByRole('button', { name: 'Set up' })).toBeDisabled();
    // Programs that are not here are not offered at all.
    await expect(dialog(app).getByRole('group', { name: 'aider in a terminal' })).toHaveCount(0);
    await expect(dialog(app).getByRole('group', { name: 'Cursor', exact: true })).toHaveCount(0);

    // The long lists show their first few; the rest is one press away. Agents from China are among them.
    const more = dialog(app).getByRole('group', { name: 'More agents that speak the protocol' });
    await expect(more.getByRole('group', { name: 'GitHub Copilot' })).toBeVisible();
    await expect(more.getByRole('group', { name: 'MiniMax Code' })).toHaveCount(0);
    await more.getByRole('button', { name: /^Show all \d+$/ }).click();
    await expect(more.getByRole('group', { name: 'MiniMax Code' })).toContainText('Needs Node.js');
    await expect(more.getByRole('group', { name: 'CodeBuddy Code' })).toBeVisible();
    // The groups further down are named at the foot of the dialog, and a press brings one into view.
    await press(app, /^Models of other makers · \d+$/);
    await expect(dialog(app).getByRole('heading', { name: 'Models of other makers' })).toBeFocused();
    await expect(dialog(app).getByRole('heading', { name: 'Models of other makers' })).toBeInViewport();
    const models = dialog(app).getByRole('group', { name: 'Models of other makers' });
    await expect(models.getByRole('group', { name: 'DeepSeek models' })).toBeVisible();
    await models.getByRole('button', { name: /^Show all \d+$/ }).click();
    await expect(models.getByRole('group', { name: 'OpenRouter models' })).toBeVisible();

    const found = dialog(app).getByRole('group', { name: 'Claude Code in a terminal' });
    await found.getByRole('button', { name: 'Add' }).click();
    await expect(found).toContainText('Added');
    await expect(dialog(app).getByRole('group', { name: 'Claude Code (terminal)' })).toContainText('In a terminal');
    // It is an agent like any other from now on.
    const listed = await core.request<{ id: string; speaks: string }[]>('agents.list');
    expect(listed.find((agent) => agent.id === 'own-claude-code-terminal')?.speaks).toBe('terminal');

    // The code comes next, and only then the hints on Home: where a task starts, where an agent is picked,
    // what two of them allow, where they are watched. With no project there is no Start to press yet.
    await press(app, 'Next: your code');
    await press(app, 'Show me where it is');
    await expect(hint(app)).toContainText('Start a task here');
    await expect(hint(app)).toContainText('1 of 4');
    await expectRingAround(app, '.new-task');
    await nextHint(app);
    await expect(hint(app)).toContainText('Every task goes to one agent');
    await expect(hint(app)).toContainText('Claude Code (terminal): it runs in a terminal inside the task');
    await expectRingAround(app, '.new-task select[aria-label="Agent"]');
    await nextHint(app);
    // There are two agents now, so there is a race to show.
    await expect(hint(app)).toContainText('Or to several at once');
    await expect(hint(app)).toContainText('This hint is here because two agents are ready.');
    await expectRingAround(app, '.new-task .race-toggle');
    await nextHint(app);
    await expect(hint(app)).toContainText('Who is doing what');
    await expect(hint(app)).toContainText('4 of 4');
    await expectRingAround(app, '.header-nav a[href="#/agents"]');
    await nextHint(app);
    await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
  });

  test('FR-04 FR-05 code: what is connected, a folder becomes a project, hints at where a task starts ending at Start; then the first run is over and stays over', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await open(app);
    await press(app, 'Next: your code');
    await expect(dialog(app).getByRole('heading', { name: 'Connect your code' })).toBeVisible();

    await expect(dialog(app).getByRole('group', { name: 'GitHub' })).toContainText('Connected');
    const gitlab = dialog(app).getByRole('group', { name: 'GitLab' });
    await expect(gitlab).toContainText('Not connected');
    await expect(gitlab).toContainText('glab auth login');
    // Bitbucket has no program to sign in with: it is connected right here, once its form is asked for.
    const bitbucket = dialog(app).getByRole('group', { name: 'Bitbucket' });
    await expect(bitbucket).toContainText('Not connected');
    await bitbucket.getByRole('button', { name: 'Connect Bitbucket' }).click();
    await expect(bitbucket.getByLabel('Address of your Bitbucket')).toHaveValue('https://bitbucket.org');
    await bitbucket.getByRole('button', { name: 'Cancel' }).click();
    await expect(bitbucket.getByLabel('Address of your Bitbucket')).toHaveCount(0);

    // Nothing typed is said, not sent.
    await press(app, 'Add the project');
    await expect(dialog(app).getByRole('alert')).toContainText('Give the folder of a project');
    // Back keeps what was done, and comes back here.
    await press(app, 'Back');
    await expect(dialog(app).getByRole('heading', { name: 'Connect your agents' })).toBeVisible();
    await press(app, 'Next: your code');
    await dialog(app).getByLabel('Folder of a project').fill(shop.dir);
    await press(app, 'Add the project');
    await expect(dialog(app).getByRole('group', { name: shop.name })).toContainText('Added');

    await press(app, 'Show me where it is');
    await expect(hint(app)).toContainText('Start a task here');
    await nextHint(app);
    await expect(hint(app)).toContainText('A task starts in a project');
    await expect(hint(app)).toContainText(
      `${shop.name} is a git repository: every task gets a working copy and a branch`,
    );
    await expectRingAround(app, '.new-task select[aria-label="Project"]');
    // The project just added is the one the box offers, not "Another folder".
    await expect(app.page.getByLabel('Project', { exact: true })).toHaveValue(/.+/);
    await expect(app.page.getByLabel('Project', { exact: true }).locator('option:checked')).toHaveText(shop.name);
    await nextHint(app);
    await expect(hint(app)).toContainText('Every task goes to one agent');
    await nextHint(app);
    await expect(hint(app)).toContainText('Who is doing what');
    await nextHint(app);
    await expect(hint(app)).toContainText('Start it');
    await expect(hint(app)).toContainText('5 of 5');
    await expectRingAround(app, '.new-task button[type="submit"]');
    await expect(app.page.locator('.tour-badge')).toHaveText('Press it');
    // The card's buttons stand in one row, and nothing on it is squeezed into a column of words.
    const lines = await hint(app).evaluate((card) =>
      [...card.querySelectorAll('.tour-count, .tour-foot .btn')].map((piece) => {
        const height = piece.getBoundingClientRect().height;
        return Math.round(height / Number.parseFloat(getComputedStyle(piece).lineHeight));
      }),
    );
    expect(lines.every((count) => count <= 2 && count >= 1)).toBe(true);
    expect(
      await hint(app)
        .locator('.tour-count')
        .evaluate((count) => count.getBoundingClientRect().height),
    ).toBeLessThan(24);
    const tops = await hint(app).evaluate((card) =>
      [...card.querySelectorAll('.tour-foot .btn')].map((button) => Math.round(button.getBoundingClientRect().top)),
    );
    expect(new Set(tops).size).toBe(1);

    // Next goes on without a task: the review of one is left out, and the tracker comes.
    await nextHint(app);
    await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
    expect(await app.core.request<unknown[]>('tasks.list')).toEqual([]);
    await press(app, 'Skip the hints');
    // The last button of the last hint ends the first run: the editor is there to work in.
    await hint(app).getByRole('button', { name: 'Start using the editor' }).click();
    await expect(hint(app)).toHaveCount(0);
    await expect(dialog(app)).toHaveCount(0);
    await app.page.getByRole('textbox', { name: 'New task' }).fill('It can be typed into again');
    // A reload does not greet the user again.
    await app.page.reload();
    await expect(app.page.getByRole('textbox', { name: 'New task' })).toBeVisible();
    await expect(dialog(app)).toHaveCount(0);

    // Settings brings it back, from its first dialog: it is under About, with its hints.
    await app.page.goto(`${app.core.url}/#/settings/about`);
    await expect(app.page.locator('.about-first-run')).toContainText('The first-run setup and its hints');
    await expect(app.page.locator('.about-first-run')).toContainText('then the hints on Home, a task and Issues');
    await app.page.getByRole('button', { name: 'Open it again' }).click();
    await expect(dialog(app).getByRole('heading', { name: 'Connect your agents' })).toBeVisible();
    await expect(dialog(app)).toContainText('Set up · 1 of 3');
  });

  test('FR-06 "Skip the tour" and Escape end the hints at any step: the tracker still comes, with only "Finish"; on Issues they end the first run', async ({
    app,
  }) => {
    await open(app);
    await press(app, 'Next: your code');
    await press(app, 'Show me where it is');
    await expect(hint(app)).toContainText('1 of');
    await hint(app).getByRole('button', { name: 'Skip the tour' }).click();
    await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
    await expect(dialog(app).getByRole('button', { name: 'Show me Issues' })).toHaveCount(0);
    await expect(dialog(app).getByRole('button', { name: 'Skip the hints' })).toHaveCount(0);
    await press(app, 'Finish');
    await expect(dialog(app)).toHaveCount(0);
    await expect(hint(app)).toHaveCount(0);

    // Opened again, the hints are back; Escape on one ends them the same way.
    await app.page.goto(`${app.core.url}/#/settings/about`);
    await app.page.getByRole('button', { name: 'Open it again' }).click();
    await press(app, 'Next: your code');
    await press(app, 'Show me where it is');
    await nextHint(app);
    await app.page.keyboard.press('Escape');
    await expect(hint(app)).toHaveCount(0);
    await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
    await press(app, 'Finish');
    await expect(dialog(app)).toHaveCount(0);

    // On Issues there is no setup left after the hints: skipping them ends the first run.
    await app.page.goto(`${app.core.url}/#/settings/about`);
    await app.page.getByRole('button', { name: 'Open it again' }).click();
    await toTracker(app);
    await press(app, 'Show me Issues');
    await hint(app).getByRole('button', { name: 'Skip the tour' }).click();
    await expect(hint(app)).toHaveCount(0);
    await expect(dialog(app)).toHaveCount(0);
    await app.page.reload();
    await expect(app.page.getByRole('textbox', { name: 'New task' })).toBeVisible();
    await expect(dialog(app)).toHaveCount(0);
  });

  test('FR-07 FR-08 the dialogs and the hints keep the keyboard, the arrows move the hints, Escape puts the first run aside, and all of it passes the accessibility rules', async ({
    app,
  }) => {
    await open(app);
    // A dialog starts at its heading. Going back from its first control lands on its last one,
    // not on what is behind it, and going on from the last one comes round to the first.
    await expect(dialog(app).getByRole('heading', { name: 'Connect your agents' })).toBeFocused();
    await dialog(app).getByRole('button', { name: 'Skip the setup' }).focus();
    await app.page.keyboard.press('Shift+Tab');
    await expect(dialog(app).getByRole('button', { name: 'Next: your code' })).toBeFocused();
    await app.page.keyboard.press('Tab');
    await expect(dialog(app).getByRole('button', { name: 'Skip the setup' })).toBeFocused();
    await readable(app, 'Agents', '.first-run');

    await press(app, 'Next: your code');
    await expect(dialog(app).getByRole('heading', { name: 'Connect your code' })).toBeFocused();
    await readable(app, 'Code', '.first-run');

    // A hint has the keyboard too: it starts on "Next", and Tab stays on its card.
    await press(app, 'Show me where it is');
    await expect(hint(app).getByRole('button', { name: 'Next' })).toBeFocused();
    await app.page.keyboard.press('Tab');
    await expect(hint(app).getByRole('button', { name: 'Skip the tour' })).toBeFocused();
    await app.page.keyboard.press('Shift+Tab');
    await expect(hint(app).getByRole('button', { name: 'Next' })).toBeFocused();
    await expect(hint(app).getByRole('img', { name: /^Hint 1 of \d$/ })).toBeVisible();
    await expect(app.page.locator('.tour-keys')).toContainText('→ next');
    await readable(app, 'A hint', '.tour-card');
    await app.page.keyboard.press('Enter');
    await expect(hint(app)).toContainText(/^.*2 of \d/);
    // The arrows go on and back, as the line at the foot of the window says.
    await app.page.keyboard.press('ArrowRight');
    await expect(hint(app)).toContainText(/3 of \d/);
    await app.page.keyboard.press('ArrowLeft');
    await expect(hint(app)).toContainText(/2 of \d/);
    await hint(app).getByRole('button', { name: 'Skip the tour' }).click();

    await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
    await readable(app, 'Tracker', '.first-run');

    await app.page.keyboard.press('Escape');
    await expect(dialog(app)).toHaveCount(0);
    await app.page.reload();
    await expect(app.page.getByRole('textbox', { name: 'New task' })).toBeVisible();
    await expect(dialog(app)).toHaveCount(0);
  });

  test('FR-13 the order and the counter: agents and code back to back, the hints on Home only after both, the tracker last; "Set up · N of 3" and the parts of the tour say where one is', async ({
    app,
  }) => {
    await open(app);
    const tasksItem = (where: ReturnType<typeof dialog>) =>
      parts(where).getByRole('listitem').filter({ hasText: 'Tasks' });
    await expect(dialog(app)).toContainText('Set up · 1 of 3');
    // The agents' dialog goes straight to the code's: no hints stand between the two.
    await press(app, 'Next: your code');
    await expect(hint(app)).toHaveCount(0);
    await expect(dialog(app).getByRole('heading', { name: 'Connect your code' })).toBeVisible();
    await expect(dialog(app)).toContainText('Set up · 2 of 3');
    await expect(tasksItem(dialog(app))).toHaveAttribute('aria-current', 'step');
    await press(app, 'Back');
    await expect(dialog(app)).toContainText('Set up · 1 of 3');
    await press(app, 'Next: your code');

    // Then the hints on Home, in the part called Tasks.
    await press(app, 'Show me where it is');
    await expect(hint(app)).toHaveAttribute('aria-label', /^Tasks: hint 1 of \d$/);
    await expect(tasksItem(hint(app))).toHaveAttribute('aria-current', 'step');
    for (let more = 0; more < 6 && (await hint(app).count()) > 0; more++) await nextHint(app);

    // The tracker comes last, and the parts before it are behind.
    await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
    await expect(dialog(app)).toContainText('Set up · 3 of 3');
    await expect(tasksItem(dialog(app))).toHaveClass(/done/);
    await expect(parts(dialog(app)).getByRole('listitem').filter({ hasText: 'Review' })).toHaveClass(/done/);
    await expect(parts(dialog(app)).getByRole('listitem').filter({ hasText: 'Issues' })).toHaveAttribute(
      'aria-current',
      'step',
    );
    // The tracker's dialog has no Back: the hints behind it are not played again from here.
    await expect(dialog(app).getByRole('button', { name: 'Back' })).toHaveCount(0);
  });

  test.describe('with an agent that takes its time', () => {
    test.use({ mockDelayMs: 500 });

    test('FR-14 the first hint lets the box be typed into, and pressing Start at the last hint on Home starts the task and moves the tour on to its review', async ({
      app,
      project,
    }) => {
      const shop = await project();
      await app.core.request('projects.add', { path: shop.dir });
      await open(app);
      await press(app, 'Next: your code');
      await press(app, 'Show me where it is');
      await expect(hint(app)).toContainText('Start a task here');
      await expect(hint(app)).toContainText('You can type in the box now; the hint waits.');

      await expect(hint(app).getByRole('button', { name: 'Next' })).toBeFocused();
      // The box can be used while the hint waits; the arrows typed there move the cursor, not the tour.
      const box = app.page.getByRole('textbox', { name: 'New task' });
      await box.click();
      await box.pressSequentially('Say hello');
      await app.page.keyboard.press('ArrowLeft');
      await expect(box).toBeFocused();
      await expect(hint(app)).toContainText('Start a task here');
      await box.fill('');

      // At the last hint the box stays usable around Start: pressing Start with nothing in it says so, and the hint stays.
      for (let more = 0; more < 5 && !(await hint(app).textContent())?.includes('Start it'); more++) {
        await nextHint(app);
      }
      await expect(hint(app)).toContainText('Start it');
      await app.page.locator('.new-task button[type="submit"]').click();
      await expect(app.page.locator('.new-task')).toContainText('Describe the task first.');
      await expect(hint(app)).toContainText('Start it');

      // Described and pressed, Start starts the task and opens it; the tour goes on to the review and waits.
      await box.fill('Say hello and tell me what you see');
      await app.page.locator('.new-task button[type="submit"]').click();
      await app.page.waitForURL(/#\/task\//);
      await expect(waiting(app)).toBeVisible();
      await expect(waiting(app)).toHaveAttribute('aria-label', /^Review: Waiting for Practice agent.s first turn$/);
      // It is the only card, and nothing is dimmed: the task is there to look at while its agent works.
      await expect(hint(app)).toHaveCount(1);
      await expect(app.page.locator('.tour-shade')).toHaveCount(0);
      const tasks = await app.core.request<{ title: string }[]>('tasks.list');
      expect(tasks.map((task) => task.title)).toEqual(['Say hello and tell me what you see']);
    });

    test('FR-15 the review waits for the first turn of the first task, then plays in that task: the conversation, the changes, the checks, a merge and the Projects bar', async ({
      app,
      project,
    }) => {
      const shop = await project();
      await app.core.request('projects.add', { path: shop.dir });
      await open(app);
      await press(app, 'Next: your code');
      await press(app, 'Show me where it is');
      await app.page.getByRole('textbox', { name: 'New task' }).fill('Say hello and tell me what you see');
      for (let more = 0; more < 5 && !(await hint(app).textContent())?.includes('Start it'); more++) {
        await nextHint(app);
      }
      await app.page.locator('.new-task button[type="submit"]').click();

      // While the agent works, the card says what it waits for, dims nothing and takes no keys.
      await expect(waiting(app)).toContainText(/Waiting for Practice agent.s first turn/);
      await expect(waiting(app)).toContainText('The review hints play here once its first turn is over');
      await expect(waiting(app).getByRole('button', { name: 'Skip the review' })).toBeVisible();
      await expect(app.page.locator('.tour-shade')).toHaveCount(0);
      await readable(app, 'The card that waits', '.tour-waiting');
      const message = app.page.getByRole('textbox', { name: /^Message/ });
      await message.click();
      await expect(message).toBeFocused();
      // The keys are the user's too: the search over everything opens, and Escape closes it, not the first run.
      await app.page.keyboard.press('ControlOrMeta+k');
      await expect(app.page.getByRole('dialog', { name: 'Search everything' })).toBeVisible();
      await app.page.keyboard.press('Escape');
      await expect(app.page.getByRole('dialog', { name: 'Search everything' })).toHaveCount(0);
      await expect(waiting(app)).toBeVisible();

      // The turn ends: the review plays in the task, starting at its conversation.
      await expect(hint(app)).toContainText('What the agent did, and asks', { timeout: 30_000 });
      await expect(waiting(app)).toHaveCount(0);
      await expect(hint(app)).toHaveAttribute('aria-label', 'Review: hint 1 of 5');
      await expect(hint(app)).toContainText(
        /This part waited for Practice agent.s first turn to end, \d+ seconds? after Start\./,
      );
      await expect(parts(hint(app)).getByRole('listitem').filter({ hasText: 'Tasks' })).toHaveClass(/done/);
      await app.page.waitForURL(/#\/task\/[^/]+\/changes$/);
      await expectRingAround(app, 'aside.agent-pane');
      await nextHint(app);
      await expect(hint(app)).toContainText('Read what it changed');
      await expectRingAround(app, 'section.center:visible');
      await nextHint(app);
      await expect(hint(app)).toContainText('Checks before a merge');
      await app.page.waitForURL(/#\/task\/[^/]+\/checks$/);
      await expectRingAround(app, '.checks-side');
      await nextHint(app);
      await expect(hint(app)).toContainText('From a commit to a merge');
      await app.page.waitForURL(/#\/task\/[^/]+\/changes$/);
      await expectRingAround(app, 'section.git:visible');
      await nextHint(app);
      await expect(hint(app)).toContainText('Every project and its tasks');
      await expect(hint(app)).toContainText(`The task in ${shop.name} waits for you: its mark says so.`);
      await expectRingAround(app, 'section.rail');
      await readable(app, 'A hint in the task', '.tour-card');

      // After the review comes the tracker, the last of the setup.
      await nextHint(app);
      await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
      await expect(dialog(app)).toContainText('Set up · 3 of 3');
    });

    test('FR-16 the review can be skipped while it waits: the tracker comes, and the task goes on by itself', async ({
      app,
      project,
    }) => {
      const shop = await project();
      await app.core.request('projects.add', { path: shop.dir });
      await open(app);
      await press(app, 'Next: your code');
      await press(app, 'Show me where it is');
      await app.page.getByRole('textbox', { name: 'New task' }).fill('Say hello and tell me what you see');
      for (let more = 0; more < 5 && !(await hint(app).textContent())?.includes('Start it'); more++) {
        await nextHint(app);
      }
      await app.page.locator('.new-task button[type="submit"]').click();
      await expect(waiting(app)).toBeVisible();
      await waiting(app).getByRole('button', { name: 'Skip the review' }).click();
      await expect(waiting(app)).toHaveCount(0);
      await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
      // The task was not stopped by it: its turn ends on its own, and no review comes in the middle of the setup.
      await expect
        .poll(async () => (await app.core.request<{ state: string }[]>('tasks.list'))[0]?.state, { timeout: 30_000 })
        .toBe('idle');
      await expect(hint(app)).toHaveCount(0);
      await expect(dialog(app).getByRole('heading', { name: 'Connect your tracker' })).toBeVisible();
    });
  });
});
