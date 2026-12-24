import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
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
import { issueTask, openStarted, withPull } from './support/issueTasks';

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
/** The story of an issue at the right of Issues: the issue, what its task did, and where its request stands. */
const panel = (app: App) => app.page.getByRole('complementary', { name: /^Issue / });
/** The panel of an issue in the editor of a task, and of a request in its Changes: the Details panel. */
const issueDetails = (app: App) => app.page.getByRole('complementary', { name: /^Details of issue / });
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
    await expect(side).toHaveAccessibleName('Issue #12');
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    // The head says which issue it is, and that it has no request yet; under the title, who asked.
    await expect(side.getByRole('button', { name: 'Issue #12' })).toHaveAttribute('aria-current', 'true');
    await expect(side.locator('.story-head')).toContainText('no request yet');
    await expect(side.locator('.detail-from')).toHaveText(`ann asked · ${shop.name} · nobody works on it yet`);
    // What was asked: where it opens in the tracker, its state, labels and who has it.
    const step = side.getByRole('region', { name: 'Asked' });
    await expect(step.getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute(
      'href',
      `https://github.com/${shop.slug}/issues/12`,
    );
    await expect(step.locator('.story-state')).toHaveText('open');
    await expect(step).toContainText('Assigned to bob');
    await expect(step.locator('.story-chips .tag')).toHaveText(['auth', 'security']);
    await expect(step.getByRole('link', { name: 'Edit in GitHub' })).toBeVisible();

    // The description is shown as it is meant, and what would run in it is not there and did not run.
    // A short one is shown whole: there is nothing to unfold.
    const text = side.getByRole('region', { name: 'Description' });
    await expect(step.getByRole('button', { name: 'Read it all' })).toHaveCount(0);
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

    // What was written under it, oldest first, unfolded under the issue.
    await step.getByRole('button', { name: 'Comments 2' }).click();
    const notes = side.getByRole('region', { name: 'Comments' });
    await expect(notes.getByRole('heading')).toHaveText('2 comments');
    await expect(notes.getByRole('article')).toHaveText([
      /^bob[\s\S]*Seen it on staging too\.\s*$/,
      /^ann[\s\S]*Then let us do it this week\.\s*$/,
    ]);

    // The list stays where it is: another issue opens in the same panel. One the tracker cannot give says so.
    await rows.filter({ hasText: '#13' }).getByRole('button', { name: 'Orders need pagination' }).click();
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Orders need pagination');
    await expect(side.getByRole('alert')).toContainText('Could not resolve to an Issue with the number of 13');
    await expect(side.getByRole('region', { name: 'Comments' })).toHaveCount(0);

    // Come back to, the first is there at once from what was read before, folded; Escape closes the panel.
    await rows.filter({ hasText: '#12' }).getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    await expect(side.getByRole('region', { name: 'Comments' })).toHaveCount(0);
    await side.getByRole('button', { name: 'Comments 2' }).click();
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
    await expect(issueDetails(app)).toHaveCount(0);
    await chip.click();
    const side = issueDetails(app);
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
    await expect(panel(app)).toHaveAccessibleName('Issue #12');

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
    await panel(app).getByRole('button', { name: 'Start over…' }).click();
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
    await panel(app).getByRole('button', { name: 'Start over…' }).click();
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
    await expect(standing.locator('.gate')).toHaveText([
      /^✓\s*Checks\s*1 passed$/,
      // Somebody else opened it: the user may approve it from here.
      /^✓\s*Review\s*Not required\s*Approve$/,
      /^✓\s*Conflicts\s*None$/,
    ]);

    // Four parts, a tab each, with what is in them counted. The first is what the request says.
    const tabs = side.getByRole('tablist', { name: 'Parts of the request' });
    await expect(tabs.getByRole('tab')).toHaveText(['Overview', 'Comments 2', 'Changes 1', 'Checks']);
    await expect(tabs.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    await expect(side.locator('.detail-branch')).toHaveText(`${task.branch} → main`);
    await expect(side.locator('.detail-people')).toContainText('Review asked of cy');
    await expect(side.getByRole('region', { name: 'Description' })).toContainText('Closes #12.');

    // What was written under it, with the word each reviewer gave on it as a whole.
    await tabs.getByRole('tab', { name: 'Comments 2' }).click();
    const notes = side.getByRole('region', { name: 'Comments', exact: true });
    await expect(notes.getByRole('heading')).toHaveText('1 comment and 1 review');
    await expect(notes.getByRole('article')).toHaveText([
      /^ann[\s\S]*Ready for a look\.\s*$/,
      /^cy\s*asked for changes[\s\S]*Six is too many\.\s*$/,
    ]);

    // What it changes, file by file; a file opens on its lines.
    await tabs.getByRole('tab', { name: 'Changes' }).click();
    const changes = side.getByRole('region', { name: 'Changes' });
    await expect(changes.getByRole('heading')).toHaveText("1 file changed on this computer's copy of the branch");
    const file = changes.locator('details', { hasText: DEMO_FILE });
    await expect(file.locator('summary')).toContainText('+1 −1');
    await file.locator('summary').click();
    await expect(file.locator('.diff-line.minus')).toHaveText('−  limit: 5,');
    await expect(file.locator('.diff-line.plus')).toHaveText('+  limit: 6,');

    // The pipeline of its branch.
    await tabs.getByRole('tab', { name: 'Checks' }).click();
    await expect(tabs.getByRole('tab', { name: 'Checks' })).toHaveAttribute('aria-selected', 'true');
    await expect(side.getByRole('region', { name: 'Checks' })).toBeVisible();

    // The arrow in the head asks the host anew; "Close" puts the panel away and leaves the card as it was.
    shop.setPullWhole(128, {
      number: 128,
      title: 'Allow six attempts, for now',
      state: 'OPEN',
      url: 'https://github.com/x/y/pull/128',
    });
    await side.getByRole('button', { name: 'Read it again from GitHub' }).click();
    await expect(side.locator('.detail-title')).toHaveText('Allow six attempts, for now');
    await side.getByRole('button', { name: 'Close the request' }).click();
    await expect(side).toHaveCount(0);
    await expect(app.request.getByRole('link', { name: 'Open on GitHub' })).toBeVisible();
  });

  test('ID-06 on Issues an issue in work opens two ways: its code, and its story at the side with its request in it', async ({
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
    // Itself and its request: one story, with both in it, whichever of the two is pressed.
    await row.getByRole('button', { name: 'Login allows unlimited attempts' }).click();
    const side = panel(app);
    await expect(side).toHaveAccessibleName('Issue #12 and its pull request #128');
    await expect(app.page.getByRole('complementary', { name: /^Details of/ })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Open issue #12 at the right' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(row.getByRole('button', { name: 'Open pull request #128 at the right' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(side.getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    // Each opens in the browser from its own step.
    await expect(
      side.getByRole('region', { name: 'Asked' }).getByRole('link', { name: 'Open in GitHub' }),
    ).toHaveAttribute('href', /\/issues\/12$/);
    const stands = side.getByRole('region', { name: 'Where it stands' });
    await expect(stands.getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute('href', /\/pull\/128$/);
    // What the task did: the file of its branch, its change unfolded, and "Open" in the task's editor.
    const done = side.getByRole('region', { name: 'Done so far' });
    await expect(done).toContainText('1 file changed +1 −1');
    await done.getByRole('button', { name: `What changed in ${DEMO_FILE}` }).click();
    await expect(done.locator('.diff-line.minus')).toHaveText('−  limit: 5,');
    await expect(done.locator('.diff-line.plus')).toHaveText('+  limit: 6,');

    // The story is as wide as its left edge was dragged; the list keeps the room that is left.
    const edge = app.page.getByRole('separator', { name: 'Drag to make the story wider or narrower' });
    const width = async () => Math.round((await side.boundingBox())!.width);
    expect(await width()).toBe(520);
    await edge.focus();
    await app.page.keyboard.press('ArrowRight');
    await app.page.keyboard.press('ArrowRight');
    expect(await width()).toBe(488);
    await edge.dblclick();
    expect(await width()).toBe(520);

    // Escape closes it; so does "Close".
    await app.page.keyboard.press('Escape');
    await expect(side).toHaveCount(0);
    await row.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    await side.getByRole('button', { name: 'Close Esc' }).click();
    await expect(side).toHaveCount(0);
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
    await expect(standing).toContainText('A draft cannot merge. Reviewers are told about it once it is ready.');
    await expect(standing.locator('.gate .gate-title')).toHaveText(['Draft', 'Checks', 'Review', 'Conflicts']);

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

    // The button on the line of the draft takes it out of draft; the head and the card hear of it.
    await standing.getByRole('button', { name: 'Mark as ready' }).click();
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('Ready to merge');
    await expect(standing.locator('.gate .gate-title')).toHaveText(['Checks', 'Review', 'Conflicts']);
    expect(app.core.calls('gh').filter((call) => call.startsWith('pr ready'))).toEqual([
      `pr ready 128 -R ${shop.slug}`,
    ]);
    await expect(app.request.locator('.mr-chip')).toHaveCount(0);

    // Somebody else opened it, so the user may approve it from the line of the review.
    const review = standing.locator('.gate', { hasText: 'Review' });
    await review.getByRole('button', { name: 'Approve' }).click();
    await expect(review).toContainText('approved by e2e');
    await expect(review.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    expect(app.core.calls('gh')).toContain(`pr review 128 -R ${shop.slug} --approve`);

    // Its checks fail on GitHub: read again, the head says so, and the line of the checks leads to the jobs.
    shop.setPullOf(task.branch!, 128, pullTemplate({ checks: 'failed' }));
    await side.getByRole('button', { name: 'Read it again from GitHub' }).click();
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('1 check fails on GitHub');
    const tabs = side.getByRole('tablist', { name: 'Parts of the request' });
    await expect(tabs.getByRole('tab', { name: /^Checks/ })).toHaveAccessibleName('Checks 1 failed');
    await standing.locator('.gate', { hasText: 'Checks' }).getByRole('button', { name: 'See the jobs' }).click();
    await expect(tabs.getByRole('tab', { name: /^Checks/ })).toHaveAttribute('aria-selected', 'true');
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
    const checks = standing.locator('.gate', { hasText: 'Checks' });
    await expect(checks).toContainText('2 jobs wait for approval of production · 1 passed');
    // Nothing moves until somebody lets them go: the head says so first.
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('2 jobs wait for your approval');
    // It waits for the user, who can clear it from here; the tab of the checks says so too.
    await expect(checks.locator('.gate-mark')).toHaveClass(/you/);
    const tabs = side.getByRole('tablist', { name: 'Parts of the request' });
    await expect(tabs.getByRole('tab', { name: /^Checks/ })).toHaveAccessibleName('Checks 2 jobs wait');

    // An approval is given in the user's name and may deploy: it takes a second press.
    const approve = checks.getByRole('button', { name: 'Approve and deploy' });
    await expect(approve).toHaveAttribute('title', /^Approves production on GitHub in your name/);
    await approve.click();
    await expect(checks.getByRole('button', { name: 'Press again: Approve and deploy' })).toBeVisible();
    expect(app.core.calls('gh').filter((call) => call.startsWith('api --method'))).toEqual([]);
    await checks.getByRole('button', { name: 'Press again: Approve and deploy' }).click();
    // What happened is said under the line; the jobs it let go are running.
    const said = standing.locator('.gate-said');
    await expect(said).toHaveText('Approved production on GitHub');
    await expect(checks).toContainText('2 running, 1 passed');
    await expect(checks.locator('.gate-mark')).toHaveClass(/wait/);
    await expect(checks.getByRole('button', { name: /Approve/ })).toHaveCount(0);
    expect(app.core.calls('gh').filter((call) => call.startsWith('api --method'))).toEqual([
      `api --method POST repos/${shop.slug}/actions/runs/9101/pending_deployments -F environment_ids[]=161 -f state=approved -f comment=`,
    ]);
    await expect(
      app.page.getByText('Approved “production” on GitHub: the jobs that waited for it go on.'),
    ).toBeAttached();

    // What GitHub refuses is said in its words, under the same line.
    waitingRun();
    production(true);
    shop.refuseApprovals('HTTP 422: The deployment was already reviewed');
    await side.getByRole('button', { name: 'Read it again from GitHub' }).click();
    await expect(checks).toContainText('2 jobs wait for approval of production · 1 passed');
    // Read again by hand, what came of the last press is old news.
    await expect(said).toHaveCount(0);
    await checks.getByRole('button', { name: 'Approve and deploy' }).click();
    await checks.getByRole('button', { name: 'Press again: Approve and deploy' }).click();
    await expect(said).toHaveText('GitHub refused production: HTTP 422: The deployment was already reviewed');
    await expect(said).toHaveClass(/bad/);
    await expect(checks).toContainText('2 jobs wait for approval of production · 1 passed');
    await expect(checks.locator('.gate-mark')).toHaveClass(/bad/);

    // Where only others may approve, the line says who, and leads to the run on GitHub.
    shop.refuseApprovals(null);
    production(false);
    await side.getByRole('button', { name: 'Read it again from GitHub' }).click();
    await expect(checks).toContainText('2 jobs wait for jonas to approve production · 1 passed');
    await expect(standing.getByRole('heading', { level: 3 })).toHaveText('2 jobs wait for an approval');
    await expect(checks.getByRole('button', { name: /Approve/ })).toHaveCount(0);
    await expect(checks.getByRole('link', { name: 'Open on GitHub' })).toHaveAttribute(
      'href',
      `https://github.com/${shop.slug}/actions/runs/9101`,
    );
    await expect(checks.locator('.gate-mark')).toHaveClass(/wait/);
  });
});

/** What axe finds wrong in the story at the right: names, contrast, roles. */
async function storyProblems(page: Page): Promise<string[]> {
  const found = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .include('aside.story')
    .analyze();
  return found.violations.flatMap((rule) =>
    rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
  );
}

test.describe('The story of an issue at the right of Issues and Home', () => {
  // It merges, takes out of draft and approves: what `gh` was asked is each test's alone, and Home counts every task.
  test.use({ freshCore: true });

  /** Pull request 128 as GitHub gives it whole, on the branch of `task`. */
  const pullWhole = (shop: Project, branch: string, extra: Record<string, unknown> = {}) => ({
    number: 128,
    title: 'Allow six attempts',
    body: 'Closes #12.',
    state: 'OPEN',
    isDraft: false,
    author: { login: 'ann' },
    assignees: [],
    reviewRequests: [{ login: 'cy' }],
    labels: [{ name: 'auth' }],
    createdAt: '2026-11-10T08:00:00Z',
    updatedAt: '2026-11-12T19:05:30Z',
    url: `https://github.com/${shop.slug}/pull/128`,
    baseRefName: 'main',
    headRefName: branch,
    comments: [{ author: { login: 'ann' }, body: 'Ready for a look.', createdAt: '2026-11-11T10:00:00Z' }],
    reviews: [],
    ...extra,
  });

  test('ID-14 an issue in work is one story in one panel: what was asked, what its task did, where its request stands', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    // A description longer than the few lines it is folded to.
    const long = [
      'Five a minute is enough.',
      ...Array.from({ length: 8 }, (_, at) => `- Line ${at + 1} of what is asked.`),
    ];
    shop.setIssueWhole(12, { ...whole(shop.slug!), body: long.join('\n') });
    const projectId = await app.addProject(shop.dir);
    const task = await issueTask(app, projectId, '#12');
    withPull(shop, task, 128, pullTemplate({ checks: 'passed', review: 'REVIEW_REQUIRED' }));
    shop.setPullWhole(128, pullWhole(shop, task.branch!));
    shop.setReviewThreads(128, [{ id: 56, author: 'cy', path: DEMO_FILE, line: 2, body: 'Six is too many.' }]);
    await app.page.goto(`${app.core.url}/#/issues`);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#12' });
    await row.getByRole('button', { name: 'Open issue #12 at the right' }).click();

    // One panel, not two: the issue and its request, with an arrow between them in its head.
    const side = panel(app);
    await expect(side).toHaveAccessibleName('Issue #12 and its pull request #128');
    await expect(app.page.getByRole('complementary', { name: /^(Issue|Pull request|Details of)/ })).toHaveCount(1);
    await expect(side.getByRole('button', { name: 'Issue #12' })).toBeVisible();
    await expect(side.getByRole('button', { name: 'Pull request #128' })).toBeVisible();
    // What waits now comes first, then the three steps in their order.
    await expect(side.getByRole('region', { name: 'Now' })).toBeVisible();
    await expect(side.locator('.story-part')).toHaveCount(3);
    // What was asked is folded to a few lines, and read whole on a press.
    const asked = side.getByRole('region', { name: 'Asked' });
    const fold = asked.getByRole('button', { name: 'Read it all' });
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(asked.getByText('Line 8 of what is asked.')).not.toBeInViewport();
    await fold.click();
    await expect(asked.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
    await expect(asked.getByText('Line 8 of what is asked.')).toBeInViewport();
    await asked.getByRole('button', { name: 'Show less' }).click();
    expect(
      await side.locator('.story-part').evaluateAll((parts) => parts.map((part) => part.getAttribute('aria-label'))),
    ).toEqual(['Asked', 'Done so far', 'Where it stands']);

    // Done so far: the task's agent and where it stands, and the way to the task.
    const done = side.getByRole('region', { name: 'Done so far' });
    await expect(done).toContainText('Practice agent · ready');
    await expect(done.getByRole('link', { name: 'Open task' })).toHaveAttribute('href', `#/task/${task.id}/code`);

    // Where it stands: the request, its branch, and a row for each thing before its merge.
    const stands = side.getByRole('region', { name: 'Where it stands' });
    await expect(stands).toContainText('Allow six attempts');
    await expect(stands.locator('.story-branch')).toHaveText(`${task.branch} → main`);
    const gates = stands.getByRole('group', { name: 'Before it can merge' });
    await expect(gates.locator('.gate-title')).toHaveText(['Pipeline', 'Review', 'Conflicts']);
    await expect(gates.locator('.gate', { hasText: 'Review' })).toContainText('Waiting for cy · 1 open on lines');

    // Its description, folded under it, does not lead to the issue again: the issue is the first step.
    await stands.getByRole('button', { name: 'Description', exact: true }).click();
    await expect(stands.getByRole('region', { name: 'Description of the request' })).toContainText('Closes #12.');
    await expect(stands.getByRole('link', { name: '#12' })).toHaveCount(0);

    // What was written under it, and on its lines: a reply goes to GitHub, in the comment's own thread.
    await gates.getByRole('button', { name: 'Read them' }).click();
    await expect(stands.getByRole('region', { name: 'Comments on the request' })).toContainText('Ready for a look.');
    const lines = stands.getByRole('region', { name: 'Comments on lines' });
    await expect(lines.getByRole('article')).toContainText('Six is too many.');
    await lines.getByRole('button', { name: 'Reply' }).click();
    await lines.getByRole('textbox', { name: `Reply to cy about ${DEMO_FILE}, line 2` }).fill('Five it is.');
    await lines.getByRole('button', { name: 'Send the reply on GitHub' }).click();
    await expect(lines.getByRole('textbox')).toHaveCount(0);
    expect(
      app.core.calls('gh').some((call) => /pulls\/128\/comments\/56\/replies -f body=Five it is\./.test(call)),
    ).toBe(true);

    // Its jobs, folded too: the pipeline of the branch, where a job runs again.
    await stands.getByRole('button', { name: 'Jobs', exact: true }).click();
    await expect(stands.getByRole('region', { name: 'Checks' })).toBeVisible();
    // It can be read and used without a mouse.
    expect(await storyProblems(app.page)).toEqual([]);
  });

  test("ID-15 the issue's button opens the story on the issue, the request's on the request; a chip in its head goes to the other", async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setIssueWhole(12, whole(shop.slug!));
    const projectId = await app.addProject(shop.dir);
    const task = await issueTask(app, projectId, '#12');
    withPull(shop, task, 128, pullTemplate({ checks: 'passed' }));
    shop.setPullWhole(128, pullWhole(shop, task.branch!));
    // A window so low that the story is longer than it.
    await app.page.setViewportSize({ width: 1440, height: 560 });
    await app.page.goto(`${app.core.url}/#/issues`);
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#12' });
    const side = panel(app);
    const asked = side.getByRole('region', { name: 'Asked' });
    const stands = side.getByRole('region', { name: 'Where it stands' });
    const scrolled = () => side.locator('.story-scroll').evaluate((scroll) => scroll.scrollTop);

    // On the request: its chip is the one asked for, and where it stands is in view.
    await row.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    await expect(side.getByRole('button', { name: 'Pull request #128' })).toHaveAttribute('aria-current', 'true');
    await expect(side.getByRole('button', { name: 'Issue #12' })).not.toHaveAttribute('aria-current', 'true');
    await expect(stands).toBeInViewport();
    await expect.poll(scrolled).toBeGreaterThan(0);
    // The chip of the issue goes up to what was asked.
    await side.getByRole('button', { name: 'Issue #12' }).click();
    await expect(side.getByRole('button', { name: 'Issue #12' })).toHaveAttribute('aria-current', 'true');
    await expect(asked).toBeInViewport();

    // On the issue: the story starts at its top. Both buttons of the row are pressed; either closes it.
    await app.page.keyboard.press('Escape');
    await row.getByRole('button', { name: 'Open issue #12 at the right' }).click();
    await expect(side.getByRole('button', { name: 'Issue #12' })).toHaveAttribute('aria-current', 'true');
    expect(await scrolled()).toBe(0);
    await expect(row.getByRole('button', { name: 'Open pull request #128 at the right' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await side.getByRole('button', { name: 'Pull request #128' }).click();
    await expect(stands).toBeInViewport();
    await row.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    await expect(side).toHaveCount(0);
  });

  test('ID-16 an issue nobody works on: the story says so, and starts a task where and with what it says', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setIssueWhole(12, whole(shop.slug!));
    await app.addProject(shop.dir);
    // Read in the light theme: the same story in other colours.
    await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
    await app.page.goto(`${app.core.url}/#/issues`);
    await expect(app.page.locator('html')).toHaveAttribute('data-theme', 'light');
    const row = sectionOf(app, shop).locator('.issue-row').filter({ hasText: '#12' });
    await row.getByRole('button', { name: 'Open issue #12 at the right' }).click();
    const side = panel(app);
    await expect(side).toHaveAccessibleName('Issue #12');
    await expect(side.locator('.story-head')).toContainText('no request yet');

    // What waits: a task, with the project it starts in and the agent it starts with, as the row picks them.
    const now = side.getByRole('region', { name: 'Now' });
    await expect(now.locator('.detail-chip')).toHaveText('open');
    await expect(now.getByRole('heading', { level: 3 })).toHaveText('No task yet');
    await expect(now).toContainText('A task works on it on a branch of its own.');
    await expect(now).toContainText(`in ${shop.name}`);
    await expect(now.getByRole('combobox', { name: 'Agent the task starts with' })).toHaveValue('mock');
    // What the task would do and its request are quiet places to come.
    await expect(side.getByRole('region', { name: 'Done so far' })).toContainText(
      "Nothing yet. Once a task starts, its changes, its checks and the agent's turn show here.",
    );
    await expect(side.getByRole('region', { name: 'Where it stands' })).toContainText('No request yet.');
    await expect(side.getByRole('region', { name: 'Asked' })).toBeVisible();
    expect(await storyProblems(app.page)).toEqual([]);

    // Started from the story: the list stays, and the story goes on with the task.
    await now.getByRole('button', { name: 'Start a task' }).click();
    await expect(now.getByRole('button', { name: 'Start a task' })).toHaveCount(0);
    const done = side.getByRole('region', { name: 'Done so far' });
    await expect(done.getByRole('link', { name: 'Open task' })).toBeVisible();
    await expect(done).toContainText('Practice agent');
    await expect(side.locator('.detail-from')).toContainText(`you work on it with Practice agent in ${shop.name}`);
    await expect(app.page).toHaveURL(/#\/issues$/);
    await expect(now.getByRole('heading', { level: 3 })).toHaveText('Practice agent ended its turn', {
      timeout: 20_000,
    });
    await expect(now.getByRole('link', { name: 'Reply' })).toBeVisible();
  });

  test('ID-17 a request that can merge: the box is green and merges it, with the choices Home finishes with', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setIssueWhole(12, whole(shop.slug!));
    const projectId = await app.addProject(shop.dir);
    const task = await issueTask(app, projectId, '#12');
    withPull(shop, task, 128, pullTemplate({ checks: 'passed' }));
    shop.setPullWhole(128, pullWhole(shop, task.branch!, { reviewRequests: [], comments: [] }));
    await app.openHome();
    const card = app.stage('Ready to merge').getByRole('article', { name: 'Login allows unlimited attempts' });
    await card.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    const side = app.page.getByRole('complementary', { name: 'Issue #12 and its pull request #128' });

    const now = side.getByRole('region', { name: 'Now' });
    await expect(now).toHaveClass(/ready/);
    await expect(now.locator('.detail-chip')).toHaveText('Ready');
    await expect(now.getByRole('heading', { level: 3 })).toHaveText('Ready to merge');
    await expect(now).toContainText('1 check passed and nothing conflicts.');
    // Every row before the merge is ticked.
    const gates = side.getByRole('group', { name: 'Before it can merge' });
    await expect(gates.locator('.gate-title')).toHaveText(['Pipeline', 'Review', 'Conflicts']);
    await expect(gates.locator('.gate-mark')).toHaveClass([/good/, /good/, /good/]);
    // What happens at the merge, as Home finishes a task: all three, unless unticked.
    const how = now.getByRole('group', { name: 'When it merges' });
    for (const what of ['Squash the commits', 'Delete the branch', 'Archive the task']) {
      await expect(how.getByRole('checkbox', { name: what })).toBeChecked();
    }
    await expect(now.getByRole('button', { name: 'Back to draft' })).toBeVisible();

    await now.getByRole('button', { name: 'Merge into main' }).click();
    // Merged and archived: the story closes with the task, which is done today.
    await expect(side).toHaveCount(0);
    expect(app.core.calls('gh')).toContain(`pr merge 128 -R ${shop.slug} --squash --delete-branch`);
    await expect(
      app.stage('Done today').getByRole('article', { name: 'Login allows unlimited attempts' }),
    ).toBeVisible();
  });

  test('ID-18 a draft is not offered for approval: it is marked as ready first; a failed pipeline asks the agent to fix it', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    shop.setIssueWhole(12, whole(shop.slug!));
    const projectId = await app.addProject(shop.dir);
    const task = await issueTask(app, projectId, '#12');
    withPull(shop, task, 128, pullTemplate({ draft: true }));
    shop.setPullWhole(128, pullWhole(shop, task.branch!, { isDraft: true }));
    await app.openHome();
    await app.homeTasks
      .filter({ hasText: 'Login allows unlimited attempts' })
      .getByRole('button', { name: 'Open pull request #128 at the right' })
      .click();
    const side = app.page.getByRole('complementary', { name: 'Issue #12 and its pull request #128' });
    const now = side.getByRole('region', { name: 'Now' });
    const gates = side.getByRole('group', { name: 'Before it can merge' });
    await expect(now.getByRole('heading', { level: 3 })).toHaveText('Waits for you to mark it as ready');
    await expect(gates.locator('.gate-title')).toHaveText(['Draft', 'Pipeline', 'Review', 'Conflicts']);
    await expect(gates.locator('.gate', { hasText: 'Draft' })).toContainText('Mark it as ready, above');
    // Somebody else opened it, yet a draft is not for review: nothing offers to approve it.
    await expect(side.getByRole('button', { name: 'Approve' })).toHaveCount(0);

    await now.getByRole('button', { name: 'Mark as ready' }).click();
    await expect(now.getByRole('heading', { level: 3 })).toHaveText('Ready to merge');
    expect(app.core.calls('gh').filter((call) => call.startsWith('pr ready'))).toEqual([
      `pr ready 128 -R ${shop.slug}`,
    ]);
    // Ready, it may be approved from the row of its review.
    await expect(gates.locator('.gate', { hasText: 'Review' }).getByRole('button', { name: 'Approve' })).toBeVisible();

    // Its checks fail on GitHub: read again, the box says so and asks the agent to fix them.
    shop.setPullOf(task.branch!, 128, pullTemplate({ checks: 'failed' }));
    await side.getByRole('button', { name: 'Read it again from GitHub' }).click();
    await expect(now.getByRole('heading', { level: 3 })).toHaveText('1 check fails on GitHub');
    await now.getByRole('button', { name: 'See the jobs' }).click();
    await expect(side.getByRole('region', { name: 'Checks' })).toBeVisible();
    await now.getByRole('button', { name: 'Ask agent to fix' }).click();
    await app.openTask(task.id);
    await expect(app.messages.last()).toContainText('failed on GitHub');
    await expect(app.messages.last()).toContainText('fix it, commit and push');
  });
});
