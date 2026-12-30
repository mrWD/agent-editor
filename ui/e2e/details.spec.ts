import {
  expect,
  pullTemplate,
  test,
  unique,
  writeIn,
  DEMO_FILE,
  DEMO_TEXT,
  type App,
  type Project,
} from './support/fixtures';
import { openStarted } from './support/issueTasks';

const ISSUES = [
  { number: 12, title: 'Login allows unlimited attempts', body: 'Five a minute is enough.', labels: ['auth'] },
  { number: 13, title: 'Orders need pagination' },
];

/** The smallest PNG there is: one transparent pixel. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** Issue 12 as GitHub gives it whole: a description with two pictures and something that would run, and two comments. */
const whole = (slug: string) => ({
  number: 12,
  title: 'Login allows unlimited attempts',
  body: [
    'Five a minute is **enough**.',
    '',
    `![the form](https://github.com/user-attachments/assets/form-1)`,
    '',
    '<img width="900" src="https://tracker.example.com/pixel.png" onerror="window.hacked = 1">',
    '<script>window.hacked = 2</script>',
  ].join('\n'),
  state: 'OPEN',
  author: { login: 'ann' },
  assignees: [{ login: 'bob' }],
  labels: [{ name: 'auth' }, { name: 'security' }],
  createdAt: '2026-11-10T08:00:00Z',
  updatedAt: '2026-11-12T19:05:30Z',
  url: `https://github.com/${slug}/issues/12`,
  comments: [
    { author: { login: 'bob' }, body: 'Seen it on staging too.', createdAt: '2026-11-11T10:00:00Z' },
    { author: { login: 'ann' }, body: 'Then let us do it this week.', createdAt: '2026-11-12T10:00:00Z' },
  ],
});

const sectionOf = (app: App, project: Project) =>
  app.page.locator('section', { has: app.page.getByRole('heading', { level: 2, name: project.name }) });
const panel = (app: App) => app.page.getByRole('complementary', { name: /^Details of issue / });
const requestPanel = (app: App) => app.page.getByRole('complementary', { name: /^Details of request / });

