import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type App } from './support/fixtures';

const TOKEN = 'sntryu_good';
/** The token the stand-in gives to a sign-in through the browser that was approved. */
const SIGNED_IN = 'signed_in';
/** The name the core of the tests signs in under (`AE_SENTRY_CLIENT`). */
const CLIENT = 'ae-tests';

const ISSUE = {
  id: '4001',
  shortId: 'SHOP-1A',
  title: 'TypeError: cart.user is undefined',
  culprit: 'submit(src/checkout/submit)',
  level: 'error',
  count: '1204',
  userCount: 87,
  firstSeen: '2026-11-01T08:00:00Z',
  lastSeen: '2026-11-13T17:40:12Z',
  permalink: 'https://acme.sentry.io/issues/4001/',
};

const EVENT = {
  tags: [{ key: 'release', value: '1.4.2' }],
  entries: [
    {
      type: 'exception',
      data: {
        values: [
          {
            type: 'TypeError',
            value: 'cart.user is undefined',
            stacktrace: {
              frames: [
                { filename: 'node_modules/express/lib/router.js', function: 'handle', lineNo: 280, inApp: false },
                {
                  filename: 'src/checkout/submit.ts',
                  function: 'submit',
                  lineNo: 42,
                  colNo: 17,
                  inApp: true,
                  context: [
                    [41, '  const cart = await load();'],
                    [42, '  return cart.user.id;'],
                  ],
                },
              ],
            },
          },
        ],
      },
    },
  ],
};

/** What the stand-in answers to each address it knows, for whoever shows the token. */
const ANSWERS: Record<string, unknown> = {
  '/api/0/organizations/': [{ slug: 'acme', name: 'Acme' }],
  '/api/0/organizations/acme/': { slug: 'acme' },
  '/api/0/organizations/acme/projects/': [
    { slug: 'shop-web', name: 'Shop web' },
    { slug: 'shop-api', name: 'Shop API' },
  ],
  '/api/0/projects/acme/shop-web/issues/': [ISSUE],
  '/api/0/organizations/acme/issues/4001/': ISSUE,
  '/api/0/organizations/acme/issues/4001/events/latest/': EVENT,
};

type StandIn = {
  url: string;
  server: Server;
  /** What the user does on Sentry's page of a sign-in: from then on the one who waits is given a token. */
  approve: () => void;
};

/**
 * A server of the test's own that answers as Sentry does, and signs in through the browser as
 * Sentry documents it (RFC 8628). The real one is never reached.
 */
