import AxeBuilder from '@axe-core/playwright';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { APP_FILE, expect, test } from './support/fixtures';
import {
  BARE_PAGE,
  BUILT_PAGE,
  FILE_PAGE,
  mended,
  openSeo,
  PICTURES_PAGE,
  startSite,
  TEA_FILES,
  WHOLE_PAGE,
  type Site,
} from './support/seoPages';

/**
 * The SEO check of the page a task's Preview shows. Every test serves its own site, and closes it.
 */
test.describe('The SEO of a page in the Preview', () => {
  const sites: Site[] = [];
  /** Starts a site that is closed when the test ends. */
  const site = async (...given: Parameters<typeof startSite>) => {
    const started = await startSite(...given);
    sites.push(started);
    return started;
  };
  test.afterEach(async () => {
    await Promise.all(sites.splice(0).map((one) => one.close()));
  });

  test('SEO-01 the number on the button is that of the findings of the page on show, and a press lists them', async ({
    app,
    project,
  }) => {
    const shop = await site((at) => (at === '/tea' ? WHOLE_PAGE : null));
    const { preview, seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');

    // Nobody pressed anything: the page in the frame was checked when it loaded.
    await expect(seo.count).toHaveText('5');
    await expect(seo.button).toHaveAttribute('aria-pressed', 'false');
    await expect(seo.panel).toHaveCount(0);

    await seo.button.click();
    await expect(seo.headline).toHaveText('5 things to fix on /tea: 1 error, 4 warnings');
    await expect(seo.read).toContainText('The page as it stands after its scripts ran, on phone 320.');
    await expect(seo.read).toContainText(/Asked as a browser, the server answered 200: a page of \d+ bytes\./);
    await expect(seo.against).toContainText('No base is known to compare with, so the findings are shown as they are.');

    // Each says whether it is an error or a warning, what is wrong, and on which tag.
    const findings = seo.list('Findings');
    await expect(findings).toHaveCount(5);
    await expect(findings.nth(0)).toContainText(
      `WarningThe title is 8 characters long: “Tea shop”. Under 15 it says little in a list of results.<title data-source="${APP_FILE}:5:3">`,
    );
    await expect(findings.nth(1)).toContainText('WarningThe page has no description');
    await expect(findings.nth(2)).toContainText(
      'WarningThe headings skip a level: <h3> “Cups” comes right under <h1> “Green tea”.',
    );
    await expect(findings.nth(3)).toContainText('WarningA picture has no description (alt): /leaf.png.');
    await expect(findings.nth(4)).toContainText('ErrorThe page has no meta name="viewport"');
    // Names of tags are shown as code, not with the marks the sentence came with.
    await expect(findings.nth(3).locator('code', { hasText: /^alt$/ })).toBeVisible();

    // The check goes by the frame that is open: without the phone, the tablet's page is read.
    await preview.openWidths();
    await preview.chip(320).click();
    await expect(seo.read).toContainText('on tablet 768.');
    await expect(seo.count).toHaveText('5');

    // The list closes with the button; the number stays.
    await seo.button.click();
    await expect(seo.panel).toHaveCount(0);
    await expect(seo.count).toHaveText('5');
  });

  test('SEO-02 a finding leads to the file and line its tag was written in, and says so when none is known', async ({
    app,
    project,
  }) => {
    const shop = await site((at) => (at === '/tea' ? WHOLE_PAGE : null));
    const { seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await seo.button.click();

    // The tag itself was marked by the build: its own file and line.
    const title = seo.finding('The title is 8 characters long');
    await expect(title.getByRole('button', { name: `Open ${APP_FILE}:5` })).toBeVisible();
    await expect(title).not.toContainText('Around it');
    // What is missing has no tag: the place is that of the head it would be written in, and is said to be near.
    const description = seo.finding('The page has no description');
    await expect(description).toContainText(`Around it:Open ${APP_FILE}:3`);
    // Nothing marked this heading, nothing around it, and its words are in no file: no place is made up.
    const heading = seo.finding('The headings skip a level');
    await expect(heading).toContainText("No file is known: “Cups” is in none of the task's files.");
    await expect(heading.getByRole('button', { name: /^Open / })).toHaveCount(0);

    await seo
      .finding('A picture has no description')
      .getByRole('button', { name: 'Open src/limits/config.ts:1' })
      .click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.tab('config.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 1, column \d+$/)).toBeVisible();

    // Back in the Preview the list is as it was left, and the next finding opens its own place.
    await app.showView('Preview');
    await expect(seo.headline).toHaveText('5 things to fix on /tea: 1 error, 4 warnings');
    await title.getByRole('button', { name: `Open ${APP_FILE}:5` }).click();
    await expect(app.tab('app.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 5, column \d+$/)).toBeVisible();
  });

  test('SEO-03 a static page that is a file of the task has its findings on the lines of that file', async ({
    app,
    project,
  }) => {
    // The site serves whatever lies in the folder of the task, as a server of files does.
    let folder = '';
    const files = await site((at) => {
      try {
        return readFileSync(path.join(folder, 'site', at.split('?')[0]!), 'utf8');
      } catch {
        return null;
      }
    });
    const { seo, taskId } = await openSeo(app, (await project()).dir, `${files.address}/missing.html`, 'No such page');
    folder = await app.folderOf(taskId);
    mkdirSync(path.join(folder, 'site'), { recursive: true });
    writeFileSync(path.join(folder, 'site/about.html'), FILE_PAGE);
    await seo.preview.show(`${files.address}/about.html`);
    await expect(seo.preview.pageIn('Phone 320').getByRole('heading', { name: 'About' })).toBeVisible();

    await seo.button.click();
    await expect(seo.headline).toHaveText('2 things to fix on /about.html: 1 error, 1 warning');
    await expect(seo.read).toContainText('The server sends the file site/about.html as this page.');
    // No framework left a trace in this page: the lines are those of the file itself.
    const language = seo.finding('The page does not say what language it is in');
    await expect(language.getByRole('button', { name: 'Open site/about.html:2' })).toBeVisible();
    // A tag written over three lines is found where it begins.
    const picture = seo.finding('A picture has no description');
    await expect(picture.getByRole('button', { name: 'Open site/about.html:16' })).toBeVisible();

    await picture.getByRole('button', { name: 'Open site/about.html:16' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.tab('about.html')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 16, column \d+$/)).toBeVisible();
  });

  test('SEO-04 a page built in the browser is judged as it stands, and shown to be empty without JavaScript', async ({
    app,
    project,
  }) => {
    const shop = await site(() => BUILT_PAGE);
    const { preview, seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await seo.button.click();

    // As it stands the page has its title, its description and its heading: what the scripts wrote counts.
    await expect(seo.headline).toHaveText('3 things to fix on /tea: 3 warnings');
    await expect(seo.finding('The page has no og:title')).toBeVisible();
    await expect(seo.finding('The page has no main heading')).toHaveCount(0);
    await expect(seo.mode('Without JavaScript')).toHaveText(/Without JavaScript\s*7/);

    await seo.mode('Without JavaScript').click();
    await expect(seo.share).toHaveText("0% of the page's text is in the HTML the server sends (0 of 16 words).");
    const missing = seo.list('Missing or different without JavaScript');
    await expect(missing).toHaveText([
      /The canonical address \(\/tea\) is written only after JavaScript\./,
      /A script changes the title: the server sends “Shop”, the page shows “Green tea from Uji, loose leaf”\./,
      /The description exists only after JavaScript\./,
      /The heading <h1> “Green tea” exists only after JavaScript\./,
      /This text exists only after JavaScript: “Picked in May on the slopes above the river\.”/,
      /The link to \/cups \(“Cups and pots”\) exists only after JavaScript\./,
      /“Your cart” works only through a script: it has no address \(href\) a robot could follow/,
    ]);

    // Beside the list stands the page as the server sent it, with nothing run: it never got past its first words.
    const sent = seo.panel.frameLocator('iframe[title="The page without JavaScript"]');
    await expect(sent.locator('#root')).toHaveText('Loading');
    await expect(sent.locator('h1')).toHaveCount(0);
    await expect(seo.panel.locator('iframe[title="The page without JavaScript"]')).toHaveAttribute(
      'sandbox',
      'allow-same-origin',
    );
    // The page in the frame of the Preview is untouched by the looking: it is still the built one.
    await expect(preview.pageIn('Phone 320').getByRole('heading', { name: 'Green tea' })).toBeVisible();
    await expect(preview.pageIn('Phone 320').locator('[data-ae-at], [data-ae-off], [data-ae-click]')).toHaveCount(0);

    // A page that arrives whole lacks nothing, and says so.
    const whole = await site((at) => (at === '/tea' ? WHOLE_PAGE : null));
    await preview.show(`${whole.address}/tea`);
    await expect(seo.share).toHaveText("100% of the page's text is in the HTML the server sends (15 of 15 words).");
    await expect(seo.panel).toContainText('Nothing is missing without JavaScript');
    await expect(seo.mode('As rendered')).toHaveText(/As rendered\s*5/);
  });

  test('SEO-05 a script that tells robots otherwise than the server did is an error', async ({ app, project }) => {
    const shop = await site(() => BUILT_PAGE);
    const { seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea?hide=1`, 'Picked in May');
    await seo.button.click();
    await seo.mode('Without JavaScript').click();

    const missing = seo.list('Missing or different without JavaScript');
    await expect(missing).toHaveCount(8);
    // The gravest stands first.
    await expect(missing.first()).toContainText(
      'ErrorA script changes what robots are told: as the server sends it the page is open to the index, after its scripts ran it is kept out of the index (noindex).',
    );
    await expect(missing.first()).toContainText('<meta name="robots" content="noindex">');
  });

  test('SEO-06 asked as a robot, the page is the one the site sends that robot', async ({ app, project }) => {
    const shop = await site((at, request) => {
      if (at !== '/tea') return null;
      const reader = String(request.headers['user-agent']);
      // A site that tells one robot to stay out, in a header.
      if (reader.includes('GPTBot'))
        return { status: 200, headers: { 'x-robots-tag': 'noindex, nofollow' }, body: WHOLE_PAGE };
      return reader.includes('Googlebot') ? '<!doctype html><title>For Googlebot</title><p>Only this.</p>' : WHOLE_PAGE;
    });
    const { seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await seo.button.click();
    await seo.mode('Without JavaScript').click();
    await expect(seo.share).toContainText("100% of the page's text");
    await expect(seo.read).toContainText('Asked as a browser');

    const asks = seo.panel.getByRole('combobox', { name: 'Asked as' });
    await asks.selectOption({ label: 'Googlebot' });
    await expect(seo.read).toContainText('Asked as Googlebot, the server answered 200');
    // Googlebot was sent none of the fifteen words a reader sees.
    await expect(seo.share).toContainText("0% of the page's text is in the HTML the server sends (0 of 15 words).");
    const sent = seo.panel.frameLocator('iframe[title="The page without JavaScript"]');
    await expect(sent.locator('p')).toHaveText('Only this.');
    expect(shop.asked.some((one) => one.path === '/tea' && one.agent.includes('Googlebot/2.1'))).toBe(true);

    await asks.selectOption({ label: 'GPTBot' });
    await expect(seo.read).toContainText('Asked as GPTBot, the server answered 200');
    await expect(seo.read).toContainText('Its headers tell robots: noindex, nofollow.');
    await seo.mode('As rendered').click();
    await expect(seo.finding('The server tells robots not to follow any link of the page')).toContainText('Warning');
    expect(shop.asked.some((one) => one.agent.includes('GPTBot'))).toBe(true);
  });

  test('SEO-07 with a base running, the list leads with what the task brought and names what it fixed', async ({
    app,
    project,
  }) => {
    // The base has the five faults. The task mended four of them, and lost the main heading on the way.
    const base = await site((at) => (at === '/tea' ? WHOLE_PAGE : null));
    const taskPage = mended(WHOLE_PAGE)
      .replace('<img src="/leaf.png" alt="A tea leaf"', '<img src="/leaf.png"')
      .replace('<h1>Green tea</h1>', '<h2>Green tea</h2>');
    const shop = await site((at) => (at === '/tea' || at === '/new' ? taskPage : null));
    const { preview, seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await seo.button.click();
    await expect(seo.against).toContainText('No base is known to compare with');
    await expect(seo.list('Findings')).toHaveCount(2);

    const kept = await seo.openKept();
    const baseBox = kept.getByRole('textbox', { name: 'A service that runs the base branch, on this computer' });
    // Only a service of this computer is compared with, and the refusal says so.
    await baseBox.fill('https://staging.example.com');
    await baseBox.press('Enter');
    await expect(seo.panel.getByRole('alert')).toContainText('is not a service on this computer');
    await baseBox.fill(base.address);
    await baseBox.press('Enter');

    await expect(seo.against).toHaveText(`Against the base at ${base.address}: 1 new finding, 4 fixed, 1 as before.`);
    await expect(seo.panel.getByRole('alert')).toHaveCount(0);
    // What the task brought stands first.
    await expect(seo.panel.getByRole('heading', { level: 3 })).toHaveText([
      /^New with this task\s*1$/,
      /^Fixed by this task\s*4$/,
      /^As before\s*1$/,
    ]);
    await expect(seo.list('New with this task')).toHaveText([/ErrorThe page has no main heading/]);
    // What was wrong before the task is folded away, one press from here.
    await expect(seo.list('As before')).toBeHidden();
    await seo.panel.getByRole('heading', { name: /^As before/ }).click();
    await expect(seo.list('As before')).toHaveText([/WarningA picture has no description/]);
    await expect(seo.list('Fixed by this task')).toHaveText([
      /FixedThe title is 8 characters long/,
      /FixedThe page has no description/,
      /FixedThe headings skip a level/,
      /FixedThe page has no meta name="viewport"/,
    ]);
    // The page of the base was shown to be asked how it stands, and nobody sees it.
    expect(base.asked.filter((one) => one.path === '/tea').length).toBeGreaterThan(0);
    await expect(preview.view.locator('iframe.seo-base-frame')).toHaveAttribute('aria-hidden', 'true');

    // Both send their text in the HTML: nothing moved into the browser.
    await seo.mode('Without JavaScript').click();
    await expect(seo.panel.getByRole('status', { name: 'Against the base, without JavaScript' })).toHaveText(
      'This task moved no text out of the HTML: what the base sent, it still sends.',
    );

    // A page the base does not have is new altogether, and that is said.
    await seo.mode('As rendered').click();
    await preview.show(`${shop.address}/new`);
    await expect(seo.against).toHaveText(
      `The base at ${base.address} has no page at /new (it answers 404), so everything here is new with this task.`,
    );
    await expect(seo.list('New with this task')).toHaveCount(2);
  });

  test('SEO-08 against the base, a task that moved its text into the browser is told so', async ({ app, project }) => {
    // The base sends the page whole; the task sends a shell and builds the same text in the browser.
    const base = await site((at) => (at === '/tea' ? mended(WHOLE_PAGE) : null));
    const shop = await site(() => BUILT_PAGE);
    const { seo, taskId } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await app.core.request('seo.set', { taskId, base: base.address });
    await seo.button.click();
    await seo.mode('Without JavaScript').click();

    await expect(seo.share).toHaveText("0% of the page's text is in the HTML the server sends (0 of 16 words).");
    await expect(seo.panel.getByRole('status', { name: 'Against the base, without JavaScript' })).toHaveText(
      'On the base 100% of the text was in the HTML; with this task 0% is. 3 stretches of text the base sent in its HTML are now built in the browser.',
    );
    // The heading of the base is a word of a link here: it is on the page still, and not in the HTML.
    await expect(
      seo.panel.getByRole('list', { name: 'Moved into the browser by this task' }).getByRole('listitem'),
    ).toHaveText(['“Green tea”', '“Picked in May on the slopes above the river.”', '“Cups”']);
  });

  test('SEO-09 the findings go to the agent with their files, and a task is written from them', async ({
    app,
    project,
  }) => {
    const shop = await site((at) => (at === '/tea' ? WHOLE_PAGE : null));
    const { preview, seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await seo.button.click();

    await seo.panel.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(seo.panel).toContainText('It goes along with your next message.');
    const shown = app.conversation.getByRole('region', { name: 'From the preview: SEO of /tea: 5 findings' });
    await expect(shown).toContainText('Asked as a browser, the server answered 200');
    await expect(shown).toContainText(
      `- [warning] The title is 8 characters long: “Tea shop”. Under 15 it says little in a list of results. Tag: <title data-source="${APP_FILE}:5:3">. Where: ${APP_FILE}, line 5.`,
    );
    await expect(shown).toContainText(`Where: near ${APP_FILE}, line 3.`);
    await expect(shown).toContainText('Where: no file is known.');
    await expect(preview.attached).toContainText('SEO of /tea: 5 findings');

    // What is missing without JavaScript goes the same way, under its own name.
    await seo.mode('Without JavaScript').click();
    await expect(seo.panel.getByRole('button', { name: 'Show it to the agent' })).toBeDisabled();
    await seo.mode('As rendered').click();

    // A task of its own, on Home, with every finding in it and what done means. Nothing starts by itself.
    await seo.panel.getByRole('button', { name: 'Write a task from this' }).click();
    const box = app.page.getByRole('textbox', { name: 'New task' });
    await expect(box).toHaveValue('Fix what search robots find wrong on /tea: 5 findings');
    const goes = app.page.getByRole('region', { name: 'What goes with the task' });
    await expect(goes).toContainText('What was found goes to the agent with the task');
    await goes.getByText('Read it').click();
    await expect(goes.getByLabel('What was found')).toContainText('- [error] The page has no meta name="viewport"');
    // What done means is a line the editor checks itself, by the kinds of finding the page has.
    await expect(goes.getByLabel('What was found')).toContainText('- seo "/tea": no errors, no warnings');
  });

  test('SEO-10 two pages of a task with one title are an error, until the pages are forgotten', async ({
    app,
    project,
  }) => {
    const page = mended(WHOLE_PAGE);
    const shop = await site((at) => {
      if (at === '/tea') return page;
      // Another page with the title and the description of the first; it names itself as canonical.
      return at === '/coffee' ? page.replace('href="/tea"', 'href="/coffee"') : null;
    });
    const { preview, seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await expect(preview.pageIn('Phone 320').getByText('Picked in May')).toBeVisible();
    await seo.button.click();
    await expect(seo.headline).toHaveText('Nothing to fix on /tea');
    await expect(seo.panel).toContainText('Looked at by rule: the title and the description');
    await expect(seo.count).toHaveText('0');

    await preview.show(`${shop.address}/coffee`);
    await expect(seo.headline).toHaveText('2 things to fix on /coffee: 1 error, 1 warning');
    await expect(seo.finding('is also the title of /tea')).toContainText(
      'ErrorThe title “Green tea from Uji, loose leaf” is also the title of /tea. Each page needs a title of its own',
    );
    await expect(seo.finding('The description is the same as on /tea')).toContainText('Warning');

    const kept = await seo.openKept();
    await expect(kept).toContainText('2 pages of this task were looked at');
    await kept.getByRole('button', { name: 'Forget them' }).click();
    await expect(seo.headline).toHaveText('Nothing to fix on /coffee');
    await expect(kept).toContainText('One page of this task was looked at');
  });

  test('SEO-11 the published address is the site’s own, and other sites are asked only when allowed', async ({
    app,
    project,
  }) => {
    // Another service of this computer stands in for another site: it has no picture at that address.
    const elsewhere = await site(() => null);
    const page = mended(WHOLE_PAGE)
      .replace('href="/tea"', 'href="https://shop.example/tea"')
      .replace('content="/tea.png"', `content="http://${elsewhere.address}/shared.png"`);
    const shop = await site((at) => (at === '/tea' ? page : null));
    const { seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await seo.button.click();

    // The canonical names a host that is not this service: an error, with the way out of it.
    await expect(seo.headline).toHaveText('1 thing to fix on /tea: 1 error');
    await expect(seo.finding('The canonical address points at another host')).toContainText(
      "If shop.example is where this site is published, give it as the site's address",
    );
    // The picture for shared links is on another site, which was not asked.
    await expect(seo.panel).toContainText(
      `One address on other sites was not asked whether it answers: http://${elsewhere.address}/shared.png.`,
    );
    expect(elsewhere.asked).toEqual([]);

    const kept = await seo.openKept();
    const siteBox = kept.getByRole('textbox', { name: 'Where the site is published' });
    await siteBox.fill('shop.example');
    await siteBox.press('Enter');
    await expect(seo.headline).toHaveText('Nothing to fix on /tea');
    await expect(siteBox).toHaveValue('https://shop.example');

    await kept.getByRole('checkbox', { name: 'Ask other sites whether the addresses this page names answer' }).check();
    await expect(seo.headline).toHaveText('1 thing to fix on /tea: 1 error');
    await expect(seo.finding('The picture for shared links')).toContainText(
      `ErrorThe picture for shared links (og:image) answers 404: http://${elsewhere.address}/shared.png.`,
    );
    // Asked once, without reading it, and nothing else of that site.
    expect(elsewhere.asked.map((one) => one.path)).toEqual(['/shared.png']);
  });

  test('SEO-12 when the page changes, the number follows', async ({ app, project }) => {
    let now = WHOLE_PAGE;
    const shop = await site((at) => (at === '/tea' ? now : null));
    const { preview, seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await expect(seo.count).toHaveText('5');

    // The code was changed and the page loaded anew: the same button, another number, with nobody asking.
    now = mended(WHOLE_PAGE).replace('<img src="/leaf.png" alt="A tea leaf"', '<img src="/leaf.png"');
    await preview.reloadButton.click();
    await expect(seo.count).toHaveText('1');
    await seo.button.click();
    await expect(seo.headline).toHaveText('1 thing to fix on /tea: 1 warning');

    // A page that is not there is said to be so, and judged as what the server sent for it.
    await preview.show(`${shop.address}/gone`);
    await expect(seo.read).toContainText('the server answered 404, which is not a page (text/plain).');
  });

  test('SEO-19 a finding the page left no trace of is found in the task’s files by its text, and opened from there', async ({
    app,
    project,
  }) => {
    // The page arrives whole, and nothing in it says where its tags were written.
    const shop = await site((at) => (at === '/tea' ? BARE_PAGE : null));
    const { seo, taskId } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    const folder = await app.folderOf(taskId);
    for (const [file, text] of Object.entries(TEA_FILES)) {
      mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      writeFileSync(path.join(folder, file), text);
    }
    await seo.button.click();
    await seo.panel.getByRole('button', { name: 'Check again' }).click();

    // The title is written once, beside the word "title": that line is where it is. A test that says it too is no page.
    const title = seo.finding('The title is 8 characters long');
    await expect(title.getByRole('button', { name: 'Open src/pages/Tea.tsx:5' })).toBeVisible();
    // The picture is in two files: both are named, and none is picked.
    const picture = seo.finding('A picture has no description');
    await expect(picture).toContainText('“/leaf.png” is in 2 places:');
    await expect(picture.getByRole('button', { name: /^Open / })).toHaveText([
      'Open src/pages/Gallery.tsx:1',
      'Open src/pages/Tea.tsx:12',
    ]);
    // What is missing goes in the head, which one file writes.
    await expect(seo.finding('The page has no description')).toContainText('Around it:Open index.html:3');
    // Words that stand in no file: said, and nothing to open.
    const heading = seo.finding('The headings skip a level');
    await expect(heading).toContainText("No file is known: “Cups” is in none of the task's files.");
    await expect(heading.getByRole('button', { name: /^Open / })).toHaveCount(0);

    await picture.getByRole('button', { name: 'Open src/pages/Tea.tsx:12' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.tab('Tea.tsx')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 12, column 17$/)).toBeVisible();

    // The agent is told the same: where each is, and nothing that is not known.
    await app.showView('Preview');
    await seo.panel.getByRole('button', { name: 'Show it to the agent' }).click();
    const shown = app.conversation.getByRole('region', { name: 'From the preview: SEO of /tea: 5 findings' });
    await expect(shown).toContainText('Tag: <title>. Where: src/pages/Tea.tsx, line 5.');
    await expect(shown).toContainText(
      'Where: “/leaf.png” is in src/pages/Gallery.tsx, line 1; src/pages/Tea.tsx, line 12.',
    );
    await expect(shown).toContainText('Where: near index.html, line 3.');
  });

  test('SEO-20 the page as a search result shows it, where it stands, and the agent asked to fix one finding or all', async ({
    app,
    project,
  }) => {
    const shop = await site((at) => (at === '/tea' ? WHOLE_PAGE : null));
    const { seo } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
    await seo.button.click();

    // Numbered as they are listed; the search result marks the title and the missing description with theirs.
    await expect(seo.list('Findings').locator('.seo-mark')).toHaveText(['1', '2', '3', '4', '5']);
    const result = seo.panel.getByRole('figure', { name: 'How a search result shows it' });
    await expect(result).toContainText(`${shop.address} › tea`);
    await expect(result).toContainText('Tea shopfinding 1');
    await expect(result).toContainText('No description: a search engine shows a piece of the page it picks.finding 2');

    // Where it stands: the count, and the gravest of them with its number.
    const stands = seo.panel.getByRole('region', { name: 'Where SEO stands' });
    await expect(stands.getByRole('heading', { level: 2 })).toHaveText('5 things to fix on /tea: 1 error, 4 warnings');
    await expect(stands).toContainText('finding 5 The page has no meta name="viewport"');
    // What was looked at and is fine, one press away.
    await seo.panel.getByText('Looked at and fine').click();
    await expect(seo.panel.locator('details.seo-fine')).toContainText(
      'Answers 200 · no redirects · canonical address · what robots are told · one main heading · language · tags for shared links',
    );

    // One finding goes to the agent with its tag and its file, and a fix is asked for.
    await seo.finding('A picture has no description').getByRole('button', { name: 'Ask agent to fix' }).click();
    await expect(app.messages.last()).toContainText('The page /tea of the app has this finding for search robots');
    await expect(app.messages.last()).toContainText(
      'A picture has no description (alt): /leaf.png. A robot cannot see it, and neither can a screen reader.',
    );
    await expect(app.messages.last()).toContainText('Where: src/limits/config.ts, line 1.');
    await expect(app.messages.last()).toContainText('Fix it in the code.');
    await expect(stands).toContainText('One finding went to the agent. See the conversation.');
    // While the agent works it is not asked again.
    await expect(stands.getByRole('button', { name: 'Ask agent to fix all 5' })).toBeDisabled();
    await expect(app.question).toBeVisible();
    await app.answer('Do not edit');
    await app.turnEnds();
    await expect(stands.getByRole('button', { name: 'Ask agent to fix all 5' })).toBeEnabled();
    await stands.getByRole('button', { name: 'Ask agent to fix all 5' }).click();
    await expect(app.messages.last()).toContainText('The page /tea of the app has these 5 findings for search robots');
    await expect(app.messages.last()).toContainText('- [error] The page has no meta name="viewport"');
  });

  // Both themes are read: the same markup in other colours is another answer to "can this be read?".
  test('SEO-21 the number of each finding stands on its element in every frame, and a number pressed there picks it', async ({
    app,
    project,
  }) => {
    const shop = await site((at) => (at === '/pictures' ? PICTURES_PAGE : null));
    const { preview, seo } = await openSeo(app, (await project()).dir, `${shop.address}/pictures`, 'Picked in May');
    await seo.button.click();
    await expect(seo.headline).toHaveText('3 things to fix on /pictures: 3 warnings');
    const findings = seo.list('Findings');
    await expect(findings.nth(0)).toContainText('The title is 8 characters long');
    await expect(findings.nth(1)).toContainText('A picture has no description (alt): /leaf.png.');
    await expect(findings.nth(2)).toContainText('A picture has no description (alt): /tea.png.');

    // Nothing is drawn on the page until asked for, and nothing is picked.
    await expect(seo.marking).not.toBeChecked();
    await expect(findings.getByRole('button', { name: 'Show on the page' })).toHaveCount(0);
    await expect(seo.box('Phone 320', 2)).toHaveCount(0);

    await seo.marking.check();
    for (const frame of ['Phone 320', 'Tablet 768']) {
      // Each picture has its number on it, in a box that lies on the picture itself.
      for (const [n, src] of [
        [2, '/leaf.png'],
        [3, '/tea.png'],
      ] as const) {
        await expect(seo.box(frame, n)).toBeVisible();
        await expect(seo.number(frame, n)).toHaveText(String(n));
        const picture = (await preview.pageIn(frame).locator(`img[src="${src}"]`).boundingBox())!;
        const box = (await seo.box(frame, n).boundingBox())!;
        expect(Math.abs(box.x - picture.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(box.y - picture.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(box.width - picture.width)).toBeLessThanOrEqual(1);
        // The number stands on the box's top right corner.
        const number = (await seo.number(frame, n).boundingBox())!;
        expect(Math.abs(number.x + number.width / 2 - (picture.x + picture.width))).toBeLessThanOrEqual(2);
      }
      // The title is about the page as a whole: its number stands in the corner of the frame.
      await expect(seo.corner(frame).getByRole('button')).toHaveText(['1']);
    }

    // A number pressed on the page picks its finding in the list, and in every frame.
    await seo.number('Phone 320', 3).click();
    await expect(findings.nth(2)).toHaveAttribute('aria-current', 'true');
    await expect(findings.nth(2).getByRole('button', { name: 'Show on the page' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(seo.box('Tablet 768', 3)).toHaveAttribute('data-chosen', '');
    await expect(seo.box('Tablet 768', 2)).not.toHaveAttribute('data-chosen', '');
    await seo.corner('Phone 320').getByRole('button', { name: 'SEO finding 1' }).click();
    await expect(findings.nth(0)).toHaveAttribute('aria-current', 'true');
    await expect(findings.nth(2)).not.toHaveAttribute('aria-current', 'true');

    // And the other way: a finding picked in the list is the one picked on the page.
    await findings.nth(1).getByRole('button', { name: 'Show on the page' }).click();
    await expect(findings.nth(1)).toHaveAttribute('aria-current', 'true');
    await expect(seo.box('Phone 320', 2)).toHaveAttribute('data-chosen', '');
    await expect(seo.box('Phone 320', 3)).not.toHaveAttribute('data-chosen', '');
    // Pressed again, nothing is picked.
    await findings.nth(1).getByRole('button', { name: 'Show on the page' }).click();
    await expect(findings.nth(1)).not.toHaveAttribute('aria-current', 'true');
    await expect(seo.box('Phone 320', 2)).not.toHaveAttribute('data-chosen', '');

    // A page loaded anew is told again; without JavaScript, and when switched off, the numbers go.
    await preview.reloadButton.click();
    await expect(seo.box('Phone 320', 2)).toBeVisible();
    await seo.mode('Without JavaScript').click();
    await expect(seo.box('Phone 320', 2)).toHaveCount(0);
    await seo.mode('As rendered').click();
    await expect(seo.box('Phone 320', 2)).toBeVisible();
    await seo.marking.uncheck();
    await expect(seo.box('Phone 320', 2)).toHaveCount(0);
    await expect(seo.corner('Tablet 768')).toHaveCount(0);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`SEO-13 the list, the comparison with the base and the view without JavaScript pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      /** What axe finds wrong in the list, by the rules the other screens are read by (see `a11y.spec`). */
      const problems = async () => {
        const found = await new AxeBuilder({ page: app.page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .include('section.seo')
          // The pages in the frames are the app's own, and not ours to answer for.
          .exclude('iframe')
          .analyze();
        return found.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        );
      };
      const base = await site((at) => (at === '/tea' ? mended(WHOLE_PAGE) : null));
      const shop = await site(() => BUILT_PAGE);
      const { seo, taskId } = await openSeo(app, (await project()).dir, `${shop.address}/tea`, 'Picked in May');
      await app.core.request('seo.set', { taskId, base: base.address });
      await seo.button.click();
      await expect(seo.against).toContainText(`Against the base at ${base.address}`);
      await seo.openKept();
      // With the numbers on the page, each finding has its button to show it there, and one is picked.
      await seo.marking.check();
      await seo.panel.getByRole('button', { name: 'Show on the page' }).first().click();
      await expect(seo.panel.getByRole('listitem').and(seo.panel.locator('[aria-current="true"]'))).toHaveCount(1);
      expect.soft(await problems(), 'The findings, set against the base, with what is kept open').toEqual([]);

      await seo.mode('Without JavaScript').click();
      await expect(seo.share).toBeVisible();
      await expect(seo.list('Missing or different without JavaScript')).toHaveCount(7);
      expect.soft(await problems(), 'The view without JavaScript').toEqual([]);
    });
  }
});