test.describe('An issue and a request in full', () => {
  test('ID-01 ID-02 ID-03 the title of an issue opens it at the side: the description, the people, the comments and the pictures', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setIssueWhole(12, whole(shop.slug!));
    await app.addProject(shop.dir);
    // The core is asked for each picture; the one GitHub keeps is given here, as the core would give it.
    const asked: string[] = [];
    await app.page.route('**/api/tracker/picture**', (route) => {
      const src = new URL(route.request().url()).searchParams.get('src') ?? '';
      asked.push(src);
      if (src.includes('user-attachments')) return route.fulfill({ contentType: 'image/png', body: PIXEL });
      return route.continue();
    });
    await app.page.goto(`${app.core.url}/#/issues`);
    const rows = sectionOf(app, shop).locator('.issue-row');
    await expect(rows).toHaveCount(2);
    await expect(panel(app)).toHaveCount(0);

    await rows.filter({ hasText: '#12' }).getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    const side = panel(app);
    await expect(side).toHaveAccessibleName('Details of issue #12');
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    // The head says what it is and opens it in the tracker; under the title, how it stands and who has it.
    await expect(side.locator('.detail-head')).toContainText('Issue#12');
    await expect(side.getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute(
      'href',
      `https://github.com/${shop.slug}/issues/12`,
    );
    await expect(side.locator('.detail-from')).toHaveText(`ann opened it · assigned to bob · ${shop.name}`);
    const standing = side.getByRole('region', { name: 'Where it stands' });
    await expect(standing.locator('.detail-chip')).toHaveText('open');
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('No task yet');
    // The one press there is: a task, with where it starts and who with, and the way to pick another agent.
    await expect(standing.getByRole('button', { name: 'Start a task' })).toBeVisible();
    await expect(standing).toContainText(`Starts in ${shop.name} with`);
    await expect(side.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await expect(side.locator('.detail-labels .tag')).toHaveText(['auth', 'security']);

    // The description is shown as it is meant, and what would run in it is not there and did not run.
    const text = side.getByRole('region', { name: 'Description' });
    await expect(text.locator('strong')).toHaveText('enough');
    await expect(text.locator('script')).toHaveCount(0);
    expect(await app.page.evaluate(() => (window as unknown as { hacked?: number }).hacked)).toBeUndefined();

    // A picture the tracker keeps is asked of the core, never of the address the text names.
    const shot = text.getByRole('img', { name: 'the form' });
    await expect(shot).toBeVisible();
    await expect(shot).toHaveAttribute(
      'src',
      /^\/api\/tracker\/picture\?project=[^&]+&src=https%3A%2F%2Fgithub\.com%2Fuser-attachments/,
    );
    // One kept anywhere else is refused by the core: a line says so and links to where it is.
    const lost = text.locator('.md-lost');
    await expect(lost).toHaveText('Picture not shown: https://tracker.example.com/pixel.png');
    await expect(lost).toHaveAttribute('href', 'https://tracker.example.com/pixel.png');
    await expect(text.getByRole('img')).toHaveCount(1);
    expect(asked.sort()).toEqual([
      'https://github.com/user-attachments/assets/form-1',
      'https://tracker.example.com/pixel.png',
    ]);

    // What was written under it, oldest first, on a tab of its own.
    await side.getByRole('tab', { name: 'Comments 2' }).click();
    const notes = side.getByRole('region', { name: 'Comments' });
    await expect(notes.getByRole('heading')).toHaveText('2 comments');
    await expect(notes.getByRole('article')).toHaveText([
      /^B\s*bob[\s\S]*Seen it on staging too\.\s*$/,
      /^A\s*ann[\s\S]*Then let us do it this week\.\s*$/,
    ]);
    // Nothing is written from here: the answer is given where the issue lives.
    await expect(notes.getByRole('link', { name: 'Reply in GitHub' })).toHaveAttribute(
      'href',
      `https://github.com/${shop.slug}/issues/12`,
    );

    // The list stays where it is: another issue opens in the same panel. One the tracker cannot give says so.
    await rows.filter({ hasText: '#13' }).getByRole('button', { name: 'Orders need pagination' }).click();
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Orders need pagination');
    await expect(side.getByRole('alert')).toContainText('Could not resolve to an Issue with the number of 13');
    await expect(side.getByRole('region', { name: 'Comments' })).toHaveCount(0);

    // Come back to, the first is there at once from what was read before, on what it says; Escape closes the panel.
    await rows.filter({ hasText: '#12' }).getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    await expect(side.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await side.getByRole('tab', { name: 'Comments 2' }).click();
    await expect(notes.getByRole('article')).toHaveCount(2);
    await app.page.keyboard.press('Escape');
    await expect(side).toHaveCount(0);
  });

  test('ID-10 in the editor of a task its issue is read at the side: the key in the head opens it, on any view', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setIssueWhole(12, whole(shop.slug!));
    await app.addProject(shop.dir);
    await app.page.goto(`${app.core.url}/#/issues`);
    const rows = sectionOf(app, shop).locator('.issue-row');
    await rows.filter({ hasText: '#12' }).getByRole('button', { name: 'Start', exact: true }).click();
    await openStarted(app, rows.filter({ hasText: '#12' }));
    await app.turnEnds();

    // The key of the issue in the head of the task is a button, and nothing is open until it is pressed.
    const chip = app.page
      .locator('.subbar')
      .getByRole('button', { name: 'Read #12 here: Login allows unlimited attempts' });
    await expect(chip).toHaveAttribute('aria-expanded', 'false');
    await expect(panel(app)).toHaveCount(0);
    await chip.click();
    const side = panel(app);
    await expect(side).toHaveAccessibleName('Details of issue #12');
    await expect(chip).toHaveAttribute('aria-expanded', 'true');
    // The same as on Issues: the description, the people, what was written under it. The way to the tracker is here.
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    await expect(side.getByRole('region', { name: 'Description' })).toContainText('Five a minute is enough.');
    await side.getByRole('tab', { name: 'Comments 2' }).click();
    await expect(side.getByRole('region', { name: 'Comments' }).getByRole('article')).toHaveCount(2);
    await expect(side.getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute(
      'href',
      `https://github.com/${shop.slug}/issues/12`,
    );

    // It stays while the views of the task change; Escape closes it, and so does the key.
    await app.showView('Changes');
    await expect(side).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(side).toHaveCount(0);
    await chip.click();
    await expect(side).toBeVisible();
    await chip.click();
    await expect(side).toHaveCount(0);
    await expect(chip).toHaveAttribute('aria-expanded', 'false');
  });

  test('ID-09 with a panel open the page does not scroll as a whole, and a long name is one line that does not widen the list', async ({
    app,
    project,
  }) => {
    // A name as an error tracker gives it: an address with nowhere to break.
    const long = `Request failed at https://api.example.test/${'segment_'.repeat(30)}end`;
    const shop = await project({ remote: 'github', issues: [ISSUES[0], { number: 14, title: long }] });
    shop.setIssueWhole(12, whole(shop.slug!));
    await app.addProject(shop.dir);
    // A window so low that the list is longer than it: the fields at its end are far below.
    await app.page.setViewportSize({ width: 1000, height: 420 });
    await app.page.goto(`${app.core.url}/#/issues`);
    const rows = sectionOf(app, shop).locator('.issue-row');
    await expect(rows).toHaveCount(2);
    await rows.filter({ hasText: '#12' }).getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    await expect(panel(app)).toHaveAccessibleName('Details of issue #12');

    const beyond = await app.page.evaluate(() => {
      const whole = document.scrollingElement!;
      const list = document.querySelector('main.page')!;
      return {
        pageDown: whole.scrollHeight - whole.clientHeight,
        pageAcross: whole.scrollWidth - whole.clientWidth,
        listAcross: list.scrollWidth - list.clientWidth,
        listScrollsByItself: list.scrollHeight > list.clientHeight,
      };
    });
    expect(beyond).toEqual({ pageDown: 0, pageAcross: 0, listAcross: 0, listScrollsByItself: true });

    // The long name itself is one line, cut short where the row ends; the whole of it is in its title.
    const name = rows.filter({ hasText: '#14' }).locator('.name');
    const drawn = await name.evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      cut: el.scrollWidth > el.clientWidth,
      title: el.getAttribute('title') ?? '',
    }));
    expect(drawn.height).toBeLessThan(30);
    expect(drawn.cut).toBe(true);
    expect(drawn.title).toContain(long);
  });

  test('ID-04 a task is started from the panel, and the panel of an issue in work leads to its task', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setIssueWhole(12, whole(shop.slug!));
    await app.addProject(shop.dir);
    await app.page.goto(`${app.core.url}/#/issues`);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#12' });
    await row.getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    await panel(app).getByRole('button', { name: 'Start a task' }).click();
    // The panel stays open and leads to the task at once (#121).
    await expect(panel(app).getByRole('button', { name: 'Start a task' })).toHaveCount(0);
    await openStarted(app, panel(app));
    await app.turnEnds();
    const taskId = app.taskId();

    await app.page.goto(`${app.core.url}/#/issues`);
    await row.getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    await expect(panel(app).getByRole('link', { name: 'Open task' })).toHaveAttribute('href', `#/task/${taskId}/code`);
    await expect(panel(app).getByRole('button', { name: 'Start a task' })).toHaveCount(0);
  });

  test('ID-13 an issue in work is started over from its panel: the old task lets go of it, and a new one begins', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const projectId = await app.addProject(shop.dir);
    const old = await app.core.request<{ id: string }>('issues.start', { projectId, key: '#12', agentId: 'mock' });
    await app.page.goto(`${app.core.url}/#/issues`);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#12' });
    await row.getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    await expect(panel(app).getByRole('link', { name: 'Open task' })).toHaveAttribute('href', `#/task/${old.id}/code`);

    // "Only let go" keeps the old task (unticked: it is not archived), and the issue has no task.
    await panel(app).getByRole('button', { name: 'More', exact: true }).click();
    await app.page.getByRole('menuitem', { name: 'Start over…' }).click();
    const ask = app.page.getByRole('dialog', { name: 'Start #12 over' });
    await expect(ask).toContainText('its conversation, its folder and its branch');
    await ask.getByRole('checkbox', { name: /Archive the old task/ }).uncheck();
    await ask.getByRole('button', { name: 'Only let go' }).click();
    await expect(ask).toHaveCount(0);
    await expect(row).toContainText('No task yet');
    await expect(panel(app).getByRole('button', { name: 'Start a task' })).toBeVisible();
    const kept = await app.core.task(old.id);
    expect(kept.issue).toBeNull();

    // Started anew, then over once more with a new task at once: the one before is archived.
    await panel(app).getByRole('button', { name: 'Start a task' }).click();
    const second = panel(app).getByRole('link', { name: 'Open task' });
    await expect(second).not.toHaveAttribute('href', `#/task/${old.id}/code`);
    const secondId = /#\/task\/([^/]+)/.exec((await second.getAttribute('href'))!)![1]!;
    await panel(app).getByRole('button', { name: 'More', exact: true }).click();
    await app.page.getByRole('menuitem', { name: 'Start over…' }).click();
    await expect(ask.getByRole('checkbox', { name: /Archive the old task/ })).toBeChecked();
    await ask.getByRole('button', { name: 'Start a new task' }).click();
    const third = panel(app).getByRole('link', { name: 'Open task' });
    await expect(third).toBeVisible();
    await expect(third).not.toHaveAttribute('href', `#/task/${secondId}/code`);
    await expect(third).not.toHaveAttribute('href', `#/task/${old.id}/code`);
    const ids = (await app.core.request<{ id: string }[]>('tasks.list', {})).map((task) => task.id);
    expect(ids).toContain(old.id);
    expect(ids).not.toContain(secondId);
  });

  test('a panel that is open while a task is started on its issue leads to that task and offers no second one', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const projectId = await app.addProject(shop.dir);
    await app.page.goto(`${app.core.url}/#/issues`);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#13' });
    await row.getByRole('button', { name: 'Orders need pagination' }).click();
    await expect(panel(app).getByRole('button', { name: 'Start a task' })).toBeVisible();

    // The task is started from somewhere else: the list hears of it, and so does the panel opened before.
    const task = await app.core.request<{ id: string }>('issues.start', { projectId, key: '#13', agentId: 'mock' });
    await expect(row.getByRole('link', { name: 'Open task' })).toBeVisible();
    await expect(panel(app).getByRole('link', { name: 'Open task' })).toHaveAttribute('href', `#/task/${task.id}/code`);
    await expect(panel(app).getByRole('button', { name: 'Start a task' })).toHaveCount(0);
  });

  test('ID-05 "Details" on the card of a pull request opens it whole, with what the reviewers said of it', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github' });
    shop.setPullTemplate(pullTemplate({ checks: 'passed' }));
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const task = await app.core.task(taskId);
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await app.showView('Changes');
    await app.git.getByRole('radio', { name: 'Push and open a pull request' }).check();
    await app.git.getByLabel('Commit message').fill('Allow six attempts');
    await app.git.getByRole('button', { name: /^Commit \d+ files?/ }).click();
    await expect(app.request.getByRole('link', { name: 'Open on GitHub' })).toBeVisible();
    shop.setPullWhole(128, {
      number: 128,
      title: 'Allow six attempts',
      body: 'Closes #12.\n\n- [x] tested by hand',
      state: 'OPEN',
      isDraft: true,
      author: { login: 'ann' },
      assignees: [],
      reviewRequests: [{ login: 'cy' }],
      labels: [{ name: 'auth' }],
      createdAt: '2026-11-10T08:00:00Z',
      updatedAt: '2026-11-12T19:05:30Z',
      url: `https://github.com/${shop.slug}/pull/128`,
      baseRefName: 'main',
      headRefName: task.branch,
      comments: [{ author: { login: 'ann' }, body: 'Ready for a look.', createdAt: '2026-11-11T10:00:00Z' }],
      reviews: [
        {
          author: { login: 'cy' },
          state: 'CHANGES_REQUESTED',
          body: 'Six is too many.',
          submittedAt: '2026-11-12T09:00:00Z',
        },
      ],
    });

    await app.request.getByRole('button', { name: 'Details', exact: true }).click();
    const side = requestPanel(app);
    await expect(side).toHaveAccessibleName('Details of request #128');
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Allow six attempts');
    // The head of the panel says what it is, and opens the request where it lives.
    await expect(side.locator('.detail-head')).toContainText('Pull request#128');
    await expect(side.getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute(
      'href',
      `https://github.com/${shop.slug}/pull/128`,
    );
    // Under the title, the task it comes from; then how it stands, as GitHub and this computer say, line by line.
    await expect(side.locator('.detail-from')).toContainText(`From the task ${task.title}`);
    const standing = side.getByRole('region', { name: 'Where it stands' });
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('Ready to merge');
    await expect(standing.locator('.detail-chip')).toHaveText('Ready');
    // Nothing is left before the merge, so its lines are folded into a row until they are asked for.
    await expect(standing.locator('.gate')).toHaveCount(0);
    const fold = standing.getByRole('button', { name: /^Before it can merge/ });
    await expect(fold).toContainText('All clear');
    await fold.click();
    await expect(standing.locator('.gate')).toHaveText([
      /^✓\s*Pipeline\s*1 passed$/,
      /^✓\s*Review\s*Not required$/,
      /^✓\s*Conflicts\s*None$/,
    ]);
    await fold.click();
    await expect(standing.locator('.gate')).toHaveCount(0);
    // It merges in Changes, and somebody else opened it: the user may approve it from here.
    await expect(standing.getByRole('link', { name: 'Merge in Changes' })).toBeVisible();
    await expect(standing.getByRole('button', { name: 'Approve' })).toBeVisible();

    // Four parts, a tab each, with what is in them counted. The first is what the request says.
    const tabs = side.getByRole('tablist', { name: 'Parts of the request' });
    await expect(tabs.getByRole('tab')).toHaveText(['Overview', 'Comments 2', 'Changes 1', 'Checks']);
    await expect(tabs.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await expect(side.locator('.detail-branch')).toHaveText(`${task.branch} → main`);
    await expect(side.locator('.detail-people')).toHaveText('Opened by ann · cy reviews');
    await expect(side.getByRole('region', { name: 'Description' })).toContainText('Closes #12.');

    // What was written under it, with the word each reviewer gave on it as a whole.
    await tabs.getByRole('tab', { name: 'Comments 2' }).click();
    const notes = side.getByRole('region', { name: 'Comments', exact: true });
    await expect(notes.getByRole('heading')).toHaveText('1 comment and 1 review');
    await expect(notes.getByRole('article')).toHaveText([
      /^A\s*ann[\s\S]*Ready for a look\.\s*$/,
      /^C\s*cy[\s\S]*asked for changes[\s\S]*Six is too many\.\s*$/,
    ]);

    // What it changes, file by file; a file opens on its lines.
    await tabs.getByRole('tab', { name: 'Changes' }).click();
    const changes = side.getByRole('region', { name: 'Changes' });
    await expect(changes.getByRole('heading')).toHaveText('1 file');
    await expect(changes).toContainText("this computer's copy of the branch");
    const file = changes.locator('details', { hasText: DEMO_FILE });
    await expect(file.locator('summary')).toContainText('+1 −1');
    await file.locator('summary').click();
    await expect(file.locator('.diff-line.minus')).toHaveText(/^\d+\s*−\s*limit: 5,$/);
    await expect(file.locator('.diff-line.plus')).toHaveText(/^\d+\s*\+\s*limit: 6,$/);

    // The pipeline of its branch.
    await tabs.getByRole('tab', { name: 'Checks' }).click();
    await expect(tabs.getByRole('tab', { name: 'Checks' })).toHaveAttribute('aria-selected', 'true');
    await expect(side.getByRole('region', { name: 'Checks' })).toBeVisible();

    // "Read again" beside the time of the last change asks the host anew; "Close" puts the panel away and leaves the card as it was.
    shop.setPullWhole(128, {
      number: 128,
      title: 'Allow six attempts, for now',
      state: 'OPEN',
      url: 'https://github.com/x/y/pull/128',
    });
    await tabs.getByRole('tab', { name: 'Overview' }).click();
    await side.getByRole('button', { name: 'Read again from GitHub' }).click();
    await expect(side.locator('.detail-title')).toHaveText('Allow six attempts, for now');
    await side.getByRole('button', { name: 'Close the request' }).click();
    await expect(side).toHaveCount(0);
    await expect(app.request.getByRole('link', { name: 'Open on GitHub' })).toBeVisible();
  });

  test('ID-06 on Issues an issue in work opens three ways: its code, itself at the side, and its request in a panel of its own', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setIssueWhole(12, whole(shop.slug!));
    shop.setPullTemplate(pullTemplate({ checks: 'passed' }));
    await app.addProject(shop.dir);
    await app.page.goto(`${app.core.url}/#/issues`);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#12' });
    // An issue nobody works on has no request to show.
    await expect(row.getByRole('button', { name: /^Open pull request/ })).toHaveCount(0);
    await row.getByRole('button', { name: 'Start', exact: true }).click();
    await openStarted(app, row);
    await app.turnEnds();
    const task = await app.core.task(app.taskId());
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await app.showView('Changes');
    await app.git.getByRole('radio', { name: 'Push and open a pull request' }).check();
    await app.git.getByRole('textbox', { name: 'Commit message' }).fill('Allow six attempts');
    await app.git.getByRole('button', { name: /^Commit \d+ files?/ }).click();
    await expect(app.request.getByRole('link', { name: 'Open on GitHub' })).toBeVisible();

    await app.page.goto(`${app.core.url}/#/issues`);
    // Its code: the task, as before.
    await expect(row.getByRole('link', { name: 'Open task' })).toHaveAttribute('href', `#/task/${task.id}/code`);
    // Itself, and its request: two panels, side by side, both open at once.
    await row.getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    await row.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    await expect(panel(app)).toHaveAccessibleName('Details of issue #12');
    await expect(requestPanel(app)).toHaveAccessibleName('Details of request #128');
    // The issue stands first and its request after it.
    expect((await panel(app).boundingBox())!.x).toBeLessThan((await requestPanel(app).boundingBox())!.x);
    await expect(panel(app).getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    await expect(requestPanel(app).getByRole('heading', { level: 2 })).toHaveText('TITLE');
    // Each opens in the browser from its own head.
    await expect(panel(app).getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute('href', /\/issues\/12$/);
    await expect(requestPanel(app).getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute(
      'href',
      /\/pull\/128$/,
    );
    // The request's panel reads the task's branch: what it changes is there.
    await requestPanel(app).getByRole('tab', { name: 'Changes' }).click();
    await expect(requestPanel(app).getByRole('region', { name: 'Changes' })).toContainText(DEMO_FILE);

    // Each panel is as wide as its own left edge was dragged; the list keeps the room that is left.
    const issueEdge = app.page.getByRole('separator', {
      name: 'Drag to make the panel of the issue wider or narrower',
    });
    const widthOf = async (side: ReturnType<typeof panel>) => Math.round((await side.boundingBox())!.width);
    expect(await widthOf(panel(app))).toBe(420);
    expect(await widthOf(requestPanel(app))).toBe(420);
    await issueEdge.focus();
    await app.page.keyboard.press('ArrowRight');
    await app.page.keyboard.press('ArrowRight');
    expect(await widthOf(panel(app))).toBe(388);
    expect(await widthOf(requestPanel(app))).toBe(420);
    await issueEdge.dblclick();
    expect(await widthOf(panel(app))).toBe(420);

    // Escape closes the one opened last; the other stays. Each closes by its own button too.
    await app.page.keyboard.press('Escape');
    await expect(requestPanel(app)).toHaveCount(0);
    await expect(panel(app)).toBeVisible();
    await row.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    await panel(app).getByRole('button', { name: 'Close the issue' }).click();
    await expect(panel(app)).toHaveCount(0);
    await expect(requestPanel(app)).toBeVisible();
    // Opened after its request, the issue still stands before it.
    await row.getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    await expect(panel(app)).toBeVisible();
    expect((await panel(app).boundingBox())!.x).toBeLessThan((await requestPanel(app).boundingBox())!.x);
  });
});

test.describe('What a request waits for, at the head of its panel', () => {
  // It takes a request out of draft and approves it: what `gh` was asked is this test's alone.
  test.use({ freshCore: true });

  test('ID-11 the head of a request says what it waits for, and clears it with its own buttons; the panel reads under 400 px', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github' });
    shop.setPullTemplate(pullTemplate({ draft: true }));
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the draft'), folder: shop.dir });
    const task = await app.core.task(taskId);
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await app.showView('Changes');
    await app.git.getByRole('radio', { name: 'Push and open a pull request' }).check();
    await app.git.getByLabel('Commit message').fill('A draft first');
    await app.git.getByRole('button', { name: /^Commit \d+ files?/ }).click();
    await expect(app.request.getByRole('link', { name: 'Open on GitHub' })).toBeVisible();

    await app.request.getByRole('button', { name: 'Details', exact: true }).click();
    const side = requestPanel(app);
    await expect(side).toHaveAccessibleName('Details of request #128');
    // First of all, in words, what it waits for; a line for each thing before its merge.
    const standing = side.getByRole('region', { name: 'Where it stands' });
    await expect(standing.locator('.detail-chip')).toHaveText('Draft');
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('Waits for you to mark it as ready');
    await expect(standing.getByRole('button', { name: 'Mark as ready' })).toHaveAttribute(
      'title',
      /A draft cannot merge\. Reviewers are told about it once it is ready\.$/,
    );
    const fold = standing.getByRole('button', { name: /^Before it can merge/ });
    await expect(fold).toContainText('1 of 4 left');
    await fold.click();
    await expect(standing.locator('.gate .gate-title')).toHaveText(['Draft', 'Pipeline', 'Review', 'Conflicts']);

    // Narrowed under 400 px, as it stands beside another panel: nothing in it is wider than it is.
    const edge = app.page.getByRole('separator', { name: 'Drag to make the panel of the request wider or narrower' });
    await edge.focus();
    for (let step = 0; step < 2; step += 1) await app.page.keyboard.press('ArrowRight');
    expect(Math.round((await side.boundingBox())!.width)).toBe(388);
    const beyond = await side.evaluate((panel) =>
      [...panel.querySelectorAll('.detail-head, .detail-scroll, .detail-status')].map(
        (part) => part.scrollWidth - part.clientWidth,
      ),
    );
    expect(beyond).toEqual([0, 0, 0]);

    // Its one button takes it out of draft; the head and the card hear of it.
    await standing.getByRole('button', { name: 'Mark as ready' }).click();
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('Ready to merge');
    await expect(standing.locator('.gate .gate-title')).toHaveText(['Pipeline', 'Review', 'Conflicts']);
    expect(app.core.calls('gh').filter((call) => call.startsWith('pr ready'))).toEqual([
      `pr ready 128 -R ${shop.slug}`,
    ]);
    await expect(app.request.locator('.mr-chip')).toHaveCount(0);

    // Somebody else opened it, so the user may approve it; the line of the review says so after.
    const review = standing.locator('.gate', { hasText: 'Review' });
    await standing.getByRole('button', { name: 'Approve' }).click();
    await expect(review).toContainText('Approved by e2e');
    await expect(standing.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    expect(app.core.calls('gh')).toContain(`pr review 128 -R ${shop.slug} --approve`);

    // Its checks fail on GitHub: read again, the head says so, and so does the tab of the checks.
    shop.setPullOf(task.branch!, 128, pullTemplate({ checks: 'failed' }));
    await side.getByRole('button', { name: 'Read again from GitHub' }).click();
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('1 check fails on GitHub');
    const tabs = side.getByRole('tablist', { name: 'Parts of the request' });
    await expect(tabs.getByRole('tab', { name: /^Checks/ })).toHaveAccessibleName('Checks 1 failed');
    await tabs.getByRole('tab', { name: /^Checks/ }).click();
    await expect(side.getByRole('region', { name: 'Checks' })).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(side).toHaveCount(0);
  });
});

test.describe('The jobs of a request that wait for a person', () => {
  test('ID-12 the line of the checks says how many jobs wait for an approval and what for; Approve lets them go, or says what GitHub said', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github' });
    // A run held by the production environment: one job went well, two wait for its reviewers, and the user is one.
    const waitingRun = () =>
      shop.setRuns([
        {
          id: 9101,
          name: 'Deploy',
          state: 'waiting',
          jobs: [
            { id: 7101, name: 'build', state: 'success' },
            { id: 7102, name: 'deploy', state: 'waiting' },
            { id: 7103, name: 'smoke', state: 'waiting' },
          ],
        },
      ]);
    const production = (canApprove: boolean) =>
      shop.setPendingDeployments(9101, [
        { id: 161, environment: 'production', canApprove, reviewers: canApprove ? ['e2e', 'jonas'] : ['jonas'] },
      ]);
    waitingRun();
    production(true);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Deploy the limiter'), folder: shop.dir });
    const task = await app.core.task(taskId);
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await app.showView('Changes');
    // The line of the pipeline comes above the commit once GitHub has answered, and moves it down: what
    // comes after the commit is picked when that line stands, or the press lands on the choice above.
    await expect(app.git.getByRole('button', { name: /^Pipeline waits for a person/ })).toBeVisible();
    await app.git.getByRole('radio', { name: 'Push and open a pull request' }).check();
    await app.git.getByLabel('Commit message').fill('Deploy it');
    await app.git.getByRole('button', { name: /^Commit \d+ files?/ }).click();
    await expect(app.request.getByRole('link', { name: 'Open on GitHub' })).toBeVisible();
    await app.request.getByRole('button', { name: 'Details', exact: true }).click();

    const side = requestPanel(app);
    const standing = side.getByRole('region', { name: 'Where it stands' });
    await standing.getByRole('button', { name: /^Before it can merge/ }).click();
    const checks = standing.locator('.gate', { hasText: 'Pipeline' });
    await expect(checks).toContainText('2 jobs wait for approval of production · 1 passed');
    // Nothing moves until somebody lets them go: the head says so first.
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('2 jobs wait for your approval');
    // It waits for the user, who can clear it from here; the tab of the checks says so too.
    await expect(checks.locator('.gate-mark')).toHaveClass(/you/);
    const tabs = side.getByRole('tablist', { name: 'Parts of the request' });
    await expect(tabs.getByRole('tab', { name: /^Checks/ })).toHaveAccessibleName('Checks 2 jobs wait');

    // An approval is given in the user's name and may deploy: it takes a second press.
    const approve = standing.getByRole('button', { name: 'Approve and deploy' });
    await expect(approve).toHaveAttribute('title', /^Approves production on GitHub in your name/);
    await approve.click();
    await expect(standing.getByRole('button', { name: 'Press again: Approve and deploy' })).toBeVisible();
    expect(app.core.calls('gh').filter((call) => call.startsWith('api --method'))).toEqual([]);
    await standing.getByRole('button', { name: 'Press again: Approve and deploy' }).click();
    // What happened is said under the buttons; the jobs it let go are running.
    const said = standing.locator('.gate-said');
    await expect(said).toHaveText('Approved production on GitHub');
    await expect(checks).toContainText('2 running, 1 passed');
    await expect(checks.locator('.gate-mark')).toHaveClass(/wait/);
    await expect(standing.getByRole('button', { name: /Approve and deploy/ })).toHaveCount(0);
    expect(app.core.calls('gh').filter((call) => call.startsWith('api --method'))).toEqual([
      `api --method POST repos/${shop.slug}/actions/runs/9101/pending_deployments -F environment_ids[]=161 -f state=approved -f comment=`,
    ]);
    await expect(
      app.page.getByText('Approved “production” on GitHub: the jobs that waited for it go on.'),
    ).toBeAttached();

    // What GitHub refuses is said in its words, in the same place.
    waitingRun();
    production(true);
    shop.refuseApprovals('HTTP 422: The deployment was already reviewed');
    await side.getByRole('button', { name: 'Read again from GitHub' }).click();
    await expect(checks).toContainText('2 jobs wait for approval of production · 1 passed');
    // Read again by hand, what came of the last press is old news.
    await expect(said).toHaveCount(0);
    await standing.getByRole('button', { name: 'Approve and deploy' }).click();
    await standing.getByRole('button', { name: 'Press again: Approve and deploy' }).click();
    await expect(said).toHaveText('GitHub refused production: HTTP 422: The deployment was already reviewed');
    await expect(said).toHaveClass(/bad/);
    await expect(checks).toContainText('2 jobs wait for approval of production · 1 passed');
    await expect(checks.locator('.gate-mark')).toHaveClass(/bad/);

    // Where only others may approve, the line says who, and leads to the run on GitHub.
    shop.refuseApprovals(null);
    production(false);
    await side.getByRole('button', { name: 'Read again from GitHub' }).click();
    await expect(checks).toContainText('2 jobs wait for jonas to approve production · 1 passed');
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('2 jobs wait for an approval');
    await expect(standing.getByRole('button', { name: /Approve and deploy/ })).toHaveCount(0);
    await expect(standing.getByRole('link', { name: 'Open on GitHub' })).toHaveAttribute(
      'href',
      `https://github.com/${shop.slug}/actions/runs/9101`,
    );
    await expect(checks.locator('.gate-mark')).toHaveClass(/wait/);
  });
});