async function startSentry(): Promise<StandIn> {
  let approved = false;
  const server = createServer((request, response) => {
    const path = (request.url ?? '').split('?')[0]!;
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'POST') {
      let sent = '';
      request.on('data', (chunk) => (sent += String(chunk)));
      request.on('end', () => {
        const form = new URLSearchParams(sent);
        if (form.get('client_id') !== CLIENT) return answer(400, { error: 'invalid_client' });
        if (path === '/oauth/device/code/') {
          return answer(200, {
            device_code: 'device-1',
            user_code: 'ABCD-EFGH',
            verification_uri: `${url}/oauth/device/`,
            verification_uri_complete: `${url}/oauth/device/?user_code=ABCD-EFGH`,
            expires_in: 600,
            interval: 1,
          });
        }
        if (path === '/oauth/token/' && form.get('device_code') === 'device-1') {
          return approved
            ? answer(200, { access_token: SIGNED_IN, refresh_token: 'renew-1' })
            : answer(400, { error: 'authorization_pending' });
        }
        answer(400, { error: 'invalid_grant' });
      });
      return;
    }
    // The page a sign-in is approved on: the test approves by `approve`, so it only has to be there.
    if (path === '/oauth/device/') {
      response.writeHead(200, { 'content-type': 'text/html' });
      return response.end('<title>Sentry</title><p>Approve the sign-in.</p>');
    }
    const known = ANSWERS[path];
    const shown = request.headers.authorization;
    const let_in = shown === `Bearer ${TOKEN}` || shown === `Bearer ${SIGNED_IN}`;
    const status = !let_in ? 401 : known === undefined ? 404 : 200;
    answer(status, status === 200 ? known : { detail: 'no' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server,
    approve: () => {
      approved = true;
    },
  };
}

const card = (app: App) => app.page.getByRole('region', { name: 'Sentry', exact: true });

test.describe('Errors from Sentry', () => {
  test.use({ freshCore: true });
  let sentry: StandIn;
  test.beforeEach(async () => {
    sentry = await startSentry();
  });
  test.afterEach(async () => {
    await new Promise((resolve) => sentry.server.close(resolve));
  });

  test('SE-01 SE-02 SE-03 Sentry is connected with a token that is tried, a project is joined, and an error becomes a task with its stack trace', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    await app.page.goto(`${app.core.url}/#/issues`);
    // Its card opens from the sources at the left, where Sentry says it is not connected.
    await expect(card(app)).toHaveCount(0);
    await expect(app.page.getByRole('complementary', { name: 'Sources and filters' })).toContainText(
      'Not connected. Its errors become tasks, stack trace and all. Sentry is only read.',
    );
    await app.page.getByRole('button', { name: 'Show how to connect Sentry' }).click();

    // The organization may be given as the address of any page of it: its name is read out of that.
    // A token Sentry does not take is said to be one, and nothing is connected.
    await card(app).getByText('A Sentry of your own, or a certain organization').click();
    await card(app).getByLabel('Sentry organization').fill('https://acme.sentry.io/issues/?project=1');
    await card(app).getByLabel('Address of your own Sentry').fill(sentry.url);
    await card(app).getByLabel('Paste the token here').fill('sntryu_bad');
    await card(app).getByRole('button', { name: 'Connect Sentry' }).click();
    await expect(app.page.getByRole('alert').filter({ hasText: 'Sentry did not accept the token' })).toBeVisible();
    await card(app).getByLabel('Paste the token here').fill(TOKEN);
    await card(app).getByRole('button', { name: 'Connect Sentry' }).click();
    await expect(card(app)).toContainText(`Connected to Sentry, organization acme at ${sentry.url}.`);
    // The token is on this computer and nowhere on the page.
    await expect(app.page.locator('body')).not.toContainText(TOKEN);

    // Each project is joined to one of Sentry's, picked from the organization's own. Connecting
    // put the errors on show, so the way to that is not looked for at the foot of the screen.
    const errors = app.page.getByRole('region', { name: `Errors of ${shop.name} in Sentry` });
    await expect(errors).toContainText('not joined to a project of Sentry yet');
    await errors.getByRole('button', { name: 'Pick its Sentry project' }).click();
    await errors.getByRole('combobox', { name: `Sentry project for ${shop.name}` }).selectOption('shop-web');
    await errors.getByRole('button', { name: 'Save' }).click();
    await expect(errors).toContainText('Errors in Sentry · shop-web · 1 unresolved');
    const row = errors.locator('.issue-row', { hasText: 'SHOP-1A' });
    await expect(row).toContainText('TypeError: cart.user is undefined');
    await expect(row).toContainText('1,204 times, 87 users');
    await expect(row.getByRole('link', { name: 'SHOP-1A' })).toHaveAttribute('href', ISSUE.permalink);

    // The search of the screen looks through the errors too: by name, and by where the error happens.
    const search = app.page.getByRole('searchbox', { name: 'Search the issues' });
    await search.fill('nothing like it');
    await expect(row).toHaveCount(0);
    await expect(errors).toContainText('0 of 1 unresolved');
    await expect(errors).toContainText('Nothing here matches “nothing like it”.');
    await search.fill('typeerror cart');
    await expect(row).toBeVisible();
    await search.fill('');
    await expect(errors).toContainText('· 1 unresolved');

    // Started, it is a task whose first message is the error as a person would look it up.
    await row.getByRole('button', { name: 'Start a task for SHOP-1A' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    const said = app.conversation.locator('.bubble').first();
    await expect(said).toContainText('This is Sentry issue SHOP-1A');
    await expect(said).toContainText('It happened 1204 times to 87 users');
    await expect(said).toContainText('at submit (src/checkout/submit.ts:42:17)');
    await expect(said).toContainText('return cart.user.id;');

    // On the list it has its task now, and "Without a task" leaves it out.
    await app.page.goto(`${app.core.url}/#/issues`);
    await expect(row.getByRole('link', { name: 'Open task' })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Start a task for SHOP-1A' })).toHaveCount(0);
    await app.page.getByRole('button', { name: 'Without a task' }).click();
    await expect(errors).toContainText('Every unresolved error has a task.');

    // Forgetting the token takes the lists away; the form is back. Connected, the card opens from "Settings".
    await app.page.getByRole('button', { name: 'Sentry settings' }).click();
    await card(app).getByRole('button', { name: 'Forget the token' }).click();
    await expect(card(app).getByRole('button', { name: 'Connect Sentry' })).toBeVisible();
    await expect(errors).toHaveCount(0);
  });

  test('SE-05 SE-06 SE-07 the card of Sentry opens from the sources over the lists and says the steps, a token alone finds the organization, and a sign-in through the browser needs nothing typed', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    await app.page.goto(`${app.core.url}/#/issues`);
    await app.page.getByRole('button', { name: 'Show how to connect Sentry' }).click();

    // Not connected, the card says what Sentry is for here and what to do, a step at a time. It
    // stands above the lists of issues, not under them.
    await expect(card(app)).toContainText('Connect Sentry to see the errors of your running app here');
    await expect(card(app).getByRole('listitem')).toHaveCount(2);
    // The number of a step stands in front of what the step begins with, never over it:
    // the first step begins with a button.
    const inFront = await card(app)
      .getByRole('listitem')
      .evaluateAll((steps) =>
        steps.map(
          (step) =>
            step.querySelector('.connect-row')!.getBoundingClientRect().left - step.getBoundingClientRect().left,
        ),
      );
    for (const room of inFront) expect(room).toBeGreaterThan(10);
    await expect(card(app).getByRole('listitem').first()).toContainText(
      'Give it Read for Project, Issue & Event and Organization',
    );
    const lists = app.page.locator('section.stage').first();
    const above = await card(app).evaluate(
      (one, other) => !other || !!(one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING),
      await lists.elementHandle({ timeout: 2000 }).catch(() => null),
    );
    expect(above).toBe(true);
    // The token is made at Sentry's own, or at the user's when they named theirs.
    const tokens = card(app).getByRole('link', { name: 'Open Sentry' });
    await expect(tokens).toHaveAttribute('href', 'https://sentry.io/settings/account/api/auth-tokens/');
    await card(app).getByText('A Sentry of your own, or a certain organization').click();
    await card(app).getByLabel('Address of your own Sentry').fill(sentry.url);
    await expect(tokens).toHaveAttribute('href', `${sentry.url}/settings/account/api/auth-tokens/`);

    // A token is all that is pasted: the organization it sees is found by it.
    await card(app).getByLabel('Paste the token here').fill(TOKEN);
    await card(app).getByRole('button', { name: 'Connect Sentry' }).click();
    await expect(card(app)).toContainText(
      `Connected to Sentry, organization acme at ${sentry.url}. The token is kept on this computer.`,
    );
    await expect(app.page.locator('.issues-status')).toContainText('Sentry');
    // Connected with no project joined yet, the card leads to where they are joined.
    await card(app).getByRole('button', { name: 'Pick the Sentry projects' }).click();
    await expect(app.page.getByRole('region', { name: `Errors of ${shop.name} in Sentry` })).toBeVisible();
    await card(app).getByRole('button', { name: 'Forget the token' }).click();

    // Signing in: Sentry opens in the browser with a code, and the card says the same code and waits.
    const opened = app.page.waitForEvent('popup');
    await card(app).getByRole('button', { name: 'Sign in with Sentry' }).click();
    const waiting = card(app).getByRole('status');
    await expect(waiting).toContainText('Sentry is open in your browser and shows the code ABCD-EFGH.');
    const page = `${sentry.url}/oauth/device/?user_code=ABCD-EFGH`;
    await expect(waiting.getByRole('link', { name: 'Open Sentry again' })).toHaveAttribute('href', page);
    const popup = await opened;
    expect(popup.url()).toBe(page);
    await popup.close();
    // Given up, the steps are back; begun again and approved in Sentry, it connects by itself.
    await waiting.getByRole('button', { name: 'Cancel' }).click();
    await expect(card(app).getByRole('button', { name: 'Sign in with Sentry' })).toBeVisible();
    const again = app.page.waitForEvent('popup');
    await card(app).getByRole('button', { name: 'Sign in with Sentry' }).click();
    await (await again).close();
    await expect(waiting).toBeVisible();
    sentry.approve();
    await expect(card(app)).toContainText(
      `Connected to Sentry, organization acme at ${sentry.url}. You signed in through your browser.`,
    );
    await expect(app.page.locator('body')).not.toContainText(SIGNED_IN);
    await card(app).getByRole('button', { name: 'Sign out of Sentry' }).click();
    await expect(card(app).getByRole('button', { name: 'Sign in with Sentry' })).toBeVisible();
  });
});
