import AxeBuilder from '@axe-core/playwright';
import { AGENT } from './support/app';
import { expect, test } from './support/fixtures';
import { BUILT_PAGE, startSite, type Site } from './support/seoPages';
import { openSiteChecks, teaSite } from './support/sitePages';

/** A site as `teaSite` describes it, with one more page that builds itself in the browser. */
const tea = (options: Parameters<typeof teaSite>[0] = {}) => {
  const at = teaSite(options);
  return (path: string, request: { headers: Record<string, unknown> }) =>
    path === '/built' ? BUILT_PAGE : at(path, String(request.headers['user-agent'] ?? ''));
};

/**
 * The block "AI search" of Checks: what the crawlers of AI companies are told and answered, the
 * site's llms.txt, and how one page stands. Every test serves its own site, and closes it.
 */
test.describe('What an AI search makes of the site a task serves, in Checks', () => {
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

  test('GEO-01 each crawler has what robots.txt tells it and what the server answers under its name', async ({
    app,
    project,
  }) => {
    const served = await site(tea());
    const { site: checks } = await openSiteChecks(app, (await project()).dir, served.address);
    await expect(checks.row('AI search')).toContainText('not looked at yet');
    await checks.row('AI search').click();
    const panel = checks.panel('AI search');
    await expect(panel).toContainText('The site was not looked at in this task yet.');
    await expect(panel).toContainText('for each of the 18 crawlers of AI companies that are known');
    expect(served.asked).toEqual([]);

    await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();
    await expect(panel.getByRole('heading', { level: 3 }).first()).toContainText(
      `${served.address} and its page /: 2 errors`,
    );
    await expect(checks.head.getByRole('button', { name: 'Look again' })).toBeVisible();
    await expect(checks.row('AI search')).toContainText(/2 errors, \d warnings?$/);

    // The table: the crawlers under what each is for, the ones an AI search answers from first.
    const crawlers = panel.getByRole('region', { name: 'Crawlers' });
    await expect(crawlers).toContainText('under its name (/ and /brewing), set against what a browser gets.');
    const groups = crawlers.getByRole('rowgroup').filter({ has: app.page.locator('tr.site-group') });
    await expect(groups).toHaveCount(3);
    await expect(groups.nth(0).locator('tr.site-group')).toContainText('AI search');
    await expect(groups.nth(1).locator('tr.site-group')).toContainText('Acting for a person');
    await expect(groups.nth(2).locator('tr.site-group')).toContainText('Training');
    await expect(crawlers.locator('tbody tr:not(.site-group)')).toHaveCount(18);

    // Let in by robots.txt and turned away at the door: the error the table is for.
    const turnedAway = checks.tableRow(crawlers, 'PerplexityBot');
    await expect(turnedAway).toHaveText(
      /^PerplexityBot Perplexity\s*let in\s*\/: 403, turned away; \/brewing: 403, turned away\s*Error\s*\/robots\.txt lets it in, and at \/ it answers 403 where a browser gets 200\./,
    );
    // Closed by the lines that name it: a choice of the site, said and not counted against it.
    await expect(checks.tableRow(crawlers, 'GPTBot')).toHaveText(
      /^GPTBot OpenAI\s*closed\s*\/: 200; \/brewing: 200\s*Note\s*Closed: \/robots\.txt keeps it from the whole site, in the lines that name it\.$/,
    );
    await expect(checks.tableRow(crawlers, 'ClaudeBot')).toHaveText(
      /^ClaudeBot Anthropic\s*let in\s*\/: 200; \/brewing: 200\s*As it should be\s*Let in by \/robots\.txt, and the server answers it as it answers a browser\.$/,
    );
    // A name that only speaks in robots.txt is asked for nothing.
    await expect(checks.tableRow(crawlers, 'Google-Extended')).toContainText(
      'asks for nothing itself (Googlebot fetches)',
    );

    // Each crawler was asked for under the name it gives itself, at the two addresses and nowhere else.
    const asClaude = served.asked.filter((one) => one.agent.includes('ClaudeBot/')).map((one) => one.path);
    expect(asClaude).toEqual(['/', '/brewing']);
    const named = (token: string) => served.asked.some((one) => one.agent.includes(token));
    expect(['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'Claude-User', 'CCBot', 'Bytespider'].map(named)).toEqual(
      Array(6).fill(true),
    );
    expect(named('Google-Extended')).toBe(false);

    // What was found stays with the task.
    await app.showView('Code');
    await app.showView('Checks');
    await expect(checks.row('AI search')).toContainText('2 errors');
  });

  test('GEO-02 llms.txt is read by its format and its links are asked; a site without one is told so', async ({
    app,
    project,
  }) => {
    const served = await site(tea());
    const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, served.address);
    await checks.row('AI search').click();
    const panel = checks.panel('AI search');
    await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();

    const llms = panel.getByRole('region', { name: 'llms.txt' });
    await expect(llms.getByRole('list', { name: 'The files for models' }).getByRole('listitem')).toHaveText([
      '/llms.txt is there (1 KB): “Tea shop”, 1 section, 2 links.',
      '/llms-full.txt is not there (it answers 404).',
    ]);
    const lines = llms.getByRole('list', { name: 'How llms.txt stands' }).getByRole('listitem');
    await expect(lines).toHaveCount(2);
    await expect(lines.nth(0)).toContainText('Error/llms.txt, line 8: the link to /lost.md answers 404.');
    await expect(lines.nth(0)).toContainText('llms.txt is a proposal that few crawlers ask for yet.');
    await expect(lines.nth(1)).toContainText('NoteThere is no /llms-full.txt.');

    // The link that answers was asked once, like the one that does not.
    const asked = (path: string) => served.asked.filter((one) => one.path === path).length;
    expect([asked('/llms.txt'), asked('/llms-full.txt'), asked('/lost.md')]).toEqual([1, 1, 1]);

    // A site without the file: a note, not an error, and a way to have one drafted.
    const bare = await site(tea({ llms: null }));
    await app.core.request('aisearch.set', { taskId, service: bare.address });
    await checks.head.getByRole('button', { name: 'Look again' }).click();
    await expect(llms.getByRole('list', { name: 'The files for models' }).getByRole('listitem').first()).toHaveText(
      '/llms.txt is not there (it answers 404).',
    );
    await expect(lines).toHaveText([
      /^NoteThe site has no \/llms\.txt\. That is no fault: it is a proposal, not a standard\./,
    ]);
  });

  test('GEO-03 one page is gone through rule by rule, each a line that says why it matters, and its text is set against the HTML', async ({
    app,
    project,
  }) => {
    const served = await site(tea());
    const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, served.address);
    await checks.row('AI search').click();
    const panel = checks.panel('AI search');
    const kept = await checks.openKept(panel);
    const page = kept.getByRole('textbox', { name: 'The page that is gone through rule by rule' });
    const path = () => app.core.request<{ path: string }>('aisearch.get', { taskId }).then((one) => one.path);

    await page.fill('/brewing');
    await page.blur();
    await expect.poll(path).toBe('/brewing');
    await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();
    await expect(panel.getByRole('heading', { level: 3 }).first()).toContainText('and its page /brewing:');

    // The page was shown in a frame nobody sees and read as it stands: all of its text is in the HTML.
    const told = panel.getByRole('list', { name: 'What the page tells AI systems, and its text without JavaScript' });
    await expect(told.getByRole('listitem')).toHaveCount(2);
    await expect(told.getByRole('listitem').nth(0)).toContainText(
      'As it should beNothing in the page or in its headers asks AI systems to stay away from it',
    );
    await expect(told.getByRole('listitem').nth(1)).toContainText(
      /As it should be100% of the text a reader sees is in the HTML the server sends \((\d+) of \1 words\)\./,
    );

    // How quotable it is: ten rules, each a line with why it matters. No score anywhere.
    const rules = panel.getByRole('list', { name: 'How quotable the page is' }).getByRole('listitem');
    await expect(rules).toHaveCount(10);
    await expect(rules.nth(0)).toContainText('As it should beThe page has one main heading: “How to brew green tea”.');
    await expect(rules.nth(0)).toContainText('A model names a page by its main heading');
    await expect(rules.nth(2)).toContainText(
      'As it should beThe one heading that is a question is followed by a short answer (up to 80 words).',
    );
    await expect(rules.nth(3)).toContainText('The page has 1 list and 0 tables in its content.');
    await expect(rules.nth(5)).toContainText(
      'WarningThe page does not say who wrote it, in the markup or in the text.',
    );
    await expect(rules.nth(5)).toContainText('An answer that names its sources prefers one with a name on it');
    await expect(rules.nth(6)).toContainText('The page says when it was published, in the markup and in its text.');
    await expect(rules.nth(7)).toContainText('The text links to 1 source on 1 other site.');
    await expect(rules.nth(8)).toContainText(
      'The page describes Article in schema.org, and not Organization, Person, FAQPage.',
    );
    await expect(panel).not.toContainText(/\b\d+\s*\/\s*100\b|\bscore\b/i);

    // A page that builds itself in the browser: a reader sees its text, and the HTML has none of it.
    await page.fill('/built');
    await page.blur();
    await expect.poll(path).toBe('/built');
    await checks.head.getByRole('button', { name: 'Look again' }).click();
    await expect(panel.getByRole('heading', { level: 3 }).first()).toContainText('and its page /built:');
    await expect(told.getByRole('listitem').last()).toContainText(
      /^Error0% of the text a reader sees is in the HTML the server sends \(0 of \d+ words\)\. \d of its headings and paragraphs exist only after JavaScript\./,
    );
    await expect(told.getByRole('listitem').last()).toContainText(
      'Nearly every AI crawler reads the HTML the server sends and runs none of its scripts',
    );
    // How quotable it is, is read from that HTML: there is no main heading in it.
    await expect(rules.nth(0)).toContainText('WarningThe page has no main heading (<h1>).');
  });

  test('GEO-04 with a base, a crawler the task shut out is marked as new, and what the task mended is listed', async ({
    app,
    project,
  }) => {
    // On the base every crawler is let in, and llms.txt has a link that leads nowhere.
    const base = await site(tea({ robots: 'User-agent: *\nDisallow: /admin\n' }));
    const task = await site(
      tea({ llms: '# Tea shop\n\n> Loose leaf tea from Uji.\n\n## Pages\n\n- [Brewing](/brewing): how to brew\n' }),
    );
    const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, task.address);
    await app.core.request('seo.set', { taskId, base: base.address });
    await checks.row('AI search').click();
    const panel = checks.panel('AI search');
    await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();

    await expect(panel.getByRole('status', { name: 'Against the base' })).toHaveText(
      `Against the base at ${base.address}: 1 new with this task, 1 fixed. The page of the base was read as its server sends it.`,
    );
    const crawlers = panel.getByRole('region', { name: 'Crawlers' });
    const closed = checks.tableRow(crawlers, 'GPTBot');
    await expect(closed).toContainText('Notenew');
    await expect(closed).toContainText(
      'On the base: Let in by /robots.txt, and the server answers it as it answers a browser.',
    );
    // Turned away on the base too: an error, and not one the task brought.
    const turnedAway = checks.tableRow(crawlers, 'PerplexityBot');
    await expect(turnedAway).toContainText('Error');
    await expect(turnedAway).not.toContainText('new');
    await expect(panel.getByRole('list', { name: 'Better with this task' }).getByRole('listitem')).toHaveText([
      'Fixed/llms.txt, line 8: the link to /lost.md answers 404.',
    ]);
    await expect(checks.row('AI search')).toContainText('1 new with this task');
  });

  test('GEO-05 a model is asked only through a message to the agent that is shown before it is sent', async ({
    app,
    project,
  }) => {
    const served = await site(tea());
    const { site: checks } = await openSiteChecks(app, (await project()).dir, served.address);
    await checks.row('AI search').click();
    const panel = checks.panel('AI search');
    const withModel = panel.getByRole('region', { name: 'With a model' });
    await expect(withModel).toContainText(`not the editor, but ${AGENT}, the agent of this task`);
    const said = await app.messages.count();

    // The draft of llms.txt: the message names the pages of the site, and nothing is sent.
    await withModel.getByRole('button', { name: 'Draft llms.txt' }).click();
    const draft = withModel.getByRole('group', { name: `Draft llms.txt: the message to ${AGENT}` });
    await expect(draft.getByRole('status')).toHaveText(
      `Nothing has been sent yet. Sending puts this before ${AGENT} as a message of this task, so it spends ${AGENT}'s tokens like any other message. What it will cost cannot be known before the answer; the head of the conversation shows what the task has cost so far.`,
    );
    await expect(draft).toContainText('The message names 3 pages of the site, with their titles and headings.');
    const message = draft.getByRole('textbox', { name: 'The message, which you can change before it goes' });
    await expect(message).toHaveValue(/^Draft an `llms\.txt` for this site:/);
    await expect(message).toHaveValue(
      /- `\/brewing`: “How to brew green tea”\. Headings: How to brew green tea; How hot should the water be\?/,
    );
    await expect(app.messages).toHaveCount(said);
    await draft.getByRole('button', { name: 'Do not send' }).click();
    await expect(draft).toHaveCount(0);
    await expect(app.messages).toHaveCount(said);

    // The questions: the message carries the page's text, and goes only when sent.
    await withModel.getByRole('button', { name: 'Ask a model' }).click();
    const ask = withModel.getByRole('group', { name: `Ask a model: the message to ${AGENT}` });
    await expect(ask).toContainText(/The message carries the text of the page as its server sends it: \d+ words\./);
    const question = ask.getByRole('textbox', { name: 'The message, which you can change before it goes' });
    await expect(question).toHaveValue(/^Below is the text of the page `\/` \(“Tea shop”\), as its server sends it/);
    await expect(question).toHaveValue(/1\. Write 3 to 5 questions/);
    await expect(question).toHaveValue(/quote the paragraph or paragraphs you took it from, word for word/);
    await expect(app.messages).toHaveCount(said);

    await ask.getByRole('button', { name: `Send to ${AGENT}` }).click();
    await expect(app.messages.last()).toContainText('Below is the text of the page');
    await expect(app.messages.last()).toContainText('Write 3 to 5 questions');
    await expect(ask).toHaveCount(0);
  });

  test('GEO-06 what was found goes to the agent with one press, and a task is written from it', async ({
    app,
    project,
  }) => {
    const served = await site(tea());
    const { site: checks } = await openSiteChecks(app, (await project()).dir, served.address);
    await checks.row('AI search').click();
    const panel = checks.panel('AI search');
    await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();
    await expect(checks.head.getByRole('button', { name: 'Look again' })).toBeVisible();

    await panel.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(panel).toContainText('It goes along with your next message.');
    const shown = app.conversation.getByRole('region', {
      name: new RegExp(`^From the preview: AI search of ${served.address}: 2 errors, \\d warnings?$`),
    });
    await expect(shown).toContainText('no model was asked');
    await expect(shown).toContainText(
      '- [error] PerplexityBot (Perplexity): /robots.txt lets it in, and at / it answers 403 where a browser gets 200.',
    );
    await expect(shown).toContainText('- [note] GPTBot (OpenAI): Closed: /robots.txt keeps it from the whole site');
    await expect(shown).toContainText('- [error] /llms.txt, line 8: the link to /lost.md answers 404.');

    await panel.getByRole('button', { name: 'Write a task from this' }).click();
    const box = app.page.getByRole('textbox', { name: 'New task' });
    await expect(box).toHaveValue(/^Make the site readable and quotable for AI search: \d+ findings$/);
    const goes = app.page.getByRole('region', { name: 'What goes with the task' });
    await goes.getByText('Read it').click();
    await expect(goes.getByLabel('What was found')).toContainText(
      '- [error] PerplexityBot: /robots.txt lets it in, and at / it answers 403 where a browser gets 200.',
    );
    await expect(goes.getByLabel('What was found')).toContainText('Why it matters:');
    await expect(goes.getByLabel('What was found')).toContainText(/- geo( "\/[a-z]+")?: no errors; no warnings/);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`GEO-07 the table of crawlers, the lines and the message for a model pass the accessibility rules, in the ${theme} theme`, async ({
      app,
      project,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the markup is the same in every engine');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      const base = await site(tea({ robots: 'User-agent: *\nDisallow: /admin\n' }));
      const task = await site(tea());
      const { site: checks, taskId } = await openSiteChecks(app, (await project()).dir, task.address);
      await app.core.request('seo.set', { taskId, base: base.address });
      await checks.row('AI search').click();
      const panel = checks.panel('AI search');
      await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();
      await expect(checks.head.getByRole('button', { name: 'Look again' })).toBeVisible();
      await checks.openKept(panel);
      await panel.getByRole('button', { name: 'Draft llms.txt' }).click();
      await expect(
        panel.getByRole('textbox', { name: 'The message, which you can change before it goes' }),
      ).toBeVisible();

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
