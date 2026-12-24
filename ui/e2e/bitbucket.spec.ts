import { existsSync } from 'node:fs';
import { BITBUCKET_EMAIL, BITBUCKET_TOKEN, startBitbucket, type FakeBitbucket } from './support/bitbucket';
import { DEMO_FILE, DEMO_TEXT, expect, test, unique, writeIn, type App } from './support/fixtures';

const pipeline = (app: App) => app.page.getByRole('region', { name: 'Pipeline' });

test.describe('A project on Bitbucket', () => {
  test.use({ freshCore: true });
  let bitbucket: FakeBitbucket;
  test.beforeEach(async () => {
    bitbucket = await startBitbucket();
  });
  test.afterEach(() => {
    bitbucket.server.closeAllConnections();
    bitbucket.server.close();
  });

  test('BB-01 BB-02 BB-03 it is connected where it is first missed, a token it does not take is not kept, and Issues says it keeps none', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project({ remote: 'bitbucket' });
    await app.openHome();
    await app.createTask({ text: unique('Limit logins'), folder: shop.dir });
    await app.showView('Changes');
    await app.showChanges('Pushed');
    const wanted = app.request.getByRole('group', { name: 'Bitbucket is not connected' });
    await expect(wanted).toContainText('Bitbucket is not connected at bitbucket.org, where this project lives.');
    await expect(app.request.getByRole('heading', { name: 'Pull request' })).toBeVisible();
    // One card says it; the pipeline's does not say it once more.
    await expect(pipeline(app)).toHaveCount(0);

    // The address is the one the project lives at. The cloud wants an e-mail, and says what the token must be allowed.
    await wanted.getByRole('button', { name: 'Connect Bitbucket' }).click();
    const address = wanted.getByLabel('Address of your Bitbucket');
    await expect(address).toHaveValue('https://bitbucket.org');
    await expect(wanted).toContainText('write:pullrequest:bitbucket');
    await wanted.getByLabel('API token').fill('typed');
    await wanted.getByRole('button', { name: 'Connect Bitbucket' }).click();
    await expect(wanted.getByRole('alert')).toContainText('Give the e-mail of the Atlassian account');

    // A server of the company's own takes a token by itself.
    await address.fill(`${bitbucket.url}/projects/SHOP`);
    await expect(wanted.getByLabel('E-mail of your Atlassian account')).toHaveCount(0);
    const token = wanted.getByLabel('HTTP access token');
    await token.fill('wrong');
    await token.press('Enter');
    await expect(wanted.getByRole('alert')).toContainText('Bitbucket did not accept the token.');
    const status = async () =>
      (await core.request<{ bitbucket: { connected: boolean } }>('integrations.status')).bitbucket.connected;
    expect(await status()).toBe(false);
    await token.fill(BITBUCKET_TOKEN);
    await token.press('Enter');
    // The card looks again by itself.
    await expect(wanted).toHaveCount(0);
    await expect(app.request).toContainText('none yet');
    await expect(app.request.getByRole('heading', { name: 'Pull request' })).toBeVisible();

    // Its issues are not there, which is said beside the way to where they are.
    await app.page.goto(`${core.url}/#/issues`);
    const section = app.page.locator('section', { has: app.page.getByRole('heading', { level: 2, name: shop.name }) });
    await expect(section).toContainText(`Bitbucket ${shop.slug} · no Linear team or Jira project is set`);
    await expect(section).toContainText('Bitbucket keeps no issues. Connect Linear or Jira to list them here.');
    await expect(section.getByRole('button', { name: 'Use a Linear team' })).toBeVisible();
    await expect(app.page.getByText('GitHub, Bitbucket are connected.')).toBeVisible();
    await app.page.getByRole('button', { name: 'Bitbucket settings' }).click();
    const card = app.page.getByRole('region', { name: 'Bitbucket', exact: true });
    await expect(card).toContainText(`Connected to Bitbucket as Ann Lee at ${bitbucket.url.replace('http://', '')}.`);
    await expect(app.page.locator('body')).not.toContainText(BITBUCKET_TOKEN);
    await card.getByRole('button', { name: 'Forget the token' }).click();
    await expect(card).toContainText('Connect Bitbucket to open pull requests');
    expect(await status()).toBe(false);
  });

  test('BB-04 BB-05 BB-06 a pull request is opened, its pipeline goes on past the step that waits, a comment is answered, and it is merged', async ({
    app,
    core,
    project,
  }) => {
    const typed = { url: bitbucket.url, email: BITBUCKET_EMAIL, token: BITBUCKET_TOKEN };
    await core.request('integrations.connectBitbucket', typed);
    const shop = await project({ remote: 'bitbucket' });
    await app.openHome();
    const task = await core.task(await app.createTask({ text: unique('Raise the limit'), folder: shop.dir }));
    writeIn(task.cwd, DEMO_FILE, DEMO_TEXT.replace('limit: 5,', 'limit: 6,'));
    await app.showView('Changes');
    await app.git.getByRole('radio', { name: 'Push and open a pull request' }).check();
    await app.git.getByRole('textbox', { name: 'Commit message' }).fill('Allow six attempts');
    await app.git.getByRole('button', { name: /^Commit 1 file/ }).click();
    await expect(app.request).toContainText('Number 7 · open');
    await expect(app.request.getByRole('link', { name: 'Open on Bitbucket' })).toHaveAttribute(
      'href',
      `https://bitbucket.org/${shop.slug}/pull-requests/7`,
    );
    expect(shop.remoteBranches()).toEqual([task.branch]);
    await expect(app.changesTab('PR #7')).toBeVisible();

    // The step that waits for a person takes two presses, and nothing is offered that Bitbucket cannot do.
    const run = pipeline(app).getByRole('group', { name: 'Pipeline #12', exact: true });
    await expect(run.getByRole('group', { name: 'Waits for you' })).toContainText('Deploy');
    await run.getByRole('button', { name: 'Start: Deploy', exact: true }).click();
    await run.getByRole('button', { name: 'Press again: Start: Deploy', exact: true }).click();
    await expect(run.getByRole('group', { name: 'Running' })).toContainText('Deploy');
    await expect(run.getByRole('button', { name: /Deploy$/ })).toHaveCount(0);
    await run.getByRole('button', { name: 'Stop: Pipeline #12', exact: true }).click();
    await run.getByRole('button', { name: 'Press again: Stop: Pipeline #12', exact: true }).click();
    await expect(run.getByRole('group', { name: 'Stopped' })).toContainText('Deploy');
    await expect(run.getByRole('button', { name: /Run (all|failed)? ?again/ })).toHaveCount(0);
    await expect(pipeline(app).getByRole('button', { name: /Run a new pipeline/ })).toBeVisible();

    const comment = app.request.locator('.review-comment');
    await expect(comment).toContainText(`${DEMO_FILE}, line 3`);
    await comment.getByRole('button', { name: 'Reply' }).click();
    await app.request.getByRole('textbox', { name: /^Reply to Bob Ray/ }).fill('It is what the docs say.');
    await app.request.getByRole('button', { name: 'Send the reply on Bitbucket' }).click();
    await expect.poll(() => bitbucket.replies).toEqual(['It is what the docs say.']);

    await app.request.getByRole('button', { name: 'Merge now' }).click();
    await expect(app.page.getByRole('textbox', { name: 'New task' })).toBeVisible();
    expect(existsSync(task.cwd)).toBe(false);
    expect(bitbucket.changed).toEqual([
      'POST pullrequests',
      'POST pipelines/{0a-1}/steps/{b-2}/start',
      'POST pipelines/{0a-1}/stopPipeline',
      'POST pullrequests/7/comments',
      'POST pullrequests/7/merge',
    ]);
  });
});
