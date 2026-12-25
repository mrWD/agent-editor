import { expect, test, type App } from './support/fixtures';
import { JIRA_TOKEN, startJira, type FakeJira } from './support/jira';
import { openStarted } from './support/issueTasks';

const card = (app: App) => app.page.getByRole('region', { name: 'Jira', exact: true });
const mine = (app: App) => app.page.getByRole('region', { name: 'Assigned to you in Jira' });

test.describe('Issues of Jira', () => {
  test.use({ freshCore: true });
  let jira: FakeJira;
  test.beforeAll(async () => {
    jira = await startJira();
  });
  test.beforeEach(() => {
    for (const key of Object.keys(jira.status)) delete jira.status[key];
  });
  test.afterAll(() => {
    jira.server.closeAllConnections();
    jira.server.close();
  });

  test('JR-01 JR-02 Jira is connected from its card with what its kind wants, and a token it does not take is not kept', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    await app.page.goto(`${core.url}/#/issues`);
    await app.page.getByRole('button', { name: 'Show how to connect Jira' }).click();
    await expect(card(app)).toContainText('Connect Jira to see the issues assigned to you and start tasks from them.');
    // Of the cloud the e-mail is asked for as well, and where its tokens are made is one press away.
    const address = card(app).getByLabel('Address of your Jira');
    await address.fill('https://acme.atlassian.net/jira/your-work');
    await expect(card(app).getByLabel('E-mail of your Atlassian account')).toBeVisible();
    await expect(card(app).getByRole('link', { name: 'Atlassian’s page of API tokens' })).toHaveAttribute(
      'href',
      'https://id.atlassian.com/manage-profile/security/api-tokens',
    );
    await card(app).getByLabel('API token').fill('typed');
    await card(app).getByRole('button', { name: 'Connect Jira' }).click();
    await expect(app.page.getByRole('alert')).toContainText('Give the e-mail of the Atlassian account');

    // A server of the company's own takes a token by itself.
    await address.fill(`${jira.url}/browse/APP-1`);
    await expect(card(app).getByLabel('E-mail of your Atlassian account')).toHaveCount(0);
    await expect(card(app)).toContainText('Personal Access Tokens');
    const token = card(app).getByLabel('Personal access token');
    await token.fill('wrong');
    await token.press('Enter');
    await expect(app.page.getByRole('alert')).toContainText('Jira did not accept the token.');
    await expect(address).toHaveValue(`${jira.url}/browse/APP-1`);
    const status = () => core.request<{ jira: { connected: boolean; url: string | null } }>('integrations.status');
    expect((await status()).jira.connected).toBe(false);

    await token.fill(JIRA_TOKEN);
    await card(app).getByRole('button', { name: 'Connect Jira' }).click();
    await expect(card(app)).toContainText(`Connected to Jira as Ann Lee at ${jira.url.replace('http://', '')}.`);
    await expect(app.page.getByText('GitHub, Jira are connected.')).toBeVisible();
    await expect(mine(app).locator('.issue-row')).toHaveCount(2);
    expect((await status()).jira).toEqual({ connected: true, url: jira.url });
    await expect(app.page.locator('body')).not.toContainText(JIRA_TOKEN);

    await card(app).getByRole('button', { name: 'Forget the token' }).click();
    await expect(mine(app)).toHaveCount(0);
    await expect(card(app)).toContainText('Connect Jira to see the issues');
  });

  test('JR-03 JR-04 JR-05 a project takes its issues from a project of Jira, one is read here whole, and starting it moves it there', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    await core.request('integrations.connectJira', { url: jira.url, email: '', token: JIRA_TOKEN });
    await app.page.goto(`${core.url}/#/issues`);
    const section = app.page.locator('section', {
      has: app.page.getByRole('heading', { level: 2, name: shop.name }),
    });
    await expect(section).toContainText('no Linear team or Jira project is set');
    await section.getByRole('button', { name: 'Use a Jira project' }).click();
    await section.getByLabel(`Jira project for ${shop.name}`).selectOption({ label: 'The app (APP)' });
    await section.getByRole('button', { name: 'Save' }).click();
    await expect(section).toContainText('Jira project APP · 2 open');
    await expect(section.getByRole('button', { name: 'Change the Jira project' })).toBeVisible();
    // The sources at the left count the same issues, each by where it is from.
    const sources = app.page.getByRole('group', { name: 'Which list to show' });
    await expect(sources.getByRole('button', { name: /Assigned to you/ })).toContainText('Jira');
    await expect(sources.getByRole('button', { name: new RegExp(shop.name) })).toContainText('Jira APP');

    // The markup of Jira is read as it is meant, with the picture, which the core fetches.
    const row = section.locator('.issue-row', { hasText: 'APP-214' });
    await expect(row).toContainText('High');
    await row.getByRole('button', { name: 'Open issue APP-214 at the right' }).click();
    const side = app.page.getByRole('complementary', { name: /^Details of issue / });
    await expect(side.getByRole('heading', { name: 'What is wrong' })).toBeVisible();
    await expect(side.locator('.md li')).toHaveText(['Open the sign-in page', 'Try ten passwords']);
    await expect(side.getByRole('columnheader', { name: 'Tries' })).toBeVisible();
    await expect(side.locator('.md pre')).toContainText('const limit = Infinity;');
    await expect
      .poll(() => side.getByRole('img', { name: 'shot.png' }).evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(1);
    await side.getByRole('tab', { name: /^Comments/ }).click();
    await expect(side).toContainText('@Ann Lee five a minute is enough.');
    await expect(side.getByRole('link', { name: /Open in Jira/ })).toHaveAttribute(
      'href',
      `${jira.url}/browse/APP-214`,
    );
    await app.page.keyboard.press('Escape');

    // Started from the user's own list: the row of the project knows the task as well.
    const own = mine(app).locator('.issue-row', { hasText: 'APP-214' });
    await own.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(row.getByRole('link', { name: 'Open task' })).toBeVisible();
    await openStarted(app, own);
    await expect(app.page.getByText('The issue is now “In Progress” in Jira.')).toBeVisible();
    expect(jira.status).toEqual({ 'APP-214': 'In Progress' });
  });

  test('JR-06 on the board and in the search an issue of Jira is one issue, by the name of its tracker', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const { id } = await core.request<{ id: string }>('projects.add', { path: shop.dir });
    await core.request('integrations.connectJira', { url: jira.url, email: '', token: JIRA_TOKEN });
    await core.request('integrations.setJiraProject', { projectId: id, key: 'APP' });
    await app.page.goto(`${core.url}/#/issues`);
    await app.page.getByRole('button', { name: 'Board' }).click();
    const free = app.page.getByRole('region', { name: /No task yet/ });
    // APP-214 is in the project's list and among the user's own: the board has it once.
    await expect(free.locator('.issue-row')).toHaveCount(3);
    await expect(app.page.getByRole('group', { name: 'Sources' })).toContainText('Jira');
    await app.page.getByRole('combobox', { name: 'Source' }).selectOption({ label: 'Assigned to you in Jira' });
    await expect(free.locator('.issue-row')).toHaveCount(2);

    await app.openSearch();
    await app.searchBox.fill('rotate');
    const hit = app.palette.getByRole('button').filter({ hasText: 'Rotate the keys' });
    await expect(hit).toContainText('Jira');
    await hit.click();
    await expect(app.page.getByRole('complementary', { name: /^Details of issue / })).toContainText('Rotate the keys');
  });
});
