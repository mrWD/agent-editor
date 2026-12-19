import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, unique, type App } from './support/fixtures';
import { Preview } from './support/previewPage';
import { BUILT_PAGE, mended, Seo, startSite, WHOLE_PAGE, type Site } from './support/seoPages';
import { after, before, openSiteChecks, shop, teaSite } from './support/sitePages';
import { FAST, openSpeed, setLoads, SLOW, TEA_PAGE } from './support/speedPages';

/**
 * The lines of "Done when" about the site a task serves: "Keep it true" under what a block of
 * the Preview or of Checks found, the check the line becomes and the look the editor makes for
 * it, the set of a project in Health, the lines a task written from findings brings with it, and
 * the summary in the description of a merge request. Every test serves its own sites.
 */

const doneWhen = (app: App) => app.page.getByRole('region', { name: 'Done when' });
/** The line over the checks: how many lines are done, and "Run all". */
const standing = (app: App) => app.page.getByRole('region', { name: 'How the checks stand' });
/** A check among the lines of "Done when", by its title. */
const row = (app: App, title: string) => doneWhen(app).locator('.check-row', { hasText: title });
const keepIn = (panel: ReturnType<App['page']['locator']>) => panel.getByRole('region', { name: 'Keep it true' });
const lineOf = (keep: ReturnType<typeof keepIn>) => keep.getByLabel('The line it adds to “Done when”');
const pressKeep = (keep: ReturnType<typeof keepIn>) => keep.getByRole('button', { name: 'Keep it true' }).click();
/** What the look of a line found, in the middle of Checks. */
const found = (app: App, title: string) => app.page.getByLabel(`Output of ${title}`);
const runShown = (app: App) =>
  app.page
    .locator('.center .checks-head')
    .getByRole('button', { name: /^Run( again)?$/ })
    .click();

/** Where a picture of the screen is kept, when somebody asked for pictures (`KT_SHOTS`). */
async function picture(app: App, name: string) {
  const folder = process.env.KT_SHOTS;
  if (!folder) return;
  mkdirSync(folder, { recursive: true });
  await app.page.screenshot({ path: path.join(folder, `${name}.png`) });
}

/** The page of the shop as a browser shows it after its scripts ran: what the stand-in browser writes out. */
const BUILT_SHOWN = mended(WHOLE_PAGE)
  .replace('<h2>Cups</h2>', '')
  .replace(/<img[^>]*>/, '');
/** Whether a request comes from the stand-in browser, which asks what the page is after its scripts ran. */
const fromBrowser = (request: { headers: Record<string, unknown> }) => request.headers['x-stand-in'] !== undefined;

