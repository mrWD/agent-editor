import AxeBuilder from '@axe-core/playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT } from './support/app';
import { expect, test } from './support/fixtures';
import { BUILT_PAGE, startSite, type Page, type Site } from './support/seoPages';
import { openSiteChecks, teaSite } from './support/sitePages';

/** A site as `teaSite` describes it, with one more page that builds itself in the browser. */
const tea = (options: Parameters<typeof teaSite>[0] = {}) => {
  const at = teaSite(options);
  return (path: string, request: { headers: Record<string, unknown> }) =>
    path === '/built' ? BUILT_PAGE : at(path, String(request.headers['user-agent'] ?? ''));
};

/** A paragraph too long to be quoted whole: 162 words, written in no file of the task. */
const LONG_ANSWER =
  `Three minutes. ${'Leaves picked late in the year want a little longer, and leaves cut fine want less. '.repeat(10)}`.trim();

/**
 * A guide whose text says when it was written and the markup does not, with a question answered
 * at once and one answered at great length, a head that asks for no snippets, and questions a
 * script adds in the browser.
 */
const GUIDE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>How to brew green tea</title>
<meta name="robots" content="index, follow, nosnippet">
</head>
<body>
<h1>How to brew green tea</h1>
<p>Updated 3 December 2026</p>
<h2>How hot should the water be?</h2>
<p>Between 70 and 80 degrees.</p>
<h2>How long does it steep?</h2>
<p>${LONG_ANSWER}</p>
<section id="more"></section>
<script>
  var more = document.getElementById('more');
  [['h2', 'Questions'], ['p', 'Can the leaves be used twice? Yes, and a second cup wants a minute longer than the first, with water a little hotter, because the leaves have opened and give their taste more slowly than before.']].forEach(function (one) {
    var el = document.createElement(one[0]);
    el.textContent = one[1];
    more.appendChild(el);
  });
</script>
</body>
</html>
`;

const GUIDE_ROBOTS = 'User-agent: GPTBot\nDisallow: /\n';
const GUIDE_LLMS = '# Tea shop\n\n> Loose leaf tea from Uji.\n\n## Pages\n\n- [Lost](/lost.md)\n';

/** The site of the guide: its robots.txt and llms.txt, and a first page that links to the guide. */
const guide = (path: string) => {
  const plain = (body: string) => ({ status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body });
  switch (path) {
    case '/robots.txt':
      return plain(GUIDE_ROBOTS);
    case '/llms.txt':
      return plain(GUIDE_LLMS);
    case '/':
      return '<!doctype html><html lang="en"><title>Tea shop</title><h1>Tea shop</h1><a href="/guide">Guide</a></html>';
    case '/guide':
      return GUIDE;
    default:
      return null;
  }
};

/** The files of the task the guide and its files for robots were written in, as the server sends them. */
const GUIDE_FILES: Record<string, string> = {
  'src/pages/Guide.tsx':
    'export function Guide() {\n  return (\n    <main>\n      <meta name="robots" content="index, follow, nosnippet" />\n      <h1>How to brew green tea</h1>\n      <p>Updated 3 December 2026</p>\n      <h2>How hot should the water be?</h2>\n      <p>Between 70 and 80 degrees.</p>\n      <h2>How long does it steep?</h2>\n      <p>{LONG_ANSWER}</p>\n    </main>\n  );\n}\n',
  'public/robots.txt': GUIDE_ROBOTS,
  'public/llms.txt': GUIDE_LLMS,
};

/**
 * A guide as a React app built for development serves it: rendered whole on the server, then taken
 * over in the browser, where React (up to 18) notes on each element where it was written. The
 * paragraph is too long to be quoted whole. `root` is the task's folder, which the notes name.
 */
const keepPage = (root: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>How to keep green tea</title>
</head>
<body>
<main>
<h1>How to keep green tea</h1>
<p id="keep">${LONG_ANSWER}</p>
</main>
<script>
  function Keep() {}
  document.getElementById('keep')['__reactFiber$dev'] = {
    type: 'p',
    _debugSource: { fileName: ${JSON.stringify(`${root}/src/pages/Keep.tsx`)}, lineNumber: 6, columnNumber: 7 },
    return: { type: Keep, return: null },
  };
</script>
</body>
</html>
`;