test.describe('A request whose pipeline failed', () => {
  // What the agent was asked is this test's alone.
  test.use({ freshCore: true });

  test('ID-14 ID-15 the panel names the job that failed, shows the end of its log and hands it to the agent; open comments on lines go to it too', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github' });
    shop.setPullTemplate(pullTemplate({ checks: 'failed' }));
    shop.setRuns([
      {
        id: 9201,
        name: 'CI',
        state: 'failure',
        jobs: [
          { id: 7201, name: 'lint', state: 'success' },
          { id: 7202, name: 'e2e', state: 'failure' },
          { id: 7203, name: 'docs', state: 'skipped' },
        ],
      },
    ]);
    shop.setJobLog(7202, 'e2e', ['limiter.spec.ts', 'expected 5, received 6']);
    shop.setReviewThreads(128, [
      { id: 55, author: 'jonas', path: DEMO_FILE, line: 3, body: 'Take the limit from the config.' },
      { id: 56, author: 'jonas', path: 'README.md', line: 1, body: 'Settled.', resolved: true },
    ]);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const task = await app.core.task(taskId);
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await app.showView('Changes');
    await expect(app.git.getByRole('button', { name: /^Pipeline failed/ })).toBeVisible();
    await app.git.getByRole('radio', { name: 'Push and open a pull request' }).check();
    await app.git.getByLabel('Commit message').fill('Allow six attempts');
    await app.git.getByRole('button', { name: /^Commit \d+ files?/ }).click();
    await expect(app.request.getByRole('link', { name: 'Open on GitHub' })).toBeVisible();
    await app.request.getByRole('button', { name: 'Details', exact: true }).click();

    // What broke, by name, and the lines before the merge open by themselves.
    const side = requestPanel(app);
    const standing = side.getByRole('region', { name: 'Where it stands' });
    await expect(standing.locator('.detail-chip')).toHaveText('Failed');
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText(
      'The e2e job failed. It cannot merge until it passes.',
    );
    await expect(standing.getByRole('button', { name: /^Before it can merge/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(standing.locator('.gate', { hasText: 'Pipeline' })).toContainText('e2e failed · 1 passed, 1 skipped');
    await expect(standing.locator('.gate', { hasText: 'Review' })).toContainText('1 thread open');

    // The job is a card of its own, with the end of its log as it was printed and the way to run it again.
    const tabs = side.getByRole('tablist', { name: 'Parts of the request' });
    await tabs.getByRole('tab', { name: /^Checks/ }).click();
    const failed = side.locator('.pipe-failed');
    await expect(failed).toHaveCount(1);
    await expect(failed.getByRole('region', { name: 'The end of the log of e2e' })).toHaveText(
      /^limiter\.spec\.ts\nexpected 5, received 6\s*$/,
    );
    await expect(failed.getByRole('link', { name: 'Log on GitHub: e2e' })).toHaveAttribute('href', /\/job\/7202$/);
    await expect(failed.getByRole('button', { name: 'Run e2e again' })).toBeVisible();
    await expect(side.getByRole('button', { name: '1 went well · 1 skipped' })).toBeVisible();

    // The agent is told which job failed, with its log.
    await standing.getByRole('button', { name: 'Ask agent to fix' }).click();
    await expect(
      app.conversation.getByText(/A job of the pull request's pipeline failed on GitHub/).first(),
    ).toBeAttached();
    await expect(app.conversation.getByText(/expected 5, received 6/).first()).toBeAttached();
    // While it is busy with that it cannot be asked again, and the panel says why.
    await expect(standing).toContainText('Practice agent waits for your answer in its conversation.');
    await expect(standing.getByRole('button', { name: 'Ask agent to fix' })).toBeDisabled();
    // The conversation is under the panel here: closed, answered, and opened again.
    await side.getByRole('button', { name: 'Close the request' }).click();
    await app.answer('Allow this edit');
    await app.turnEnds();
    await app.request.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(standing.getByRole('button', { name: 'Ask agent to fix' })).toBeEnabled();

    // Only the open thread is there, on its line; the agent is given it with one press.
    await tabs.getByRole('tab', { name: /^Comments/ }).click();
    const lines = side.getByRole('region', { name: 'Comments on lines' });
    await expect(lines.getByRole('heading')).toHaveText('Open on lines · 1');
    await expect(lines.getByRole('article')).toHaveCount(1);
    await expect(lines).toContainText('Take the limit from the config.');
    await lines.getByRole('button', { name: 'Ask agent to fix this' }).click();
    await expect(app.conversation.getByText(/Take the limit from the config/).first()).toBeAttached();
    // The place of the comment opens in the code.
    await lines.getByRole('button', { name: /rateLimit\.ts:3$/ }).click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${taskId}/code`));
  });
});