test.describe('What was found about the site of a task, kept true as a line of “Done when”', () => {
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

  test('KT-01 one press under the walk writes a line of “Done when”, which the editor checks itself and fails in words', async ({
    app,
    project,
  }) => {
    const base = await site(before);
    const task = await site(after);
    const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, task.address);
    await app.core.request('seo.set', { taskId, base: base.address });
    await checks.row('Indexing').click();
    const panel = checks.panel('Indexing');
    await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();
    await expect(checks.list(panel, 'New with this task')).toHaveCount(2);

    // The line is shown before the press, in the words it will be kept in.
    const keep = keepIn(panel);
    await expect(lineOf(keep)).toHaveText('indexing: no new errors');
    await expect(keep).toContainText(
      'When the checks run, the editor goes through the site again, and through the base when one runs, and the check fails with the table of addresses and the findings that broke it.',
    );
    const askedBefore = task.asked.length;
    await pressKeep(keep);
    await expect(keep.getByRole('status')).toHaveText('It is a check of “Done when” now: indexing: no new errors');

    // It stands among the checks, on in this task, and nothing was asked of the site by keeping it.
    await expect(row(app, 'Indexing of the site')).toContainText('not run yet');
    expect(task.asked.length).toBe(askedBefore);
    await row(app, 'Indexing of the site').click();
    await expect(app.page.locator('.check-command code')).toHaveText('indexing: no new errors');
    await expect(app.page.locator('.check-command')).toContainText('added by you');
    await expect(app.page.locator('.center .check-detail')).toContainText(
      'The editor checks this line itself, on the service of this task: no command of the project runs.',
    );

    // The task brought two warnings and no error: the line holds, and says what it held.
    await runShown(app);
    await expect(row(app, 'Indexing of the site')).toContainText(/holds, looked in \d/);
    await expect(found(app, 'Indexing of the site')).toContainText(
      `The site at ${task.address} was gone through the way a search robot goes, 5 addresses, and set against the base at ${base.address}.`,
    );
    await expect(found(app, 'Indexing of the site')).toContainText('PASSED: no new errors.');
    // The walk the line made is what the list of Indexing shows now.
    await expect(checks.row('Indexing')).toContainText('2 new with this task');

    // Asked to hold warnings too, the same line takes the place of the first and does not hold.
    await checks.row('Indexing').click();
    await keep.getByText('Change what it asks').click();
    await keep.getByRole('checkbox', { name: 'No warnings either' }).check();
    await expect(lineOf(keep)).toHaveText('indexing: no new errors, no new warnings');
    await pressKeep(keep);
    await expect(keep.getByRole('status')).toContainText('indexing: no new errors, no new warnings');
    await expect(doneWhen(app).locator('.check-row', { hasText: 'Indexing of the site' })).toHaveCount(1);
    await expect(row(app, 'Indexing of the site')).toContainText('not run yet');
    await row(app, 'Indexing of the site').click();
    await runShown(app);
    await expect(row(app, 'Indexing of the site')).toContainText('does not hold');
    const output = found(app, 'Indexing of the site');
    await expect(output).toContainText(/Address\s+Answer\s+Errors\s+Warnings/);
    await expect(output).toContainText('warning, new with this task: /new is a page robots may index');
    await expect(output).toContainText('fixed by this task: /broken answers 404');
    await expect(output).toContainText('FAILED: 2 new warnings on the site');
    await expect(standing(app)).toContainText('0 of 1 done');
    await picture(app, 'kt-01-line-does-not-hold');

    // What it found goes to the agent as what the editor found, not as what a command printed.
    await app.page.locator('.center .checks-head').getByRole('button', { name: 'Ask agent to fix' }).click();
    await expect(app.messages.last()).toContainText(
      'The line of “Done when” “Indexing of the site” does not hold: `indexing: no new errors, no new warnings`. What the editor found when it looked at the site of this task:',
    );
    await expect(app.messages.last()).toContainText('FAILED: 2 new warnings on the site');
    await expect(app.question).toBeVisible();
    await app.answer('Allow this edit');
    await app.turnEnds();
    // The agent changed a file: what the line came to before says nothing about the files now.
    await expect(row(app, 'Indexing of the site')).toContainText('did not hold before the last change');

    // It is turned off for this task alone, and taken away like any check somebody added.
    await app.page.getByRole('button', { name: 'Turn off for this task' }).click();
    await expect(app.page.getByRole('button', { name: 'Turn on for this task' })).toBeVisible();
    await expect(app.page.locator('.center .check-detail')).toContainText('It was turned off for this task.');
    await expect(standing(app)).toContainText('0 of 0 done');
    await app.page.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(row(app, 'Indexing of the site')).toHaveCount(0);
  });

  test('KT-02 the SEO of the page on show and the page without JavaScript are each kept as a line, and a page is loaded in a browser to check them', async ({
    app,
    project,
  }) => {
    // The base sends its page whole. The task sends a shell and builds the page in the browser.
    const base = await site((at) => (at === '/tea' ? mended(WHOLE_PAGE) : null));
    let sends: 'shell' | 'whole' = 'shell';
    const task = await site((at, request) => {
      if (at !== '/tea') return null;
      if (sends === 'whole') return mended(WHOLE_PAGE);
      return fromBrowser(request) ? BUILT_SHOWN : BUILT_PAGE;
    });
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    await app.core.request('seo.set', { taskId, base: base.address });
    await app.showView('Preview');
    const preview = new Preview(app);
    await preview.show(`${task.address}/tea`);
    await expect(preview.pageIn('Phone 320').getByText('Picked in May').first()).toBeVisible({ timeout: 20_000 });
    const seo = new Seo(preview);
    await seo.button.click();
    await expect(seo.against).toContainText(`Against the base at ${base.address}`);

    // With a base beside it, the page is held to what the task brought, and to its canonical and title.
    const keep = keepIn(seo.panel);
    await expect(lineOf(keep)).toHaveText('seo "/tea": no new errors, canonical and title as the base');
    await pressKeep(keep);
    await expect(keep.getByRole('status')).toContainText('seo "/tea": no new errors, canonical and title as the base');

    // The other way of looking at the page has a line of its own: how much of the text is in the HTML.
    await seo.mode('Without JavaScript').click();
    await expect(seo.share).toBeVisible();
    const without = keepIn(seo.panel);
    // None of the text is in the HTML now, so there is no share to keep: the page is held to the base.
    await expect(lineOf(without)).toHaveText(
      'nojs "/tea": no less of the text in the HTML than on the base, nothing moved out of the HTML',
    );
    await without.getByText('Change what it asks').click();
    await without.getByRole('checkbox', { name: 'At least' }).check();
    await expect(without.getByRole('spinbutton', { name: 'Percent of the text that must be in the HTML' })).toHaveValue(
      '90',
    );
    await expect(lineOf(without)).toHaveText(
      'nojs "/tea": at least 90 % of the text in the HTML, no less of the text in the HTML than on the base, nothing moved out of the HTML',
    );
    await picture(app, 'kt-02-keep-it-true-in-the-preview');
    await pressKeep(without);
    await expect(without.getByRole('status')).toContainText('nojs "/tea": at least 90 % of the text in the HTML');

    await app.showView('Checks');
    await expect(row(app, 'SEO of "/tea"')).toContainText('not run yet');
    await expect(row(app, '"/tea" without JavaScript')).toContainText('not run yet');
    await standing(app).getByRole('button', { name: 'Run all', exact: true }).click();

    // The page as a reader sees it is the base's page: nothing new is wrong with it.
    await expect(row(app, 'SEO of "/tea"')).toContainText(/holds, looked in \d/);
    await row(app, 'SEO of "/tea"').click();
    await expect(found(app, 'SEO of "/tea"')).toContainText(
      `\`/tea\` at ${task.address} was read as it stands after its scripts ran, and set against the base at ${base.address}.`,
    );
    // But the server sends none of it: the line about the HTML says how much, and what moved.
    await expect(row(app, '"/tea" without JavaScript')).toContainText('does not hold');
    await row(app, '"/tea" without JavaScript').click();
    const output = found(app, '"/tea" without JavaScript');
    await expect(output).toContainText('loaded in a browser to see what a reader sees');
    await expect(output).toContainText('On the base: 100 %.');
    await expect(output).toContainText(
      'moved out of the HTML with this task: “Picked in May on the slopes above the river.”',
    );
    await expect(output).toContainText(
      /FAILED: \d+ % of the text of `\/tea` is in the HTML, and at least 90 % was asked/,
    );
    await expect(output).toContainText(
      /FAILED: Less of the text of `\/tea` is in the HTML than on the base: 100 % on the base/,
    );
    await expect(output).toContainText(
      /FAILED: \d+ stretch(es)? of text the base sends in its HTML comes? only after JavaScript now/,
    );

    // The task sends its page whole again: the same line holds.
    sends = 'whole';
    await runShown(app);
    await expect(row(app, '"/tea" without JavaScript')).toContainText(/holds, looked in \d/);
    await expect(output).toContainText(
      'PASSED: 100 % of the text is in the HTML; no less of the text than on the base; nothing moved out of the HTML.',
    );
  });

  test('KT-03 the crawlers that are let in now are kept let in, and the line names the one that is shut out', async ({
    app,
    project,
  }) => {
    const tea = teaSite();
    const served = await site((at, request) => tea(at, String(request.headers['user-agent'] ?? '')));
    const { site: checks } = await openSiteChecks(app, (await project()).dir, served.address);
    await checks.row('AI search').click();
    const panel = checks.panel('AI search');
    await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();
    await expect(checks.head.getByRole('button', { name: 'Look again' })).toBeVisible();

    // Of the three crawlers most sites mean, one is let in: that is what can be kept true.
    const keep = keepIn(panel);
    await expect(lineOf(keep)).toHaveText('geo: ClaudeBot is allowed');
    await pressKeep(keep);
    await expect(keep.getByRole('status')).toHaveText('It is a check of “Done when” now: geo: ClaudeBot is allowed');
    await row(app, 'AI search of the site').click();
    await runShown(app);
    await expect(row(app, 'AI search of the site')).toContainText(/holds, looked in \d/);
    await expect(found(app, 'AI search of the site')).toContainText('PASSED: ClaudeBot is let in.');

    // Asked for one that robots.txt keeps out, it does not hold and says which and why.
    await checks.row('AI search').click();
    await keep.getByText('Change what it asks').click();
    const crawlers = keep.getByRole('textbox', { name: 'Crawlers that stay let in' });
    await crawlers.fill('gptbot, ClaudeBot');
    await crawlers.blur();
    await expect(lineOf(keep)).toHaveText('geo: gptbot and ClaudeBot are allowed');
    await pressKeep(keep);
    // The core writes a crawler as its maker writes it.
    await expect(keep.getByRole('status')).toContainText('geo: GPTBot and ClaudeBot are allowed');
    await row(app, 'AI search of the site').click();
    await expect(app.page.locator('.check-command code')).toHaveText('geo: GPTBot and ClaudeBot are allowed');
    await runShown(app);
    await expect(row(app, 'AI search of the site')).toContainText('does not hold');
    await expect(found(app, 'AI search of the site')).toContainText(
      'FAILED: GPTBot is not let in. Closed: /robots.txt keeps it from the whole site',
    );

    // A name nobody knows is refused when it is asked for, not when the check runs.
    await checks.row('AI search').click();
    await keep.getByText('Change what it asks').click();
    await crawlers.fill('TeaBot');
    await crawlers.blur();
    await pressKeep(keep);
    await expect(keep.getByRole('alert')).toContainText(
      'TeaBot is not a crawler that is looked at. The known ones: GPTBot',
    );
  });

  test('KT-06 a task written from findings brings its line of “Done when” with it, and nothing runs before it is started', async ({
    app,
    project,
  }) => {
    const served = await site(shop());
    const { site: checks } = await openSiteChecks(app, (await project()).dir, served.address);
    await checks.row('Indexing').click();
    const panel = checks.panel('Indexing');
    await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();
    await expect(checks.list(panel, 'Findings')).toHaveCount(7);
    const askedByTheWalk = served.asked.length;

    await panel.getByRole('button', { name: 'Write a task from this' }).click();
    const box = app.page.getByRole('textbox', { name: 'New task' });
    await expect(box).toHaveValue('Fix what keeps search robots from indexing the site: 7 findings');
    const goes = app.page.getByRole('region', { name: 'What goes with the task' });
    await goes.getByText('Read it').click();
    // What done means is a line the editor can check, written from the findings and by no hand.
    await expect(goes.getByLabel('What was found')).toContainText('Done when:');
    await expect(goes.getByLabel('What was found')).toContainText('- indexing: no errors, no warnings');
    await expect(goes.getByLabel('What was found')).toContainText(
      'The editor checks the first line of “Done when” itself: it is a check in Checks of this task.',
    );
    // Nothing started by being written: no task, and no question to the site.
    expect(served.asked.length).toBe(askedByTheWalk);

    await app.page.getByLabel('Agent', { exact: true }).selectOption({ label: 'Practice agent' });
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await app.page.waitForURL(/#\/task\/[^/]+\/code$/);
    // The practice agent reads "fix" as a job and asks before it edits: it is told no, the task is not about it.
    await expect(app.question).toBeVisible();
    await app.answer('Do not edit');
    await app.turnEnds();
    await app.showView('Checks');
    // The new task has the line as a check of its own, not run yet.
    await expect(row(app, 'Indexing of the site')).toContainText('not run yet');
    await row(app, 'Indexing of the site').click();
    await expect(app.page.locator('.check-command code')).toHaveText('indexing: no errors, no warnings');
    await expect(app.page.locator('.check-command')).toContainText('from this task');
    await expect(app.page.locator('.center .check-detail')).toContainText(
      'This task brought the line with it, in its first message. It is checked in this task only.',
    );
    await expect(app.page.getByRole('button', { name: 'Turn off for this project' })).toHaveCount(0);
    expect(served.asked.length).toBe(askedByTheWalk);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`KT-08 “Keep it true”, a line that does not hold and the set of a project pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      const base = await site(before);
      const task = await site(after);
      const made = await project();
      const { site: checks, taskId } = await openSiteChecks(app, made.dir, task.address);
      await app.core.request('seo.set', { taskId, base: base.address });
      await checks.row('Indexing').click();
      const panel = checks.panel('Indexing');
      await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();
      await expect(checks.list(panel, 'New with this task')).toHaveCount(2);
      const keep = keepIn(panel);
      await keep.getByText('Change what it asks').click();
      await keep.getByRole('checkbox', { name: 'No warnings either' }).check();
      await pressKeep(keep);
      await expect(keep.getByRole('status')).toBeVisible();
      const rules = async (include: string[]) => {
        let builder = new AxeBuilder({ page: app.page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
        for (const one of include) builder = builder.include(one);
        const seen = await builder.analyze();
        return seen.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        );
      };
      expect(await rules(['.center', '[aria-label="Done when"]'])).toEqual([]);
      await picture(app, `kt-08-keep-it-true-${theme}`);

      await row(app, 'Indexing of the site').click();
      await runShown(app);
      await expect(row(app, 'Indexing of the site')).toContainText('does not hold');
      expect(await rules(['.center', '[aria-label="Done when"]'])).toEqual([]);
      await picture(app, `kt-08-line-${theme}`);

      await app.page.goto(`${app.core.url}/#/health`);
      await app.page.getByRole('button', { name: `Set up the checks of the site of ${made.name}` }).click();
      const set = app.page.getByRole('region', { name: `Checks of the site of ${made.name}` });
      await set.getByRole('checkbox', { name: /^SEO of each page/ }).check();
      await set.getByRole('checkbox', { name: /^Speed of each page/ }).check();
      await set.getByRole('button', { name: 'Keep this set' }).click();
      await expect(set.getByRole('status')).toContainText('Kept.');
      expect(await rules(['.site-set', '.health-table'])).toEqual([]);
      await set.scrollIntoViewIfNeeded();
      await picture(app, `kt-08-set-${theme}`);
    });
  }
});