/** The component the guide was written in: its paragraph over many lines of JSX, as such text is. */
const KEEP_FILES: Record<string, string> = {
  'src/pages/Keep.tsx': [
    'export function Keep() {',
    '  return (',
    '    <main>',
    '      <h1>How to keep green tea</h1>',
    '      {/* Written as the text reads, one sentence to a line. */}',
    '      <p>',
    ...LONG_ANSWER.split(/(?<=\.) /).map((sentence) => `        ${sentence}`),
    '      </p>',
    '    </main>',
    '  );',
    '}',
    '',
  ].join('\n'),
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
    await expect(checks.head.getByRole('button', { name: 'Look again' })).toBeVisible();
    await expect(checks.head).toContainText(served.address);
    await expect(checks.head.getByRole('button', { name: /^\/: change the page/ })).toBeVisible();
    await expect(panel.getByRole('status', { name: 'Against the base' })).toHaveText(
      /^2 errors · \d warnings? · no base to compare with$/,
    );
    await expect(panel.getByRole('heading', { level: 3 }).first()).toHaveText(
      /^Perplexity cannot fetch it, .*and llms\.txt has a dead link$/,
    );
    await expect(checks.row('AI search')).toContainText(/2 errors, \d warnings?$/);

    // Who gets the page: the crawler turned away at the door stands out, the others are counted.
    const who = panel.getByRole('region', { name: 'Who gets this page · 18 crawlers' });
    await expect(who.getByRole('list', { name: 'Crawlers that stand out' }).getByRole('listitem')).toHaveText([
      /PerplexityBot gets 403 at \/\s*Perplexity · robots\.txt lets it in$/,
    ]);
    await expect(who.getByRole('img')).toHaveAccessibleName('16 read it, 1 closed by robots.txt, 1 turned away');
    await expect(who).toContainText('16 read it · 1 closed by robots.txt: GPTBot · 1 turned away');
    await expect(panel.getByRole('region', { name: 'Crawlers', exact: true })).toHaveCount(0);

    // The table, one press away: the crawlers under what each is for, the ones an AI search answers from first.
    await who.getByRole('button', { name: 'All 18' }).click();
    const crawlers = panel.getByRole('region', { name: 'Crawlers', exact: true });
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
    await expect(checks.head.getByRole('button', { name: 'Look again' })).toBeVisible();

    // Folded beside the page, with how it stands in its head; opened, every line of it.
    const fold = panel.locator('.ai-fold details', { hasText: 'llms.txt' });
    await expect(fold.locator('summary')).toHaveText('!llms.txt1 error');
    await checks.openFold(panel, 'llms.txt');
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
    await expect(checks.head.getByRole('button', { name: 'Look again' })).toBeVisible();
    await expect(checks.head.getByRole('button', { name: /^\/brewing: change the page/ })).toBeVisible();

    // The rules the page passes are named; every rule, with why it matters, is one press away.
    await expect(panel.getByRole('list', { name: 'Rules the page passes' })).toContainText('One main heading');
    await panel.getByRole('button', { name: 'All 12 rules' }).click();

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
    await expect(checks.head.getByRole('button', { name: /^\/built: change the page/ })).toBeVisible();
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
      new RegExp(`^1 error · \\d+ warnings? · 1 new with this task · 1 fixed · against ${base.address}$`),
    );
    // In the summary of who gets the page, the crawler the task shut out is new.
    const who = panel.getByRole('region', { name: 'Who gets this page · 18 crawlers' });
    await expect(who).toContainText('1 closed by robots.txt: GPTBot new');
    await expect(who.getByRole('list', { name: 'Crawlers that stand out' })).toContainText(
      'Perplexity · robots.txt lets it in · on the base too',
    );
    await who.getByRole('button', { name: 'All 18' }).click();
    const crawlers = panel.getByRole('region', { name: 'Crawlers', exact: true });
    const closed = checks.tableRow(crawlers, 'GPTBot');
    await expect(closed).toContainText('Notenew');
    await expect(closed).toContainText(
      'On the base: Let in by /robots.txt, and the server answers it as it answers a browser.',
    );
    // Turned away on the base too: an error, and not one the task brought.
    const turnedAway = checks.tableRow(crawlers, 'PerplexityBot');
    await expect(turnedAway).toContainText('Error');
    await expect(turnedAway).not.toContainText('new');
    await checks.openFold(panel, 'Better with this task');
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
    await expect(withModel).toHaveCount(0);
    const said = await app.messages.count();

    // The draft of llms.txt: the message names the pages of the site, and nothing is sent.
    await panel.getByRole('button', { name: 'Draft llms.txt' }).click();
    await expect(withModel).toContainText(`not the editor, but ${AGENT}, the agent of this task`);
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
    await expect(withModel).toHaveCount(0);
    await expect(app.messages).toHaveCount(said);

    // The questions: the message carries the page's text, and goes only when sent. After a look the
    // button stands over the page it asks about.
    await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();
    await panel
      .getByRole('region', { name: 'The page as a crawler gets it' })
      .getByRole('button', { name: 'Ask a model what it would quote' })
      .click();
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

  /**
   * Looks at a site, `page` set in the field for the page that is gone through. `pageAt` is given
   * the task's folder too; `files` are written into it first.
   */
  const lookAt = async (
    app: Parameters<typeof openSiteChecks>[0],
    folder: string,
    pageAt: (path: string, root: string) => Page,
    page: string,
    files: Record<string, string> = {},
  ) => {
    let root = '';
    const served = await site((at) => pageAt(at, root));
    const { site: checks, taskId } = await openSiteChecks(app, folder, served.address);
    root = await app.folderOf(taskId);
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    await checks.row('AI search').click();
    const panel = checks.panel('AI search');
    const kept = await checks.openKept(panel);
    const field = kept.getByRole('textbox', { name: 'The page that is gone through rule by rule' });
    await field.fill(page);
    await field.blur();
    await expect
      .poll(() => app.core.request<{ path: string }>('aisearch.get', { taskId }).then((one) => one.path))
      .toBe(page);
    await kept.locator('summary').click();
    await checks.head.getByRole('button', { name: 'Look at the site', exact: true }).click();
    await expect(checks.head.getByRole('button', { name: 'Look again' })).toBeVisible();
    return { checks, panel, taskId, served };
  };

  /** Looks at the guide, its page set in the field for it. */
  const lookAtGuide = (app: Parameters<typeof openSiteChecks>[0], folder: string, files = false) =>
    lookAt(app, folder, guide, '/guide', files ? GUIDE_FILES : {});

  test('GEO-14 the page is shown as a crawler gets it, the passages the findings are about marked and numbered', async ({
    app,
    project,
  }) => {
    const { panel, checks } = await lookAtGuide(app, (await project()).dir);
    await expect(checks.head.getByRole('group', { name: 'Show the page' }).getByRole('button')).toHaveText([
      'As a crawler gets it',
      'As a reader sees it',
    ]);
    const page = panel.getByRole('region', { name: 'The page as a crawler gets it' });
    await expect(page).toContainText(/No script run · (\d+) of (\d+) words/);
    await expect(page).toContainText('head: index, follow, nosnippet');

    // The text the server sends, top to bottom; what a script adds is not in it, and stands where a reader meets it.
    const text = page.getByRole('group', { name: 'The text in the HTML' });
    await expect(text).toContainText('How to brew green tea');
    await expect(text).not.toContainText('Can the leaves be used twice?');
    await expect(text.getByRole('group', { name: 'Marked 2: a date the markup does not name' })).toHaveText(
      '2a date the markup does not nameUpdated 3 December 2026',
    );
    await expect(text.getByRole('group', { name: 'a short answer right under the question' })).toContainText(
      'How hot should the water be?Between 70 and 80 degrees.',
    );
    const long = text.getByRole('group', { name: 'Marked 3 and 4: no short answer: 162 words under it' });
    await expect(long).toContainText('How long does it steep?Three minutes.');
    const late = text.getByRole('group', { name: 'Marked 5: not in the HTML, built in the browser' });
    await expect(late).toHaveText(/^5Not in the HTML: built in the browserQuestions · 2 passages · \d+ words$/);

    // Beside it, each mark with what was found, numbered from the top of the page down; what is
    // about nothing on the page comes last.
    const marks = panel.getByRole('list', { name: 'Marked on this page' }).getByRole('listitem');
    await expect(marks).toHaveCount(8);
    await expect(marks.nth(0)).toContainText('1The page tells search engines to show no piece of its text');
    await expect(marks.nth(1)).toContainText('2The page shows a date in its text');
    await expect(marks.nth(2)).toContainText(
      '3' + '1 of 2 headings that are questions has no short answer right under it',
    );
    await expect(marks.nth(3)).toContainText('4One paragraph is longer than 150 words; the longest has 162.');
    await expect(marks.nth(4)).toContainText(/^5\d+% of the text a reader sees is in the HTML the server sends/);
    await expect(marks.nth(5)).toContainText('6The page does not say who wrote it, in the markup or in the text.');
    await expect(marks.nth(5).getByRole('button')).toHaveCount(0);
    await expect(panel.getByRole('region', { name: /^As they should be/ })).toContainText('4 of 12 rules');
    await expect(panel.getByRole('list', { name: 'Rules the page passes' }).getByRole('listitem')).toHaveText([
      '✓One main heading',
      '✓Sections',
      '✓Lists and tables',
      '✓Numbers in its text',
      'All 12 rules',
    ]);

    // A mark is brought into sight on the page.
    await marks.nth(3).getByRole('button', { name: 'Show on the page' }).click();
    await expect(long).toBeInViewport();

    // As a reader sees it: the text after the scripts ran, what exists only then marked, the rest as before.
    await checks.head.getByRole('button', { name: 'As a reader sees it' }).click();
    await expect(checks.head.getByRole('button', { name: 'As a reader sees it' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const reader = panel.getByRole('region', { name: 'The page as a reader sees it' });
    await expect(reader).toContainText(/After its scripts ran · \d+ words/);
    const seen = reader.getByRole('group', { name: 'The text after its scripts ran' });
    // What the script built stands together in one box, where the reader meets it.
    await expect(seen.getByRole('group', { name: 'Marked 5: only after JavaScript' })).toHaveText(
      /^5only after JavaScriptHeading 2: QuestionsCan the leaves be used twice\?/,
    );
    await expect(seen.getByRole('group', { name: 'Marked 2: a date the markup does not name' })).toBeVisible();
  });

  test('GEO-15 a finding opens the file and the line it was written on, only where that is known exactly', async ({
    app,
    project,
  }) => {
    const { panel, checks } = await lookAtGuide(app, (await project()).dir, true);
    const marks = panel.getByRole('list', { name: 'Marked on this page' }).getByRole('listitem');
    // The tag of the head and the date: each found on one line of the task's files.
    await expect(marks.nth(0).getByRole('button', { name: /^Open / })).toHaveText('Open Guide.tsx:4');
    await expect(marks.nth(1).getByRole('button', { name: /^Open / })).toHaveText('Open Guide.tsx:6');
    // The long paragraph is written in no file as it reads, and nothing is missing has a line: no button.
    await expect(marks.nth(3).getByRole('button', { name: /^Open / })).toHaveCount(0);
    await expect(marks.nth(5).getByRole('button', { name: /^Open / })).toHaveCount(0);

    // robots.txt and llms.txt are files of the task: the line that keeps a crawler out, the line a dead link stands on.
    await checks.openFold(panel, 'llms.txt');
    await expect(
      panel.getByRole('list', { name: 'How llms.txt stands' }).getByRole('button', { name: /^Open / }),
    ).toHaveText(['Open llms.txt:7']);
    await panel.getByRole('button', { name: 'All 18' }).click();
    const crawlers = panel.getByRole('region', { name: 'Crawlers', exact: true });
    await expect(checks.tableRow(crawlers, 'GPTBot').getByRole('button', { name: /^Open / })).toHaveText(
      'Open robots.txt:2',
    );
    await expect(checks.tableRow(crawlers, 'ClaudeBot').getByRole('button', { name: /^Open / })).toHaveCount(0);

    await marks.nth(1).getByRole('button', { name: 'Open Guide.tsx:6' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.tab('Guide.tsx')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 6, column \d+$/)).toBeVisible();
  });

  test('GEO-17 a paragraph written over several lines of JSX opens on the line it begins on, as React noted it', async ({
    app,
    project,
  }) => {
    const home =
      '<!doctype html><html lang="en"><title>Tea shop</title><h1>Tea shop</h1><a href="/keep">Keep</a></html>';
    const keep = (at: string, root: string) => (at === '/keep' ? keepPage(root) : at === '/' ? home : null);
    const { panel } = await lookAt(app, (await project()).dir, keep, '/keep', KEEP_FILES);
    const marks = panel.getByRole('list', { name: 'Marked on this page' }).getByRole('listitem');
    const long = marks.filter({ hasText: 'One paragraph is longer than 150 words; the longest has 162.' });
    await expect(long).toHaveCount(1);
    // Its words stand on no one line of the file: only the page's own word says where it is.
    await expect(long.getByRole('button', { name: /^Open / })).toHaveText('Open Keep.tsx:6');
    await long.getByRole('button', { name: 'Open Keep.tsx:6' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(app.tab('Keep.tsx')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText(/^Line 6, column \d+$/)).toBeVisible();
  });

  test('GEO-16 the agent is asked to fix every error and warning at once, told where each was written', async ({
    app,
    project,
  }) => {
    const { panel } = await lookAtGuide(app, (await project()).dir, true);
    const fix = panel.getByRole('button', { name: /^Ask agent to fix all \d+$/ });
    // The dead link of llms.txt, and the seven warnings of the page.
    await expect(fix).toHaveText('Ask agent to fix all 8');
    await fix.click();
    await expect(panel.getByRole('status').filter({ hasText: `Sent to ${AGENT}.` })).toBeVisible();
    const asked = app.messages.last();
    await expect(asked).toContainText('Fix what stands in the way of an AI search on the site of this task');
    await expect(asked).toContainText(
      '[warning] The page shows a date in its text, and does not say in the markup what it is',
    );
    await expect(asked).toContainText('(in src/pages/Guide.tsx:6)');
    await expect(asked).toContainText(
      '[error] /llms.txt, line 7: the link to /lost.md answers 404. (in public/llms.txt:7)',
    );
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
      await checks.openFold(panel, 'llms.txt');
      await panel.getByRole('button', { name: 'All 18' }).click();
      await panel.getByRole('button', { name: /^All \d+ rules$/ }).click();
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
