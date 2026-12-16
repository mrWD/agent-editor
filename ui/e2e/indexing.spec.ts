import AxeBuilder from '@axe-core/playwright';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from './support/fixtures';
import { startSite, type Site } from './support/seoPages';
import {
  after,
  before,
  openSiteChecks,
  shop,
  SHOP_ROBOTS,
  startOtherSite,
  startSlowSite,
  type OtherSite,
} from './support/sitePages';

/**
 * The list "Indexing" of Checks: a walk through the site a task serves, the way a search robot
 * goes. Every test serves its own site, and closes it.
 */
test.describe('The indexing of the site a task serves, in Checks', () => {
  const sites: (Site | OtherSite)[] = [];
  /** Starts a site that is closed when the test ends. */
  const site = async (...given: Parameters<typeof startSite>) => {
    const started = await startSite(...given);
    sites.push(started);
    return started;
  };
  test.afterEach(async () => {
    await Promise.all(sites.splice(0).map((one) => one.close()));
  });

  test('IDX-01 the site is gone through when asked, and what is wrong with it is listed above the table of its addresses', async ({
    app,
    project,
  }) => {
    const served = await site(shop());
    const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, null);

    // Nobody said where the site of the task is: the row says so, and the list asks for the address.
    await expect(checks.row('Indexing')).toContainText('no service is known');
    await checks.row('Indexing').click();
    const panel = checks.panel('Indexing');
    await expect(panel).toContainText('The site was not gone through in this task yet.');
    const address = panel.getByRole('textbox', { name: 'The service of this task that serves the site' });
    await expect(address).toBeVisible();
    await address.fill(served.address);
    await address.blur();
    await expect(checks.row('Indexing')).toContainText('not gone through yet');
    expect((await app.core.request<{ service: string }>('indexing.get', { taskId })).service).toBe(served.address);

    // Nothing was asked of the site so far: a walk begins with a press.
    expect(served.asked).toEqual([]);
    await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();
    await expect(panel.getByRole('heading', { level: 3 }).first()).toHaveText(
      `8 addresses of ${served.address}: 3 errors, 4 warnings`,
    );
    await expect(checks.row('Indexing')).toContainText('3 errors, 4 warnings');
    await expect(checks.head.getByRole('button', { name: 'Go through the site again' })).toBeVisible();
    const walk = panel.getByRole('status', { name: 'How the site was gone through' });
    await expect(walk).toContainText(
      /Gone through from the first page and from the sitemap in [\d.]+ m?s, with no script run\./,
    );
    await expect(walk).toContainText('The sitemap names its addresses at shop.example; they were taken for this site');
    await expect(panel.getByRole('status', { name: 'Against the base' })).toContainText(
      'No base is known to compare with, so the findings are shown as they are.',
    );

    // Each finding says whether it is an error or a warning, and what is wrong; the errors stand first.
    const findings = checks.list(panel, 'Findings');
    await expect(findings).toHaveCount(7);
    await expect(findings.nth(0)).toContainText(
      'Error/private/notes is in the sitemap, and /robots.txt closes it to Googlebot, Bingbot and all robots (Disallow: /private/, line 2).',
    );
    await expect(findings.nth(1)).toContainText(
      'Error/hidden is in the sitemap and tells robots to keep it out of the index (noindex).',
    );
    await expect(findings.nth(2)).toContainText('Error/gone answers 404. It is linked from /.');
    await expect(findings.nth(3)).toContainText('Warning/robots.txt, line 3: Crawl-delay is not part of the standard');
    await expect(findings.nth(4)).toContainText('Warning/Tea redirects to /tea with 302, which says “for now”.');
    await expect(findings.nth(5)).toContainText('Warning/soft answers 200 and says it is not found');
    await expect(findings.nth(6)).toContainText(
      'Warning/lonely is in the sitemap, and no page of the site links to it.',
    );
    // Names of addresses are shown as code, not with the marks the sentence came with.
    await expect(findings.nth(2).locator('code', { hasText: /^\/gone$/ })).toBeVisible();

    // The table: every address that was asked, the ones with something wrong first.
    const rows = panel.getByRole('table').getByRole('row');
    await expect(rows).toHaveCount(9);
    await expect(rows.nth(0)).toHaveText(/Address\s*Answer\s*Canonical\s*Sitemap\s*robots\.txt\s*Findings/);
    await expect(rows.nth(1)).toHaveText(/^\/gone\s*404\s*not in it\s*open\s*1\s*$/);
    await expect(checks.tableRow(panel, '/hidden')).toHaveText(/200 · noindex\s*none named\s*in it\s*open\s*1/);
    await expect(checks.tableRow(panel, '/private/notes')).toHaveText(/200\s*none named\s*in it\s*closed to all\s*1/);
    await expect(checks.tableRow(panel, '/Tea')).toHaveText(/302 → \/tea\s*not in it\s*open\s*1/);
    await expect(checks.tableRow(panel, '/tea')).toHaveText(/200\s*itself\s*in it\s*open\s*none/);
    await expect(rows.last()).toHaveText(/^\/tea/);

    // robots.txt is shown as it was sent, with what it closes to the search robots; and the sitemap.
    const robots = panel.getByRole('region', { name: 'robots.txt' });
    await expect(robots.getByLabel('The robots.txt of the site')).toHaveText(SHOP_ROBOTS.trim());
    await expect(robots.getByRole('list', { name: 'What robots.txt closes' }).getByRole('listitem')).toHaveText([
      'Googlebot: closed are /private/ (it goes by the lines for all robots).',
      'Bingbot: closed are /private/ (it goes by the lines for all robots).',
      'Every other robot: closed are /private/.',
    ]);
    await expect(panel.getByRole('region', { name: 'Sitemap' })).toContainText(
      '/sitemap.xml (named by robots.txt) lists 5 addresses.',
    );

    // Every address was asked once, under the name of a browser, and no script of a page ran.
    const pages = served.asked.map((one) => one.path).filter((one) => !one.startsWith('/ae-no-such-page'));
    expect([...pages].sort()).toEqual(
      [
        '/',
        '/Tea',
        '/gone',
        '/hidden',
        '/lonely',
        '/private/notes',
        '/robots.txt',
        '/sitemap.xml',
        '/soft',
        '/tea',
      ].sort(),
    );

    // What was found stays with the task: it is there when Checks is opened again.
    await app.showView('Code');
    await app.showView('Checks');
    await expect(checks.row('Indexing')).toContainText('3 errors, 4 warnings');
    await checks.row('Indexing').click();
    await expect(checks.list(checks.panel('Indexing'), 'Findings')).toHaveCount(7);
  });

  test('IDX-02 a robots.txt that is a file of the task has its findings on the lines of that file, and a sitemap that cannot be read is told with where', async ({
    app,
    project,
  }) => {
    // The site serves what lies in the folder of the task under public/, as a server of files does.
    let folder = '';
    const files = await site((at) => {
      if (at === '/') return '<!doctype html><html lang="en"><title>Shop</title><h1>Shop</h1>';
      try {
        const body = readFileSync(path.join(folder, 'public', at.split('?')[0]!), 'utf8');
        return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body };
      } catch {
        return null;
      }
    });
    const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, files.address);
    folder = await app.folderOf(taskId);
    mkdirSync(path.join(folder, 'public'), { recursive: true });
    writeFileSync(
      path.join(folder, 'public/robots.txt'),
      'User-agent: *\nDisalow: /cart\nDisallow: private\n\nSitemap: /sitemap.xml\n',
    );
    writeFileSync(
      path.join(folder, 'public/sitemap.xml'),
      '<urlset>\n<url><loc>https://shop.example/</loc></url>\n<url><loc>https://shop.example/a?x=1&y=2</loc></url>\n</urlset>\n',
    );

    await checks.row('Indexing').click();
    const panel = checks.panel('Indexing');
    await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();
    const findings = checks.list(panel, 'Findings');
    await expect(findings).toHaveCount(3);

    // The sitemap is not XML a robot can read, and the finding says where it breaks.
    const broken = findings.filter({ hasText: 'The sitemap /sitemap.xml cannot be read' });
    await expect(broken).toContainText('Error');
    await expect(broken).toContainText(/\(line 3, column \d+\)/);
    await expect(broken).toContainText('public/sitemap.xml, line 3');

    // A line robots skip, on the line of the file it stands on.
    const typo = findings.filter({ hasText: 'Disalow is not a line robots know' });
    await expect(typo).toContainText('Warning/robots.txt, line 2:');
    await expect(typo).toContainText('public/robots.txt, line 2');
    const rule = findings.filter({ hasText: 'Disallow: private does not begin with /' });
    await expect(rule).toContainText('public/robots.txt, line 3');
    await expect(panel.getByRole('region', { name: 'robots.txt' })).toContainText(
      '/robots.txt, which is the file public/robots.txt of this task:',
    );

    await rule.getByRole('button', { name: 'Open in code' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.tab('robots.txt')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 3, column \d+$/)).toBeVisible();
  });

  test('IDX-03 a walk stops after the number of addresses it is set to, and asks another site only when that is allowed', async ({
    app,
    project,
  }) => {
    // Another server of this computer stands for another site.
    const other = await startOtherSite();
    sites.push(other);
    const served = await site(shop([`http://${other.address}/there`, `http://${other.address}/dead`]));
    const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, served.address);
    await checks.row('Indexing').click();
    const panel = checks.panel('Indexing');
    const kept = await checks.openKept(panel);
    const caps = () => app.core.request<{ caps: { pages: number }; outside: boolean }>('indexing.get', { taskId });

    // Held to three addresses, the walk says where it stopped and what it left unasked.
    const most = kept.getByRole('spinbutton', { name: 'Stop after this many addresses' });
    await expect(most).toHaveValue('200');
    await expect(kept.getByRole('spinbutton', { name: 'Stop after this many seconds' })).toHaveValue('60');
    await most.fill('3');
    await most.blur();
    await expect.poll(async () => (await caps()).caps.pages).toBe(3);
    await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();
    const walk = panel.getByRole('status', { name: 'How the site was gone through' });
    await expect(walk).toContainText(
      'It stopped at 3 addresses, which is as far as a walk is set to go: 5 addresses that were known were not asked.',
    );
    await expect(walk).toContainText('What only a walk to the end can tell (a page no page links to) is not said.');
    await expect(panel.getByRole('table').getByRole('row')).toHaveCount(4);
    await expect(panel).not.toContainText('no page of the site links to it');

    // To the end again. The two links to the other site are counted, and the other site hears nothing.
    await most.fill('200');
    await most.blur();
    await expect.poll(async () => (await caps()).caps.pages).toBe(200);
    await checks.head.getByRole('button', { name: 'Go through the site again' }).click();
    await expect(panel).toContainText(
      '2 links lead to other sites. None was asked: other sites are asked only when you allow it below.',
    );
    expect(other.asked).toEqual([]);

    // Allowed, each is asked once whether it answers, and no more of it is read.
    await kept.getByRole('checkbox', { name: 'Ask other sites whether the links to them answer' }).check();
    await expect.poll(async () => (await caps()).outside).toBe(true);
    await checks.head.getByRole('button', { name: 'Go through the site again' }).click();
    await expect(panel).toContainText(
      '2 of them were asked whether they answer, without reading what they answer with.',
    );
    await expect(checks.list(panel, 'Findings').filter({ hasText: 'which / links to, answers 404' })).toContainText(
      `Warninghttp://${other.address}/dead, which / links to, answers 404.`,
    );
    expect([...other.asked].sort()).toEqual(['HEAD /dead', 'HEAD /there']);
  });

  test('IDX-04 a walk says how far it is while it goes, and stops when told, keeping what it had gathered', async ({
    app,
    project,
  }) => {
    const slow = await startSlowSite(200);
    sites.push(slow);
    const { site: checks } = await openSiteChecks(app, (await project()).dir, slow.address);
    await checks.row('Indexing').click();
    const panel = checks.panel('Indexing');
    await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();

    // While it goes: the row and the list say so, and the button stops it.
    await expect(checks.row('Indexing')).toContainText('going through the site');
    const going = panel.getByRole('status', { name: 'How far the walk is' });
    await expect(going).toContainText(/Going through the site: \d+ address(es)? read, \d+ more known\./);
    await checks.head.getByRole('button', { name: 'Stop', exact: true }).click();

    await expect(panel.getByRole('status', { name: 'How the site was gone through' })).toContainText(
      /You stopped it: \d+ address(es)? that (was|were) known (was|were) not asked\. What it had gathered by then is below\./,
    );
    await expect(going).toHaveCount(0);
    await expect(checks.head.getByRole('button', { name: 'Go through the site again' })).toBeVisible();
    // What was read before the stop is in the table.
    await expect(checks.tableRow(panel, '/')).toHaveText(/200/);
    // And nothing more is asked of the site once the walk has ended.
    const asked = slow.asked.length;
    await expect(checks.row('Indexing')).not.toContainText('going through the site');
    expect(slow.asked.length).toBe(asked);
  });

  test('IDX-05 with a base, what the task added or broke comes first, and what the base has too is folded', async ({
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

    await expect(panel.getByRole('heading', { level: 3 }).first()).toHaveText(
      `5 addresses of ${task.address}: 1 error, 2 warnings`,
    );
    await expect(panel.getByRole('status', { name: 'Against the base' })).toHaveText(
      `Against the same walk through the base at ${base.address} (5 addresses): 2 new findings, 1 fixed, 1 as before.`,
    );
    await expect(checks.row('Indexing')).toContainText('1 error, 2 warnings, 2 new with this task');

    // A new route that is not in the sitemap, and a redirect that became one "for now".
    const fresh = checks.list(panel, 'New with this task');
    await expect(fresh).toHaveCount(2);
    await expect(fresh.nth(0)).toContainText('Warning/new is a page robots may index, and it is not in the sitemap.');
    await expect(fresh.nth(1)).toContainText('Warning/old redirected with 301 on the base and redirects with 302 now.');
    // What the base had wrong and the task has not.
    const fixed = checks.list(panel, 'Fixed by this task');
    await expect(fixed).toHaveText(['Fixed/broken answers 404. It is linked from /.']);
    // What both have is one press away.
    const same = panel.locator('details.seo-before');
    await expect(same.locator('summary')).toContainText('As before 1');
    await expect(checks.list(panel, 'As before')).toBeHidden();
    await same.locator('summary').click();
    await expect(checks.list(panel, 'As before')).toHaveText([/^Error\/missing answers 404\. It is linked from \/\.$/]);

    // The address the base does not have is marked in the table.
    await expect(checks.tableRow(panel, '/new')).toHaveText(
      /^\/new\s*new\s*200\s*none named\s*not in it\s*open\s*1\s*$/,
    );
    await expect(checks.tableRow(panel, '/tea')).not.toContainText('new');
    // The base was gone through the same way, and nothing else was.
    expect(base.asked.map((one) => one.path)).toContain('/broken');

    // A base that is the task itself is refused in words, and the findings stand unmarked.
    await app.core.request('seo.set', { taskId, base: task.address });
    await checks.head.getByRole('button', { name: 'Go through the site again' }).click();
    await expect(panel.getByRole('status', { name: 'Against the base' })).toContainText(
      'The base and the task are one service',
    );
    await expect(checks.list(panel, 'Findings')).toHaveCount(2);
  });

  test('IDX-06 what the walk found goes to the agent with one press, and a task is written from it', async ({
    app,
    project,
  }) => {
    const served = await site(shop());
    const { site: checks } = await openSiteChecks(app, (await project()).dir, served.address);
    await checks.row('Indexing').click();
    const panel = checks.panel('Indexing');
    await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();
    await expect(checks.list(panel, 'Findings')).toHaveCount(7);

    await panel.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(panel).toContainText('It goes along with your next message.');
    const shown = app.conversation.getByRole('region', {
      name: `From the preview: Indexing of ${served.address}: 7 findings`,
    });
    await expect(shown).toContainText(
      `The site of this task at ${served.address} was gone through the way a search robot goes: 8 addresses.`,
    );
    await expect(shown).toContainText('- [error] /gone answers 404. It is linked from /.');
    await expect(shown).toContainText('- [warning] /lonely is in the sitemap, and no page of the site links to it.');

    // A task of its own, on Home, with every finding in it and what done means. Nothing starts by itself.
    await panel.getByRole('button', { name: 'Write a task from this' }).click();
    const box = app.page.getByRole('textbox', { name: 'New task' });
    await expect(box).toHaveValue('Fix what keeps search robots from indexing the site: 7 findings');
    const goes = app.page.getByRole('region', { name: 'What goes with the task' });
    await goes.getByText('Read it').click();
    await expect(goes.getByLabel('What was found')).toContainText(
      '- [error] /hidden is in the sitemap and tells robots to keep it out of the index (noindex).',
    );
    await expect(goes.getByLabel('What was found')).toContainText(
      '- going through the site again finds none of the above',
    );
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`IDX-07 the list, the table and what is kept pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      const base = await site(before);
      const task = await site(after);
      const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, task.address);
      await app.core.request('seo.set', { taskId, base: base.address });
      await checks.row('Indexing').click();
      const panel = checks.panel('Indexing');
      await checks.head.getByRole('button', { name: 'Go through the site', exact: true }).click();
      await expect(checks.list(panel, 'New with this task')).toHaveCount(2);
      await checks.openKept(panel);
      await panel.locator('details.seo-before summary').click();

      const found = await new AxeBuilder({ page: app.page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .include('.center')
        .include('[aria-label="Done when"]')
        .analyze();
      const problems = found.violations.flatMap((rule) =>
        rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
      );
      expect(problems).toEqual([]);
    });
  }
});