test.describe('The speed of a page, kept true as a line of “Done when”', () => {
  // One page is measured at a time in a core, and the loads are a file of the core: a core of its own.
  test.use({ freshCore: true });
  const sites: Site[] = [];
  test.afterEach(async () => {
    await Promise.all(sites.splice(0).map((one) => one.close()));
  });

  test('KT-04 a measurement is kept as a line, and the check measures the page again by itself', async ({
    app,
    core,
    project,
  }) => {
    setLoads(core, { task: SLOW, base: FAST });
    const shopSite = await startSite((at) => (at === '/tea' ? TEA_PAGE : null));
    const baseSite = await startSite((at) => (at === '/tea' ? TEA_PAGE : null));
    sites.push(shopSite, baseSite);
    const { speed, taskId } = await openSpeed(app, (await project()).dir, `${shopSite.address}/tea`);
    await core.request('seo.set', { taskId, base: baseSite.address });
    await speed.run('How /tea loads on a phone');

    // The page shifts as little as a good page, so that is kept; its largest paint is held to the base's.
    const keep = keepIn(speed.panel);
    await expect(lineOf(keep)).toHaveText(
      'vitals "/tea" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1',
    );
    await expect(keep).toContainText('That takes half a minute to two minutes, and one page is measured at a time');
    await pressKeep(keep);
    await expect(keep.getByRole('status')).toContainText(
      'vitals "/tea" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1',
    );

    await app.showView('Checks');
    const title = 'Speed of "/tea" on mobile';
    await row(app, title).click();
    await runShown(app);
    await expect(row(app, title)).toContainText('does not hold', { timeout: 30_000 });
    const output = found(app, title);
    await expect(output).toContainText(`\`/tea\` at ${shopSite.address} was loaded 5 times`);
    await expect(output).toContainText(`in turns with the base at ${baseSite.address}.`);
    await expect(output).toContainText(/LCP\s+1\.9 s\s+1\.6 s\s+\+18\.8 %/);
    await expect(output).toContainText(
      'FAILED: LCP of `/tea` is worse than the base by more than 10 %: 1.6 s on the base, 1.9 s with this task (+18.8 %)',
    );
    await picture(app, 'kt-04-speed-line-does-not-hold');

    // The page loads as the base's does: the same line holds.
    setLoads(core, { task: FAST, base: FAST });
    await runShown(app);
    await expect(row(app, title)).toContainText(/holds, looked in \d/, { timeout: 30_000 });
    await expect(output).toContainText('PASSED: LCP is 1.6 s against 1.6 s on the base (the same); CLS is 0.');
  });
});

