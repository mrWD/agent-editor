import { rmSync } from 'node:fs';
import path from 'node:path';
import { expect, pullTemplate, readIn, test, writeIn, type App, type Project } from './support/fixtures';
import { issueTask, openStarted, withPull } from './support/issueTasks';

const ISSUES = [
  { number: 12, title: 'Login allows unlimited attempts', body: 'Five a minute is enough.', labels: ['auth'] },
  { number: 13, title: 'Orders need pagination' },
];

/** The part of the Issues screen that belongs to one project. */
const sectionOf = (app: App, project: Project) =>
  app.page.locator('section', { has: app.page.getByRole('heading', { level: 2, name: project.name }) });

async function openIssues(app: App) {
  await app.page.goto(`${app.core.url}/#/issues`);
  await expect(app.page.getByRole('heading', { level: 1, name: 'Issues' })).toBeVisible();
}

test.describe('Issues', () => {
  test('N-01 N-12 the issues of a GitHub project are listed, and "Without a task" hides the ones in work', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    await app.addProject(shop.dir);
    await openIssues(app);

    await expect(app.page.getByText('GitHub is connected.')).toBeVisible();
    await expect(app.page.getByText('Synced just now.')).toBeVisible();
    const section = sectionOf(app, shop);
    await expect(section).toContainText(`GitHub ${shop.slug} · 2 open`);
    const rows = section.locator('.issue-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('#12Login allows unlimited attemptsauth');
    await expect(rows.nth(0)).toContainText('No oneNo task yet');
    await expect(rows.nth(1)).toContainText('#13Orders need pagination');
    // The key is a button that opens the issue at the right; pressed again, it closes it.
    const key = rows.nth(0).getByRole('button', { name: 'Open issue #12 at the right' });
    await expect(key).toHaveAttribute('aria-pressed', 'false');
    await key.click();
    await expect(key).toHaveAttribute('aria-pressed', 'true');
    const side = app.page.getByRole('complementary', { name: 'Issue #12' });
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    await key.click();
    await expect(side).toHaveCount(0);
    await expect(key).toHaveAttribute('aria-pressed', 'false');
    // It was the stand-in that was asked, with the project's own address.
    expect(app.core.calls('gh')).toContainEqual(expect.stringContaining(`issue list -R ${shop.slug} --state open`));

    // Start a task for one issue: the list stays on screen (#121), and the row leads to the task.
    await rows.nth(0).getByRole('button', { name: 'Start', exact: true }).click();
    await openStarted(app, rows.nth(0));
    await app.turnEnds();
    const taskId = app.taskId();
    await app.page.getByRole('link', { name: 'Issues', exact: true }).click();
    await expect(rows.nth(0)).toContainText('your turn');
    await expect(rows.nth(0).getByRole('link', { name: 'Open task' })).toHaveAttribute('href', `#/task/${taskId}/code`);
    await expect(rows.nth(0).getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);

    // A filter is pressed to narrow the list, and pressed again to show every open issue.
    const filter = app.page.getByRole('group', { name: 'Which issues to show' });
    const free = filter.getByRole('button', { name: /^Without a task/ });
    // It counts the issues of every list without a task: other projects of the core have some too.
    await expect(free).toHaveText(/^Without a task\s*\d+$/);
    await free.click();
    await expect(free).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('#13Orders need pagination');
    await free.click();
    await expect(free).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(2);
  });

  test('N-02 N-03 N-04 a task started from an issue has its title and text, and shows the issue', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const projectId = await app.addProject(shop.dir);
    await openIssues(app);
    const rows = sectionOf(app, shop).locator('.issue-row');
    await rows.filter({ hasText: '#12' }).getByRole('button', { name: 'Start', exact: true }).click();
    await openStarted(app, rows.filter({ hasText: '#12' }));
    await app.turnEnds();
    const taskId = app.taskId();
    const address = `https://github.com/${shop.slug}/issues/12`;

    // The task is named after the issue, and the agent got what the issue says.
    await expect(app.page.getByRole('heading', { level: 1, name: 'Login allows unlimited attempts' })).toBeVisible();
    await expect(app.messages.first()).toContainText('Login allows unlimited attempts');
    await expect(app.messages.first()).toContainText('Five a minute is enough.');
    await expect(app.messages.first()).toContainText(`This is issue #12 (${address}).`);
    // What the agent was sent is read from its thought, and a thought is shown only with every step.
    await app.allSteps();
    await expect(app.thoughts.first()).toContainText('Five a minute is enough.');

    // The issue stands next to the task's name, as a button that reads it here at the side (ID-10),
    // and on the task's card on Home, as a button that opens it at the right.
    const chip = app.page
      .locator('.subbar')
      .getByRole('button', { name: 'Read #12 here: Login allows unlimited attempts' });
    await expect(chip).toHaveText('#12');
    await app.goHome();
    const card = app
      .stageRow('Your turn', 'Login allows unlimited attempts')
      .filter({ has: app.page.locator(`a[href="#/task/${taskId}/code"]`) });
    await expect(card).toContainText(shop.name);
    await expect(card.getByRole('button', { name: 'Open issue #12 at the right' })).toHaveText('#12');

    // The same issue cannot be started twice. The screen offers no button; the core refuses as well.
    await expect(app.core.request('issues.start', { projectId, key: '#12', agentId: 'mock' })).rejects.toThrow(
      'A task for #12 is already open',
    );
  });

  test('one list is on show at a time when its tab is picked, and the choice is kept', async ({ app, project }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const notes = await project({ remote: 'github', issues: [{ number: 4, title: 'Notes lose their order' }] });
    await app.addProject(shop.dir);
    await app.addProject(notes.dir);
    await openIssues(app);
    const tabs = app.page.getByRole('group', { name: 'Which list to show' });
    // All of them at first: both projects are listed, one under the other.
    await expect(tabs.getByRole('button', { name: /^All open/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(sectionOf(app, shop).locator('.issue-row')).toHaveCount(2);
    await expect(sectionOf(app, notes).locator('.issue-row')).toHaveCount(1);

    // The tab of a project says how many issues it has, and leaves that project alone on show.
    const ofNotes = tabs.getByRole('button', { name: new RegExp(`^${notes.name} GitHub\\s*1$`) });
    await ofNotes.click();
    await expect(ofNotes).toHaveAttribute('aria-pressed', 'true');
    await expect(sectionOf(app, notes).locator('.issue-row')).toHaveText([/#4Notes lose their order/]);
    await expect(sectionOf(app, shop)).toHaveCount(0);

    // Kept: come back to, the screen is on the same list.
    await app.goHome();
    await openIssues(app);
    await expect(ofNotes).toHaveAttribute('aria-pressed', 'true');
    await expect(sectionOf(app, shop)).toHaveCount(0);
    await tabs.getByRole('button', { name: /^All open/ }).click();
    await expect(sectionOf(app, shop).locator('.issue-row')).toHaveCount(2);
  });

  test('N-18 N-19 the lists are searched by name, key and label, and put in the order picked; the order is kept', async ({
    app,
    project,
  }) => {
    const shop = await project({
      remote: 'github',
      issues: [
        ...ISSUES,
        { number: 7, title: 'billing page is slow', labels: ['perf'] },
        { number: 20, title: 'Add a limit of requests' },
      ],
    });
    await app.addProject(shop.dir);
    await openIssues(app);
    const section = sectionOf(app, shop);
    const rows = section.locator('.issue-row');
    const keys = rows.getByRole('button', { name: /^Open issue / });
    await expect(keys).toHaveText(['#12', '#13', '#7', '#20']);
    await expect(section).toContainText('· 4 open');

    // A word of the name, whatever its case; then a label; then a key.
    const search = app.page.getByRole('searchbox', { name: 'Search the issues' });
    await search.fill('PAGINATION');
    await expect(keys).toHaveText(['#13']);
    await expect(section).toContainText('· 1 of 4 open');
    await search.fill('perf');
    await expect(keys).toHaveText(['#7']);
    await search.fill('#12');
    await expect(keys).toHaveText(['#12']);
    // Every word has to be there, anywhere in the issue.
    await search.fill('login auth');
    await expect(keys).toHaveText(['#12']);
    await search.fill('login perf');
    await expect(rows).toHaveCount(0);
    await expect(section).toContainText('· 0 of 4 open');
    await expect(section).toContainText('Nothing here matches “login perf”.');
    // Escape empties the search.
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(keys).toHaveText(['#12', '#13', '#7', '#20']);
    await expect(section).toContainText('· 4 open');

    // The order: by name without minding capitals, by key with its number read as a number.
    const sort = app.page.getByRole('combobox', { name: 'Sort' });
    await expect(sort).toHaveValue('tracker');
    await sort.selectOption({ label: 'By name' });
    await expect(keys).toHaveText(['#20', '#7', '#12', '#13']);
    await sort.selectOption({ label: 'By key' });
    await expect(keys).toHaveText(['#7', '#12', '#13', '#20']);
    // What a search leaves is in the same order.
    await search.fill('limit');
    await expect(keys).toHaveText(['#12', '#20']);

    // Another screen and back: the search is as it was left. A reload: the order is kept, the search is not.
    await app.page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Home' }).click();
    await app.page.getByRole('link', { name: 'Issues', exact: true }).click();
    await expect(search).toHaveValue('limit');
    await expect(keys).toHaveText(['#12', '#20']);
    await app.page.reload();
    await expect(sort).toHaveValue('key');
    await expect(search).toHaveValue('');
    await expect(keys).toHaveText(['#7', '#12', '#13', '#20']);
    await sort.selectOption({ label: 'As the tracker lists them' });
    await expect(keys).toHaveText(['#12', '#13', '#7', '#20']);

    // In groups (#120): a GitHub issue has no project and no priority, so all are in one group.
    const group = app.page.getByRole('combobox', { name: 'Group' });
    await expect(group).toHaveValue('none');
    await group.selectOption({ label: 'By project' });
    await expect(rows.first()).toHaveAttribute('data-group', 'No project · 4');
    await group.selectOption({ label: 'By priority' });
    await expect(rows.first()).toHaveAttribute('data-group', 'No priority · 4');
    await expect(keys).toHaveText(['#12', '#13', '#7', '#20']);
    await app.page.reload();
    await expect(group).toHaveValue('priority');
    await group.selectOption({ label: 'No groups' });
    await expect(rows.first()).not.toHaveAttribute('data-group');
  });

  test('N-20 N-21 an issue that has a request open already: the task goes on with it, on its branch, when asked to', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const address = `https://github.com/${shop.slug}/pull/128`;
    // Somebody pushed work for issue 12 and opened a request for it. This folder no longer has the branch.
    const trunk = shop.git(['symbolic-ref', '--short', 'HEAD']);
    shop.git(['checkout', '-q', '-b', 'feat/six-attempts']);
    shop.write('notes.txt', 'six a minute\n');
    shop.git(['add', 'notes.txt']);
    shop.git(['commit', '-q', '-m', 'Allow six attempts']);
    shop.git(['push', '-q', 'origin', 'feat/six-attempts']);
    shop.git(['checkout', '-q', trunk]);
    shop.git(['branch', '-q', '-D', 'feat/six-attempts']);
    shop.setIssueWhole(12, { number: 12, closedByPullRequestsReferences: [{ number: 128, url: address }] });
    shop.setPullWhole(128, {
      number: 128,
      title: 'Allow six attempts',
      url: address,
      state: 'OPEN',
      isDraft: true,
      headRefName: 'feat/six-attempts',
      baseRefName: trunk,
      isCrossRepository: false,
    });
    shop.setPullOf('feat/six-attempts', 128, pullTemplate({ checks: 'passed' }));
    await app.addProject(shop.dir);
    await openIssues(app);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#12' });

    // Before the task starts, the request is found and the user is asked which way to go.
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    const ask = app.page.getByRole('dialog', { name: '#12 has work under way' });
    await expect(ask).toContainText('A request for it is open in this repository.');
    await expect(ask).toContainText('Allow six attempts');
    await expect(ask).toContainText(`Draft · feat/six-attempts into ${trunk}`);
    await expect(ask.getByRole('link', { name: 'PR #128' })).toHaveAttribute('href', address);
    await expect(ask.getByRole('button', { name: 'Start on a new branch' })).toBeVisible();
    // Escape leaves everything as it was: no task was made.
    await app.page.keyboard.press('Escape');
    await expect(ask).toHaveCount(0);
    await expect(row).toContainText('No task yet');

    // Asked to go on, the task works on the branch of the request, with what was pushed there.
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    await ask.getByRole('button', { name: 'Go on with PR #128' }).click();
    await openStarted(app, row);
    await app.turnEnds();
    const task = await app.core.task(app.taskId());
    expect(task.branch).toBe('feat/six-attempts');
    expect(readIn(task.cwd, 'notes.txt')).toBe('six a minute\n');
    expect(shop.git(['branch', '--list', 'task/*'])).toBe('');
    await expect(app.page.locator('.subbar')).toContainText('feat/six-attempts');
    await expect(app.messages.first()).toContainText(
      `The work on this goes on in PR #128 (${address}), on its branch \`feat/six-attempts\``,
    );
    // The request is the task's from its first moment: Changes names its third part after it.
    await app.showView('Changes');
    await expect(app.changesTab('PR #128')).toBeVisible();
  });

  test('N-22 N-23 a task on a branch of its own sees the request its issue has, reads it, and goes over to it', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const address = `https://github.com/${shop.slug}/pull/128`;
    const trunk = shop.git(['symbolic-ref', '--short', 'HEAD']);
    shop.git(['checkout', '-q', '-b', 'feat/six-attempts']);
    shop.write('notes.txt', 'six a minute\n');
    shop.git(['add', 'notes.txt']);
    shop.git(['commit', '-q', '-m', 'Allow six attempts']);
    shop.git(['push', '-q', 'origin', 'feat/six-attempts']);
    shop.git(['checkout', '-q', trunk]);
    shop.git(['branch', '-q', '-D', 'feat/six-attempts']);
    shop.setIssueWhole(12, { number: 12, closedByPullRequestsReferences: [{ number: 128, url: address }] });
    shop.setPullWhole(128, {
      number: 128,
      title: 'Allow six attempts',
      body: 'Closes #12.',
      url: address,
      state: 'OPEN',
      isDraft: false,
      author: { login: 'ann' },
      createdAt: '2026-11-10T08:00:00Z',
      updatedAt: '2026-11-12T19:05:30Z',
      headRefName: 'feat/six-attempts',
      baseRefName: trunk,
      isCrossRepository: false,
      comments: [],
    });
    shop.setPullOf('feat/six-attempts', 128, pullTemplate({ checks: 'passed' }));
    await app.addProject(shop.dir);
    await openIssues(app);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#12' });

    // The task is started on a branch of its own, though the issue has a request.
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    await app.page.getByRole('dialog').getByRole('button', { name: 'Start on a new branch' }).click();
    await openStarted(app, row);
    await app.turnEnds();
    const taskId = app.taskId();
    const before = await app.core.task(taskId);
    expect(before.branch).toMatch(/^task\//);

    // In the list the row of the task has the issue's request, to read in the issue's story: nothing of the
    // task's own to show yet.
    await app.page.getByRole('link', { name: 'Issues', exact: true }).click();
    await row.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    const side = app.page.getByRole('complementary', { name: 'Issue #12 and its pull request #128' });
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    const stands = side.getByRole('region', { name: 'Where it stands' });
    await expect(stands).toContainText('Allow six attempts');
    // A request no task is on has what it says and what was written under it; whether it can merge, its
    // changes and its jobs are the host's to show.
    await expect(stands).toContainText('No task here is on its branch: whether it can merge is said on GitHub.');
    await expect(stands.getByRole('group', { name: 'Before it can merge' })).toHaveCount(0);
    await expect(stands.getByRole('button', { name: /^(Description|Comments|Jobs)/ })).toHaveText([
      'Description',
      'Comments 0',
    ]);
    await app.page.keyboard.press('Escape');
    await expect(side).toHaveCount(0);

    // In the task's Changes the same request is said, with the way to read it and the way to go over to it.
    await row.getByRole('link', { name: 'Open task' }).click();
    await app.showView('Changes');
    await app.showChanges('Pushed');
    const other = app.request.getByRole('group', { name: 'PR #128 of the issue' });
    await expect(other).toContainText('#12 has PR #128 open already: Allow six attempts');
    await expect(other).toContainText(`feat/six-attempts into ${trunk}`);
    // While a file is not committed the task does not go over, and the card says why.
    writeIn(before.cwd, 'draft.txt', 'not yet\n');
    await other.getByRole('button', { name: 'Go on with PR #128' }).click();
    await expect(app.request.getByRole('alert')).toContainText('1 file is not committed in this task');
    rmSync(path.join(before.cwd, 'draft.txt'));

    // With nothing to lose it goes over: the request is the task's own, on the branch that was pushed.
    await other.getByRole('button', { name: 'Go on with PR #128' }).click();
    await expect(app.request).toContainText('Number 128 · open');
    await expect(other).toHaveCount(0);
    await expect(app.page.locator('.subbar')).toContainText('feat/six-attempts');
    await expect(app.changesTab('PR #128')).toBeVisible();
    const after = await app.core.task(taskId);
    expect(after.branch).toBe('feat/six-attempts');
    expect(readIn(after.cwd, 'notes.txt')).toBe('six a minute\n');
    expect(shop.git(['branch', '--list', 'task/*'])).toBe('');
    await expect(app.conversation).toContainText('This task went over to the branch feat/six-attempts of request 128');
  });

  test('N-24 a task without a request has "Create PR" in its row: it leads to where the request is opened', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setPullTemplate(pullTemplate({ checks: 'passed' }));
    await app.addProject(shop.dir);
    await openIssues(app);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#13' });
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    await openStarted(app, row);
    await app.turnEnds();
    const task = await app.core.task(app.taskId());

    // With nothing committed, the way leads to the request's place, which says what is missing.
    await app.page.getByRole('link', { name: 'Issues', exact: true }).click();
    await row.getByRole('link', { name: 'Create PR' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/changes$/);
    await expect(app.changesTab('Pushed')).toHaveAttribute('aria-pressed', 'true');
    await expect(app.request).toContainText('Nothing is committed on this branch yet');

    // With a commit, the same press opens the form of the request, filled in.
    writeIn(task.cwd, 'notes.txt', 'fifty a page\n');
    await app.showChanges('Not committed');
    await app.commit('Pages of fifty');
    await app.page.getByRole('link', { name: 'Issues', exact: true }).click();
    await row.getByRole('link', { name: 'Create PR' }).click();
    await expect(app.request.getByRole('textbox', { name: 'Title' })).toHaveValue('Pages of fifty');
    await app.request.getByRole('button', { name: 'Push and open the pull request' }).click();
    await expect(app.request).toContainText('Number 128 · open');
    // The row now has the task's own request, and nothing to create.
    await app.page.getByRole('link', { name: 'Issues', exact: true }).click();
    await expect(row.getByRole('button', { name: 'Open pull request #128 at the right' })).toBeVisible();
    await expect(row.getByRole('link', { name: 'Create PR' })).toHaveCount(0);
  });

  test('N-06 N-07 a project without a known host has no tracker; a Linear team without a key says what is missing', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    await openIssues(app);
    const section = sectionOf(app, shop);
    await expect(section).toContainText('No tracker: its remote is not on GitHub or GitLab, and no Linear team is set');
    await expect(section).toContainText('Nothing to list.');
    // Linear says how to connect it where it is: a link that opens Linear's page of keys, and a box for the key.
    const linear = app.page.getByRole('region', { name: 'Linear' });
    await expect(linear).toHaveCount(0);
    await app.page.getByRole('button', { name: 'Show how to connect Linear' }).click();
    await expect(linear).toContainText('Connect Linear to see the issues assigned to you.');
    await expect(linear.getByRole('link', { name: 'Open Linear' })).toHaveAttribute(
      'href',
      'https://linear.app/settings/account/security',
    );
    await expect(linear.getByRole('link', { name: 'Open Linear' })).toHaveAttribute('target', '_blank');
    await expect(linear.getByLabel('Linear API key')).toBeVisible();
    await expect(app.page.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled();
    // Without a key there is no list of one's own Linear issues.
    await expect(app.page.getByRole('region', { name: 'Assigned to you in Linear' })).toHaveCount(0);

    await section.getByRole('button', { name: 'Use a Linear team' }).click();
    const team = section.getByRole('textbox', { name: `Linear team key for ${shop.name}` });
    await team.fill('app');
    await section.getByRole('button', { name: 'Save' }).click();
    await expect(section).toContainText('Linear team APP · 0 open');
    await expect(section).toContainText('Linear is not connected yet. Paste a key above.');

    // Without a team key the project goes back to its code host.
    await section.getByRole('button', { name: 'Change the Linear team' }).click();
    await team.fill('');
    await section.getByRole('button', { name: 'Use the code host' }).click();
    await expect(section).toContainText('No tracker');
    await expect(section.getByRole('button', { name: 'Use a Linear team' })).toBeVisible();
  });
});

test.describe('Issues as a list and as a board, with the issue and the request at the right', () => {
  test.use({ freshCore: true });

  const THREE = [...ISSUES, { number: 14, title: 'Password policy cannot be edited', labels: ['security'] }];

  /** A project of three issues: #12 in work with pull request 128, #13 in work without one, #14 nobody's. */
  async function threeIssues(app: App, project: (options: object) => Promise<Project>) {
    const shop = await project({ remote: 'github', issues: THREE });
    const projectId = await app.addProject(shop.dir);
    const withRequest = await issueTask(app, projectId, '#12');
    withPull(shop, withRequest, 128, pullTemplate({ checks: 'passed' }));
    const inWork = await issueTask(app, projectId, '#13');
    await openIssues(app);
    return { shop, withRequest, inWork };
  }

  test('N-25 the list or the board: no task yet, in work, has a request; the choice is kept', async ({
    app,
    project,
  }) => {
    const { shop, withRequest } = await threeIssues(app, project);
    const shownAs = app.page.getByRole('group', { name: 'Show the issues as' });
    await expect(shownAs.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
    await expect(sectionOf(app, shop).locator('.issue-row')).toHaveCount(3);
    await expect(app.page.locator('.issues-sum')).toHaveText('All open · 3 issues · 2 have a task');

    await shownAs.getByRole('button', { name: 'Board' }).click();
    await expect(app.page.locator('.issues-col-title')).toHaveText(['No task yet 1', 'In work 1', 'Has a request 1']);
    const free = app.stage('No task yet');
    await expect(free).toContainText('Password policy cannot be edited');
    await expect(free.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    await expect(app.stage('In work').getByRole('article', { name: 'Orders need pagination' })).toContainText(
      'your turn',
    );
    const requested = app.stage('Has a request').getByRole('article', { name: 'Login allows unlimited attempts' });
    await expect(requested.getByRole('button', { name: 'Open issue #12 at the right' })).toHaveText('Issue#12');
    await expect(requested.getByRole('button', { name: 'Open pull request #128 at the right' })).toHaveText('PR #128');
    await expect(requested.getByRole('link', { name: 'Open task' })).toHaveAttribute(
      'href',
      `#/task/${withRequest.id}/code`,
    );

    // Kept across a reload; the list is one press away.
    await app.page.reload();
    await expect(shownAs.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true');
    await shownAs.getByRole('button', { name: 'List' }).click();
    await expect(sectionOf(app, shop).locator('.issue-row')).toHaveCount(3);
  });

  test('N-26 an issue and its request open as one story at the right, and the sources fold to a rail meanwhile', async ({
    app,
    project,
  }) => {
    const { shop } = await threeIssues(app, project);
    const rows = sectionOf(app, shop).locator('.issue-row');
    const row = rows.filter({ hasText: '#12' });
    const story = app.page.getByRole('complementary', { name: /^Issue #/ });
    const sources = app.page.getByRole('complementary', { name: 'Sources and filters' });
    const rail = app.page.getByRole('navigation', { name: 'Sources, folded' });
    // Every row has the button of its issue; the one whose task has a request, a button for that too.
    await expect(rows.getByRole('button', { name: /^Open issue / })).toHaveText(['#12', '#13', '#14']);
    await expect(rows.getByRole('button', { name: /^Open pull request / })).toHaveText(['PR #128']);
    await expect(sources).toBeVisible();

    await row.getByRole('button', { name: 'Open issue #12 at the right' }).click();
    await expect(story).toHaveAccessibleName('Issue #12 and its pull request #128');
    await expect(story.getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    await expect(row.getByRole('button', { name: 'Open issue #12 at the right' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // The sources are a rail of their own meanwhile; "Unfold" brings them back.
    await expect(sources).toHaveCount(0);
    await expect(rail.getByRole('button', { name: /^All open/ })).toHaveAttribute('aria-pressed', 'true');
    // Beside one panel every row is two lines at most: its presses stand on one line.
    for (const one of await rows.all()) expect((await one.boundingBox())!.height).toBeLessThan(80);
    await app.page.getByRole('button', { name: 'Unfold', exact: true }).click();
    await expect(sources).toBeVisible();

    // Another issue takes the place of the open one; the same key again closes it.
    await rows.filter({ hasText: '#14' }).getByRole('button', { name: 'Open issue #14 at the right' }).click();
    await expect(story).toHaveAccessibleName('Issue #14');
    await expect(story.getByRole('heading', { level: 2 })).toHaveText('Password policy cannot be edited');
    await expect(row.getByRole('button', { name: 'Open issue #12 at the right' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await rows.filter({ hasText: '#14' }).getByRole('button', { name: 'Open issue #14 at the right' }).click();
    await expect(story).toHaveCount(0);
    await expect(sources).toBeVisible();

    // On the board the cards have the same buttons, and the column of issues without a task folds while it is open.
    await app.page.getByRole('group', { name: 'Show the issues as' }).getByRole('button', { name: 'Board' }).click();
    const card = app.stage('Has a request').getByRole('article', { name: 'Login allows unlimited attempts' });
    await card.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    await expect(story).toHaveAccessibleName('Issue #12 and its pull request #128');
    await expect(story.getByRole('button', { name: 'Pull request #128' })).toHaveAttribute('aria-current', 'true');
    await app.page.getByRole('button', { name: 'Unfold No task yet: 1 issue' }).click();
    await expect(app.stage('No task yet')).toContainText('Password policy cannot be edited');
    await story.getByRole('button', { name: 'Close Esc' }).click();
    await expect(story).toHaveCount(0);
  });

  test('N-27 "Has a request" leaves the issues whose task has a request', async ({ app, project }) => {
    const { shop } = await threeIssues(app, project);
    const rows = sectionOf(app, shop).locator('.issue-row');
    const filter = app.page.getByRole('group', { name: 'Which issues to show' });
    const requested = filter.getByRole('button', { name: /^Has a request/ });
    await expect(requested).toHaveText(/Has a request\s*1$/);
    await requested.click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('Login allows unlimited attempts');
    // One filter at a time: "Without a task" takes its place.
    await filter.getByRole('button', { name: /^Without a task/ }).click();
    await expect(requested).toHaveAttribute('aria-pressed', 'false');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('Password policy cannot be edited');
    await filter.getByRole('button', { name: /^Without a task/ }).click();
    await expect(rows).toHaveCount(3);
  });
});
