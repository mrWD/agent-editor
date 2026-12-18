import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  AGENT_LINE,
  DEMO_FILE,
  DEMO_TEXT,
  expect,
  PLAIN_ANSWER,
  pullTemplate,
  readIn,
  test,
  unique,
} from './support/fixtures';
import { issueTask, withPull } from './support/issueTasks';

const ISSUES = [
  { number: 12, title: 'Login allows unlimited attempts', body: 'Five a minute is enough.' },
  { number: 13, title: 'Orders need pagination' },
];

test.describe('Home on a core of its own', () => {
  test.use({ freshCore: true });

  test('A-01 the core serves the interface and Home opens', async ({ app }) => {
    await app.openHome();
    await expect(app.page).toHaveTitle(/Agent Editor/);
    await expect(app.page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
    await expect(app.page.getByText('No tasks yet.')).toContainText('The practice agent is free and calls no model.');
    await expect(app.rail.getByText('No projects yet')).toBeVisible();
    await expect(app.page.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
  });

  test('E-01 the head counts the tasks, and each column what is in it', async ({ app, project }) => {
    const shop = await project();
    const count = app.page.locator('.home-count');
    await app.openHome();
    await expect(count).toHaveText('None yet');

    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.goHome();
    // A turn that ended waits for the user's next word: it needs the user.
    await expect(app.columnCount('Needs you')).toHaveText('Needs you 1');
    await expect(app.columnCount('Working')).toHaveText('Working 0');
    await expect(count).toHaveText(`1 in ${shop.name}`);

    await app.createTask({ text: unique('Change the limit'), project: shop.name, until: 'question' });
    await app.goHome();
    await expect(app.columnCount('Needs you')).toHaveText('Needs you 2');
    await expect(app.tasksAt('Asks you')).toHaveCount(1);
    await expect(app.tasksAt('Your turn')).toHaveCount(1);
    await expect(count).toHaveText(`2 in ${shop.name}`);
    // The same count sits next to "Home" on every screen.
    await expect(app.page.getByRole('link', { name: /^Home/ }).getByLabel('1 need you')).toHaveText('1');
  });

  test('B-05 the project filter at the head of Home shows the tasks of one project', async ({ app, project }) => {
    const first = await project({ name: 'shop' });
    const second = await project({ name: 'blog' });
    const firstTitle = unique('Describe the shop limiter');
    const secondTitle = unique('Describe the blog limiter');
    await app.openHome();
    await app.createTask({ text: firstTitle, folder: first.dir });
    await app.goHome();
    await app.createTask({ text: secondTitle, folder: second.dir });
    await app.goHome();

    const filter = app.page.getByRole('group', { name: 'Show tasks of' });
    const main = app.page.getByRole('main');
    await expect(main.getByRole('link', { name: firstTitle })).toBeVisible();
    await expect(main.getByRole('link', { name: secondTitle })).toBeVisible();

    await filter.getByRole('button', { name: new RegExp(`^${first.name} 1$`) }).click();
    await expect(main.getByRole('link', { name: firstTitle })).toBeVisible();
    await expect(main.getByRole('link', { name: secondTitle })).toBeHidden();
    await expect(app.page.locator('.home-count')).toHaveText(`1 in ${first.name}`);
    // The project picked at the top is also the one a new task goes to.
    await expect(app.page.getByLabel('Project', { exact: true }).locator('option:checked')).toHaveText(first.name);

    await filter.getByRole('button', { name: new RegExp(`^${second.name} 1$`) }).click();
    await expect(main.getByRole('link', { name: firstTitle })).toBeHidden();
    await expect(main.getByRole('link', { name: secondTitle })).toBeVisible();

    await filter.getByRole('button', { name: /^All \d+$/ }).click();
    await expect(main.getByRole('link', { name: firstTitle })).toBeVisible();
    await expect(main.getByRole('link', { name: secondTitle })).toBeVisible();
  });
});

test.describe('Home as a board and as a list, with the issue and the request at the right', () => {
  test.use({ freshCore: true });

  test('E-09 a board of four columns or a list of four groups, and the choice is kept', async ({ app, project }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const projectId = await app.addProject(shop.dir);
    const ready = await issueTask(app, projectId, '#12');
    withPull(shop, ready, 128, pullTemplate({ checks: 'passed' }));
    await issueTask(app, projectId, '#13');
    await app.openHome();

    // The board first: Needs you, Working, Ready to merge, Merged, each with how many it holds.
    const shownAs = app.page.getByRole('group', { name: 'Show the tasks as' });
    await expect(shownAs.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true');
    await expect(app.page.locator('.home-col-title')).toHaveText([
      'Needs you 1',
      'Working 0',
      'Ready to merge 1',
      'Done today 0',
    ]);
    await expect(
      app.stage('Ready to merge').getByRole('article', { name: 'Login allows unlimited attempts' }),
    ).toContainText('Request 128 is open and nothing stands in its way.');
    await expect(app.stageRow('Your turn', 'Orders need pagination')).toBeVisible();

    // The list: the same tasks, a row each, under the same names. The empty groups are left out.
    await shownAs.getByRole('button', { name: 'List' }).click();
    await expect(shownAs.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
    await expect(app.page.getByRole('main').getByRole('heading', { level: 2 })).toHaveText([
      'Needs you 1',
      'Ready to merge 1',
    ]);
    await expect(app.homeTasks).toHaveCount(2);
    await expect(
      app.page.getByRole('main').getByRole('listitem').filter({ hasText: 'Orders need pagination' }),
    ).toContainText('Your turn');
    // Kept: a reload shows the list again, and so does coming back from a task.
    await app.page.reload();
    await expect(shownAs.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
    await app.page.getByRole('main').getByRole('link', { name: 'Orders need pagination' }).click();
    await expect(app.conversation).toBeVisible();
    await app.goHome();
    await expect(app.homeTasks.filter({ hasText: 'Orders need pagination' })).toHaveJSProperty('tagName', 'LI');
    await shownAs.getByRole('button', { name: 'Board' }).click();
    await expect(app.homeTasks.filter({ hasText: 'Orders need pagination' })).toHaveJSProperty('tagName', 'ARTICLE');
  });

  test('E-10 the buttons of a task open its issue and its request at the right, the issue first; pressed again, they close', async ({
    app,
    project,
  }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const projectId = await app.addProject(shop.dir);
    const withRequest = await issueTask(app, projectId, '#12');
    withPull(shop, withRequest, 128, pullTemplate({ checks: 'passed' }));
    const without = await issueTask(app, projectId, '#13');
    await app.openHome();

    const first = app.homeTasks.filter({ hasText: 'Login allows unlimited attempts' });
    const second = app.homeTasks.filter({ hasText: 'Orders need pagination' });
    const issueOf = (card: typeof first, key: string) =>
      card.getByRole('button', { name: `Open issue ${key} at the right` });
    const requestOf = first.getByRole('button', { name: 'Open pull request #128 at the right' });
    const issuePanel = app.page.getByRole('complementary', { name: /^Details of issue / });
    const requestPanel = app.page.getByRole('complementary', { name: /^Details of request / });
    // A task has a button for each of its issue and its request it has: no request, no button for one.
    await expect(issueOf(first, '#12')).toHaveText('#12');
    await expect(requestOf).toHaveText('PR #128');
    await expect(second.getByRole('button', { name: /^Open pull request/ })).toHaveCount(0);
    await expect(issueOf(second, '#13')).toHaveAttribute('aria-pressed', 'false');

    // The request first, then the issue: both are open, and the issue stands before the request.
    await requestOf.click();
    await expect(requestPanel.getByRole('heading', { level: 2 })).toHaveText('TITLE');
    await issueOf(first, '#12').click();
    await expect(issuePanel.getByRole('heading', { level: 2 })).toHaveText('Login allows unlimited attempts');
    await expect(issueOf(first, '#12')).toHaveAttribute('aria-pressed', 'true');
    await expect(requestOf).toHaveAttribute('aria-pressed', 'true');
    expect((await issuePanel.boundingBox())!.x).toBeLessThan((await requestPanel.boundingBox())!.x);
    // The panel of the issue leads to its task.
    await expect(issuePanel.getByRole('link', { name: 'Open task' })).toHaveAttribute(
      'href',
      `#/task/${withRequest.id}/code`,
    );

    // Another task's issue takes the place of the open one; the request stays.
    await issueOf(second, '#13').click();
    await expect(issuePanel.getByRole('heading', { level: 2 })).toHaveText('Orders need pagination');
    await expect(issueOf(second, '#13')).toHaveAttribute('aria-pressed', 'true');
    await expect(app.page.getByRole('button', { name: 'Open issue #12 at the right' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(requestPanel).toBeVisible();

    // Pressed again, a button closes its own preview and leaves the other; Escape closes the newest, × the other.
    await requestOf.click();
    await expect(requestPanel).toHaveCount(0);
    await expect(requestOf).toHaveAttribute('aria-pressed', 'false');
    await expect(issuePanel).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(issuePanel).toHaveCount(0);
    await requestOf.click();
    await requestPanel.getByRole('button', { name: 'Close the request' }).click();
    await expect(requestPanel).toHaveCount(0);

    // With both open the board makes room: the columns with least in them fold to a rail, and a rail opens
    // again, folding another. Closed, every column is back.
    await issueOf(first, '#12').click();
    await requestOf.click();
    await expect(app.page.getByRole('button', { name: 'Unfold Working: 0 tasks' })).toBeVisible();
    await app.page.getByRole('button', { name: 'Unfold Done today: 0 tasks' }).click();
    await expect(app.columnCount('Done today')).toHaveText('Done today 0');
    await expect(app.page.getByRole('button', { name: 'Unfold Ready to merge: 1 task' })).toBeVisible();
    await app.page.keyboard.press('Escape');
    await app.page.keyboard.press('Escape');
    await expect(app.page.locator('.home-col-title')).toHaveCount(4);

    // The same buttons are on the rows of the list. The name of a task still opens the task.
    await app.page.getByRole('group', { name: 'Show the tasks as' }).getByRole('button', { name: 'List' }).click();
    const row = app.homeTasks.filter({ hasText: 'Login allows unlimited attempts' });
    await row.getByRole('button', { name: 'Open issue #12 at the right' }).click();
    await row.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    await expect(issuePanel).toBeVisible();
    await expect(requestPanel).toBeVisible();
    expect((await issuePanel.boundingBox())!.x).toBeLessThan((await requestPanel.boundingBox())!.x);
    await row.getByRole('link', { name: 'Login allows unlimited attempts' }).click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${withRequest.id}/code$`));
    expect(without.id).not.toBe(withRequest.id);
  });

  test('E-11 in a narrow window only the newest preview stays open', async ({ app, project }) => {
    const shop = await project({ remote: 'github', issues: ISSUES });
    const projectId = await app.addProject(shop.dir);
    const task = await issueTask(app, projectId, '#12');
    withPull(shop, task, 128, pullTemplate({ checks: 'passed' }));
    await app.page.setViewportSize({ width: 1100, height: 800 });
    await app.openHome();
    const card = app.homeTasks.filter({ hasText: 'Login allows unlimited attempts' });
    await card.getByRole('button', { name: 'Open issue #12 at the right' }).click();
    await card.getByRole('button', { name: 'Open pull request #128 at the right' }).click();
    await expect(app.page.getByRole('complementary', { name: /^Details of request / })).toBeVisible();
    await expect(app.page.getByRole('complementary', { name: /^Details of issue / })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Open issue #12 at the right' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    // Wide enough again, both stay.
    await app.page.setViewportSize({ width: 1440, height: 900 });
    await card.getByRole('button', { name: 'Open issue #12 at the right' }).click();
    await expect(app.page.getByRole('complementary', { name: /^Details of issue / })).toBeVisible();
    await expect(app.page.getByRole('complementary', { name: /^Details of request / })).toBeVisible();
  });
});

test.describe('Home', () => {
  test('B-01 C-01 a task from another folder: the folder becomes a project and the answer comes in pieces', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const title = unique('Describe the limiter');
    await app.openHome();
    await app.createTask({ text: title, folder: shop.dir });

    // The folder is a project now, named after the folder; the task is named after its first line.
    await expect(app.page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    await expect(app.page.locator('.subbar').getByText(shop.name, { exact: true })).toBeVisible();
    await expect(app.conversation.getByText(title, { exact: true })).toBeVisible();
    await expect(app.answers).toHaveText([PLAIN_ANSWER]);
    await expect(app.conversation.getByText('Your turn', { exact: true })).toBeVisible();

    // The next answer is watched as it grows: it arrives word by word, not in one piece.
    await app.conversation.evaluate((pane) => {
      const lengths: number[] = [];
      (window as unknown as { answerLengths: number[] }).answerLengths = lengths;
      new MutationObserver(() => {
        // The first turn is one line once the next message is taken: what is said after that is the new answer.
        if (!pane.querySelector('.feed > .turn')) return;
        const said = pane.querySelectorAll('article p');
        if (said.length === 0) return;
        const length = said[said.length - 1]!.textContent.length;
        if (lengths[lengths.length - 1] !== length) lengths.push(length);
      }).observe(pane, { subtree: true, childList: true, characterData: true });
    });
    await app.say('Say it once more');
    await expect(app.turn(title)).toContainText(`Practice agent: ${PLAIN_ANSWER}`);
    await expect(app.answers).toHaveText([PLAIN_ANSWER]);
    const lengths = await app.page.evaluate(() => (window as unknown as { answerLengths: number[] }).answerLengths);
    expect(lengths.length).toBeGreaterThan(5);
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b));
    expect(lengths[lengths.length - 1]).toBe(PLAIN_ANSWER.length);

    // The project can be picked for the next task, and stands in the rail.
    await app.goHome();
    await expect(app.page.getByLabel('Project', { exact: true }).getByRole('option', { name: shop.name })).toHaveCount(
      1,
    );
    await expect(app.rail.getByText(shop.name, { exact: true })).toBeVisible();
  });

  test('B-02 B-03 the same folder twice is one project; a folder that is not there is refused', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.goHome();
    await app.createTask({ text: unique('Describe it again'), folder: shop.dir });
    await app.goHome();
    await expect(app.page.getByLabel('Project', { exact: true }).getByRole('option', { name: shop.name })).toHaveCount(
      1,
    );

    const missing = path.join(shop.dir, 'no-such-folder');
    await app.page.getByRole('textbox', { name: 'New task' }).fill(unique('Describe nothing'));
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
    await app.page.getByLabel('Folder of the new project').fill(missing);
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(app.page.getByRole('alert')).toContainText(`No such folder: ${missing}`);
    await expect(app.page).toHaveURL(/#\/$/);

    // Nothing to describe is refused before the core is asked.
    await app.page.getByRole('textbox', { name: 'New task' }).fill('   ');
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(app.page.getByRole('alert')).toHaveText('Describe the task first.');
  });

  test('E-02 the question of an agent is answered from Home: allowed and refused', async ({ app, project }) => {
    const shop = await project();
    const allowed = unique('Change the limit');
    const refused = unique('Change the limit back');
    await app.openHome();
    const allowedId = await app.createTask({ text: allowed, folder: shop.dir, until: 'question' });
    await app.goHome();
    const refusedId = await app.createTask({ text: refused, project: shop.name, until: 'question' });
    await app.goHome();

    const card = (title: string) => app.page.getByRole('article').filter({ hasText: title });
    await expect(card(allowed)).toContainText('Practice agent asks before it acts');
    await expect(card(allowed)).toContainText(`Edit ${DEMO_FILE}`);
    await expect(card(allowed).getByRole('link', { name: 'Open' })).toBeVisible();

    await card(allowed).getByRole('button', { name: 'Allow this edit' }).click();
    // Answered, it asks no more: the card stays, and says it is the user's turn once the agent is done.
    await expect(app.tasksAt('Asks you').filter({ hasText: allowed })).toHaveCount(0);
    await expect(app.stageRow('Your turn', allowed)).toContainText('Done. The limit now comes from config');
    expect(readIn(await app.folderOf(allowedId), DEMO_FILE)).toContain(AGENT_LINE);

    await card(refused).getByRole('button', { name: 'Do not edit' }).click();
    await expect(app.tasksAt('Asks you').filter({ hasText: refused })).toHaveCount(0);
    await expect(app.stageRow('Your turn', refused)).toContainText('I left the file as it was');
    expect(readIn(await app.folderOf(refusedId), DEMO_FILE)).toBe(DEMO_TEXT);

    // The task itself tells the same story as if the answer had been given there.
    await app.stageRow('Your turn', allowed).getByRole('link', { name: allowed }).click();
    await expect(app.conversation.getByText(`You answered “Allow this edit” to: Edit ${DEMO_FILE}.`)).toBeVisible();
  });

  test('E-08 C-11 a finished task says where it stopped, and Archive takes it off every list', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const title = unique('Describe the limiter');
    await app.openHome();
    const taskId = await app.createTask({ text: title, folder: shop.dir });
    const folder = await app.folderOf(taskId);
    await app.goHome();

    const row = app.stageRow('Your turn', title);
    await expect(row).toContainText(shop.name);
    await expect(row).toContainText('just now: The limiter allows five attempts a minute');
    await expect(row.getByRole('link', { name: 'Reply' })).toHaveAttribute('href', `#/task/${taskId}/code`);
    await expect(app.rail.getByRole('link', { name: `${title}: your turn` })).toBeVisible();

    await row.getByRole('button', { name: 'Archive' }).click();
    await expect(app.page.getByRole('main').getByRole('link', { name: title })).toBeHidden();
    await expect(app.rail.getByRole('link', { name: `${title}: your turn` })).toBeHidden();
    const left = await app.core.request<{ id: string }[]>('tasks.list');
    expect(left.map((task) => task.id)).not.toContain(taskId);
    // Archiving keeps the working copy; only finishing a merge removes it.
    expect(existsSync(folder)).toBe(true);

    await app.page.goto(`${app.core.url}/#/task/${taskId}/code`);
    await expect(app.page.getByRole('heading', { name: 'This task is not here' })).toBeVisible();
    await app.page.getByRole('link', { name: 'Go to Home' }).click();
    await expect(app.page.getByRole('textbox', { name: 'New task' })).toBeVisible();
  });
});