test.describe('The set of checks of a project’s site', () => {
  // The set is the project's, and Health lists every project of the core: a core of its own.
  test.use({ freshCore: true });

  test('KT-05 the set of a project is kept in Health, and its lines reach a task when the task changes the frontend', async ({
    app,
    project,
  }) => {
    const made = await project();
    await app.openHome();
    const first = await app.createTask({ text: unique('Describe the limiter'), folder: made.dir });

    await app.page.goto(`${app.core.url}/#/health`);
    // The row of the site says none is kept; "Set up" opens the set under it.
    const setUp = app.page.getByRole('button', { name: `Set up the checks of the site of ${made.name}` });
    await expect(app.page.getByRole('cell').filter({ has: setUp })).toContainText('None kept');
    await setUp.click();
    const card = app.page.getByRole('region', { name: `Checks of the site of ${made.name}` });
    await card.getByRole('textbox', { name: /^The pages to check/ }).fill('/\n/tea');
    await card.getByRole('checkbox', { name: /^SEO of each page/ }).check();
    await card.getByRole('checkbox', { name: /^Indexing of the site/ }).check();
    await card.getByRole('checkbox', { name: /^Speed of each page/ }).check();
    await card.getByRole('textbox', { name: /^The largest paint may be slower/ }).fill('15');
    // What "changes the frontend" means is said, and is a list the project may change.
    await expect(card).toContainText(
      'A task changes the frontend when a file it changed since it left the base branch, committed or not, is one of these.',
    );
    await expect(card.getByRole('textbox', { name: /^A task changes the frontend/ })).toHaveValue(/\*\.tsx\n/);
    await card.getByRole('button', { name: 'Keep this set' }).click();
    await expect(card.getByRole('status')).toHaveText('Kept. Every task it is for has these lines now.');
    await expect(
      card.getByRole('list', { name: `The lines of the set of ${made.name}` }).getByRole('listitem'),
    ).toHaveText([
      'seo "/": no new errors, canonical and title as the base',
      'seo "/tea": no new errors, canonical and title as the base',
      'indexing: no new errors',
      'vitals "/" mobile: LCP not slower than the base by more than 15 %, CLS ≤ 0.1',
      'vitals "/tea" mobile: LCP not slower than the base by more than 15 %, CLS ≤ 0.1',
    ]);
    const edit = app.page.getByRole('button', { name: `Edit the checks of the site of ${made.name}` });
    await expect(app.page.getByRole('cell').filter({ has: edit })).toContainText(
      '2 pages · SEO, indexing, speed · CLS at most 0.1 5 lines, for a task that changes the frontend',
    );
    // A page that is no page of a site is refused in words, and what was kept stays.
    await card.getByRole('textbox', { name: /^The pages to check/ }).fill('tea');
    await card.getByRole('button', { name: 'Keep this set' }).click();
    await expect(card.getByRole('alert')).toContainText('"tea" is not a page of the site');

    // The task that was there has the lines, off: it changed no file a page is made of.
    await app.openTask(first, 'checks');
    await expect(row(app, 'SEO of "/tea"')).toContainText('off: this task changes no file of the frontend');
    await expect(row(app, 'Indexing of the site')).toContainText('off: this task changes no file of the frontend');
    await row(app, 'Indexing of the site').click();
    await expect(app.page.locator('.check-command')).toContainText("from the project's set");
    await expect(app.page.locator('.center .check-detail')).toContainText(
      'A task of this project gets this line when it changes the frontend. This task has changed no file a page is made of.',
    );
    await expect(standing(app)).toContainText('0 of 0 done');

    // It changes a file a page is made of: the lines are on, and count.
    await app.letAgentEdit(unique('Change the limit'));
    await expect(row(app, 'Indexing of the site')).toContainText('not run yet');
    await expect(row(app, 'Speed of "/tea" on mobile')).toContainText('not run yet');
    await expect(standing(app)).toContainText('0 of 5 done');
    await expect(app.page.locator('.center .check-detail')).toContainText(
      'This task changed src/middleware/rateLimit.ts.',
    );

    // A task that begins after the set was kept has the lines from its first moment.
    await app.goHome();
    await app.createTask({ text: unique('Describe the limiter'), project: made.name });
    await app.showView('Checks');
    await expect(row(app, 'SEO of "/"')).toContainText('off: this task changes no file of the frontend');
    await expect(doneWhen(app).locator('.check-row', { hasText: /SEO of|Indexing of the site|Speed of/ })).toHaveCount(
      5,
    );
    // One of them is wanted here all the same.
    await row(app, 'Indexing of the site').click();
    await app.page.getByRole('button', { name: 'Turn on for this task' }).click();
    await expect(row(app, 'Indexing of the site')).toContainText('not run yet');
    await expect(standing(app)).toContainText('0 of 1 done');
  });
});

test.describe('The summary of the site in the description of a merge request', () => {
  const sites: Site[] = [];
  test.afterEach(async () => {
    await Promise.all(sites.splice(0).map((one) => one.close()));
  });

  test('KT-07 the description a request starts with says how the site stood on the base and how it stands now', async ({
    app,
    project,
  }) => {
    const base = await startSite(before);
    const task = await startSite(after);
    sites.push(base, task);
    const made = await project({ remote: 'github' });
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: made.dir });
    await app.letAgentEdit(unique('Change the limit'));
    await app.showView('Changes');
    await app.commit('Take the login limit from config');

    // The site is looked at after the commit: a walk, kept as a line and run.
    await app.core.request('indexing.set', { taskId, service: task.address });
    await app.core.request('seo.set', { taskId, base: base.address });
    await app.core.request('checks.addSite', { taskId, kind: 'indexing', errors: 'new' });
    await app.showView('Checks');
    await row(app, 'Indexing of the site').click();
    await runShown(app);
    await expect(row(app, 'Indexing of the site')).toContainText(/holds, looked in \d/);

    await app.showView('Changes');
    await app.showChanges('Pushed');
    const create = app.request.getByRole('button', { name: 'Create' });
    const description = app.request.getByRole('textbox', { name: 'Description' });
    await expect(async () => {
      await create.click();
      try {
        await expect(description).toHaveValue(/SEO \/ AI search \/ Vitals: was → is/, { timeout: 500 });
      } catch (stale) {
        await app.request.getByRole('button', { name: 'Cancel' }).click();
        throw stale;
      }
    }).toPass();
    await expect(description).toHaveValue(
      /\*\*SEO \/ AI search \/ Vitals: was → is\*\*\n\nLooked at on this branch's own service on the author's computer, with the base branch running beside it\./,
    );
    await expect(description).toHaveValue(
      /\n- Indexing of the site, 5 addresses: 2 errors, no warnings → 1 error, 2 warnings\n/,
    );
    await expect(app.request).toContainText(
      'Written from the commits, and from what was last found about the site of this task in the Preview and in Checks. It goes into main; the branch is pushed first.',
    );
    await picture(app, 'kt-07-description');
  });
});
