import { describe, expect, it } from 'vitest';
import {
  baseLine,
  fetchedLine,
  movedLine,
  openLabel,
  pageWithoutScripts,
  placeOf,
  readSeo,
  readSeoKept,
  readStanding,
  robotName,
  seoBadge,
  seoChoice,
  seoChosen,
  seoFine,
  seoFixPrompt,
  seoForAgent,
  seoGravest,
  seoGroups,
  seoHeadline,
  seoJump,
  seoNumbered,
  seoPageMarks,
  seoReadLine,
  seoSnippet,
  shareLine,
  taskFromSeo,
  withoutForAgent,
  withoutHeadline,
  type SeoFinding,
  type SeoResult,
} from './seo';

/** What the core answers for a page with two findings, one of them new with the task. */
const answer = () => ({
  path: '/pricing',
  title: 'Pricing',
  description: 'Plans for a shop of any size.',
  read: 'shown',
  robot: 'browser',
  fetched: {
    robot: 'browser',
    status: 200,
    landed: '/pricing',
    hops: [],
    leaves: null,
    kind: 'text/html',
    robots: [],
    isPage: true,
    bytes: 12_800,
    cut: false,
    html: '<!doctype html><html><head><title>Pricing</title></head><body></body></html>',
  },
  problem: null,
  findings: [
    {
      kind: 'h1.missing',
      level: 'error',
      text: 'The page has no main heading (`<h1>`): nothing says what the page is about.',
      subject: '',
      element: null,
      place: { file: '/work/shop/src/app/layout.tsx', line: 12, column: 5, nearby: true },
      against: 'new',
    },
    {
      kind: 'img.alt',
      level: 'warning',
      text: 'A picture has no description (`alt`): `/leaf.png`.',
      subject: '/leaf.png',
      element: '<img src="/leaf.png">',
      place: null,
      against: 'before',
    },
  ],
  fixed: [
    {
      kind: 'description.missing',
      level: 'warning',
      text: 'The page has no description (`meta name="description"`).',
      subject: '',
      element: null,
      place: null,
      against: null,
    },
  ],
  without: {
    share: 12,
    words: 280,
    sent: 34,
    lacks: [
      {
        kind: 'js.heading',
        level: 'warning',
        text: 'The heading `<h2>` “Plans” exists only after JavaScript.',
        subject: 'Plans',
        element: '<h2>',
        place: { file: 'src/app/Plans.tsx', line: 4, column: null, nearby: false },
        against: null,
      },
    ],
  },
  base: {
    state: 'compared',
    address: 'localhost:4000',
    read: 'shown',
    share: 96,
    moved: { texts: ['Plans', 'Pay by the month or by the year.'], more: 1, baseWords: 270, taskWords: 34 },
    note: null,
    from: 'here',
  },
  notAsked: ['https://cdn.example/og.png'],
  file: null,
  pages: 3,
});

const read = (change: (raw: ReturnType<typeof answer>) => void = () => {}): SeoResult => {
  const raw = answer();
  change(raw);
  return readSeo(raw)!;
};

describe('the SEO check of a page', () => {
  it('reads what the core found, and nothing it did not say', () => {
    const found = read();
    expect(found.findings.map((one) => [one.kind, one.level, one.against])).toEqual([
      ['h1.missing', 'error', 'new'],
      ['img.alt', 'warning', 'before'],
    ]);
    expect(found.findings[0]!.place).toEqual({
      file: '/work/shop/src/app/layout.tsx',
      line: 12,
      column: 5,
      nearby: true,
    });
    expect(found.without?.share).toBe(12);
    expect(found.base.moved?.texts).toHaveLength(2);
    expect(found.pages).toBe(3);

    // What is not a check of a page is none; what is half said falls back to what can be shown.
    expect(readSeo(null)).toBeNull();
    expect(readSeo({ path: 'pricing' })).toBeNull();
    const bare = readSeo({
      path: '/',
      findings: [{ kind: 'x' }, { kind: 'title.missing', text: 'The page has no title.' }, 7],
    })!;
    expect(bare.findings).toEqual([
      {
        kind: 'title.missing',
        level: 'warning',
        text: 'The page has no title.',
        subject: '',
        element: null,
        place: null,
        sought: null,
        against: null,
        selector: null,
      },
    ]);
    expect(bare.base.state).toBe('none');
    expect(bare.fetched).toBeNull();
    expect(bare.without).toBeNull();
    expect(bare.read).toBe('sent');
  });

  it('reads what is kept for the pages of a project', () => {
    expect(
      readSeoKept({
        base: 'localhost:4000',
        baseFrom: 'api',
        site: 'https://shop.example',
        outside: true,
        pages: ['/', 7],
      }),
    ).toEqual({
      base: 'localhost:4000',
      baseFrom: 'api',
      site: 'https://shop.example',
      outside: true,
      pages: ['/'],
    });
    expect(readSeoKept(undefined)).toEqual({ base: '', baseFrom: null, site: '', outside: false, pages: [] });
  });

  it('reads the page as it stands only from the answer to its own question', () => {
    const said = {
      type: 'standing',
      id: 4,
      html: '<html></html>',
      path: '/pricing#plans',
      places: [{ file: 'a.tsx', line: 3 }, null, { file: '', selector: 'main > img:nth-of-type(2)' }],
    };
    expect(readStanding(said, 4)).toEqual({
      html: '<html></html>',
      path: '/pricing#plans',
      // A place that was not said keeps its number in the list, with no file in it; an element
      // the script gave only a selector, to be found again on the page, keeps that.
      places: [
        { file: 'a.tsx', line: 3, column: null, nearby: false },
        { file: '', line: null, column: null, nearby: false },
        { file: '', line: null, column: null, nearby: false, selector: 'main > img:nth-of-type(2)' },
      ],
    });
    expect(readStanding(said, 5)).toBeNull();
    expect(readStanding({ ...said, type: 'requests' }, 4)).toBeNull();
    expect(readStanding({ type: 'standing', id: 4, tooLong: true }, 4)).toEqual({ html: null, why: 'long' });
    expect(readStanding({ type: 'standing', id: 4, problem: 'it broke' }, 4)).toEqual({ html: null, why: 'failed' });
    expect(readStanding({ ...said, path: 'javascript:void(0)' }, 4)).toMatchObject({ path: null });
  });

  it('counts the findings for the number on the button', () => {
    expect(seoBadge(null)).toEqual({ count: 0, bad: false });
    expect(seoBadge(read())).toEqual({ count: 2, bad: true });
    expect(seoBadge(read((raw) => raw.findings.shift()))).toEqual({ count: 1, bad: false });
  });

  it('says in a line what was found, what was read and what the server answered', () => {
    expect(seoHeadline(read())).toBe('2 things to fix on /pricing: 1 error, 1 warning');
    expect(seoHeadline(read((raw) => raw.findings.pop()))).toBe('1 thing to fix on /pricing: 1 error');
    expect(seoHeadline(read((raw) => (raw.findings = [])))).toBe('Nothing to fix on /pricing');
    expect(seoReadLine(read(), 'phone 320')).toBe('The page as it stands after its scripts ran, on phone 320.');
    expect(
      seoReadLine(
        read((raw) => (raw.read = 'sent')),
        'phone 320',
      ),
    ).toContain('The page as the server sends it');

    expect(fetchedLine(read())).toBe('Asked as a browser, the server answered 200: a page of 13 KB.');
    const moved = read((raw) => {
      raw.robot = 'googlebot';
      raw.fetched.hops = [{ status: 301, from: '/prices', to: '/pricing' }] as never;
      raw.fetched.robots = ['noindex'] as never;
    });
    expect(fetchedLine(moved)).toBe(
      'Asked as Googlebot, the server answered 200 at /pricing, after a redirect from /prices (301): a page of 13 KB. Its headers tell robots: noindex.',
    );
    const away = read((raw) => {
      raw.fetched.status = 302;
      raw.fetched.isPage = false;
      raw.fetched.hops = [{ status: 302, from: '/pricing', to: 'https://elsewhere.example/' }] as never;
      raw.fetched.leaves = 'https://elsewhere.example/' as never;
    });
    expect(fetchedLine(away)).toBe(
      'Asked as a browser, the server answered 302 after /pricing (302). It redirects to https://elsewhere.example/, off this service, which is not followed.',
    );
    const data = read((raw) => {
      raw.fetched.isPage = false;
      raw.fetched.kind = 'application/json';
    });
    expect(fetchedLine(data)).toBe(
      'Asked as a browser, the server answered 200, which is not a page (application/json).',
    );
    const silent = read((raw) => {
      raw.fetched = null as never;
      raw.problem = 'Nothing answers at localhost:3000. Start the app, then check again.' as never;
    });
    expect(fetchedLine(silent)).toBe(
      'Asked as a browser: Nothing answers at localhost:3000. Start the app, then check again.',
    );
    expect(robotName('gptbot')).toBe('GPTBot');
  });

  it('leads with what the task brought when the page was set against the base', () => {
    expect(seoGroups(read()).map((group) => [group.name, group.findings.length, group.before])).toEqual([
      ['New with this task', 1, false],
      ['As before', 1, true],
    ]);
    expect(baseLine(read())).toBe('Against the base at localhost:4000: 1 new finding, 1 fixed, 1 as before.');

    // What is told between the pages of the task has no place in the comparison, and is said apart.
    const between = read((raw) => (raw.findings[1]!.against = null as never));
    expect(seoGroups(between).map((group) => group.name)).toEqual(['New with this task', 'Not set against the base']);

    // Without a base the findings stand as they are, in one list, and one line says why.
    const alone = read((raw) => (raw.base = { state: 'none' } as never));
    expect(seoGroups(alone).map((group) => [group.name, group.findings.length])).toEqual([['Findings', 2]]);
    expect(baseLine(alone)).toContain('No base is known to compare with, so the findings are shown as they are.');
    expect(seoGroups(read((raw) => (raw.findings = [])))).toEqual([]);

    const absent = read(
      (raw) =>
        (raw.base = { state: 'absent', address: 'localhost:4000', note: 'The base has no page there.' } as never),
    );
    expect(baseLine(absent)).toBe('The base has no page there.');
    expect(baseLine(read((raw) => (raw.base = { state: 'silent', address: 'localhost:4000' } as never)))).toBe(
      'The base at localhost:4000 could not be compared with.',
    );
  });

  it('says how much of the text is in the HTML, and what the task moved out of it', () => {
    const found = read();
    expect(shareLine(found.without!)).toBe("12% of the page's text is in the HTML the server sends (34 of 280 words).");
    expect(shareLine({ share: null, words: 0, sent: 0, lacks: [] })).toBe(
      'The page shows no text, with JavaScript or without.',
    );
    expect(movedLine(found)).toBe(
      'On the base 96% of the text was in the HTML; with this task 12% is. 3 stretches of text the base sent in its HTML are now built in the browser.',
    );
    const kept = read((raw) => {
      raw.base.share = 12;
      raw.base.moved = { texts: [], more: 0, baseWords: 34, taskWords: 34 };
    });
    expect(movedLine(kept)).toBe('This task moved no text out of the HTML: what the base sent, it still sends.');
    expect(movedLine(read((raw) => (raw.base = { state: 'none' } as never)))).toBeNull();
  });

  it('names a place from the folder of the task, and opens only what is in it', () => {
    const inside = placeOf({ file: '/work/shop/src/app/layout.tsx', line: 12, column: 5, nearby: true }, '/work/shop');
    expect(inside).toEqual({ path: 'src/app/layout.tsx', label: 'src/app/layout.tsx, line 12', opens: true });
    const outside = placeOf({ file: '/elsewhere/Leaf.tsx', line: null, column: null, nearby: false }, '/work/shop');
    expect(outside).toEqual({ path: '/elsewhere/Leaf.tsx', label: '/elsewhere/Leaf.tsx', opens: false });
  });

  it('puts the findings into words for the agent, with the files', () => {
    const made = seoForAgent(read(), '/work/shop');
    expect(made.title).toBe('SEO of /pricing: 2 findings');
    expect(made.text).toBe(
      [
        'Asked as a browser, the server answered 200: a page of 13 KB.',
        'The page as it stands after its scripts ran, on the Preview.',
        '',
        'New with this task:',
        '- [error] The page has no main heading (<h1>): nothing says what the page is about. Where: near src/app/layout.tsx, line 12.',
        '',
        'Fixed by this task (the base has them, the task has not):',
        '- The page has no description (meta name="description").',
        '',
        'As before:',
        '- [warning] A picture has no description (alt): /leaf.png. Tag: <img src="/leaf.png">. Where: no file is known.',
        '',
        'Against the base at localhost:4000: 1 new finding, 1 fixed, 1 as before.',
      ].join('\n'),
    );
    expect(
      seoForAgent(
        read((raw) => (raw.findings = [])),
        '/work/shop',
      ).text,
    ).toContain('Nothing was found wrong with it.');

    const without = withoutForAgent(read(), '/work/shop')!;
    expect(without.title).toBe('/pricing without JavaScript: 12% of its text is in the HTML');
    expect(without.text).toContain("12% of the page's text is in the HTML the server sends (34 of 280 words).");
    expect(without.text).toContain('- moved into the browser: "Plans"');
    expect(without.text).toContain(
      '- [warning] The heading <h2> “Plans” exists only after JavaScript. Tag: <h2>. Where: src/app/Plans.tsx, line 4.',
    );
    expect(
      withoutForAgent(
        read((raw) => (raw.without = null as never)),
        '/work/shop',
      ),
    ).toBeNull();
  });

  it('writes a task from what was found, with what done means', () => {
    const task = taskFromSeo(read(), '/work/shop', false);
    expect(task.title).toBe('Fix what search robots find wrong on /pricing: 2 findings');
    expect(task.text).toContain('/pricing has 2 findings for search robots, 1 error among them.');
    expect(task.text).toContain('Where: near src/app/layout.tsx, line 12.');
    // What "done" means is a line the editor checks itself, by the kinds of finding the task is about.
    expect(task.text.split('\n').slice(-5)).toEqual([
      'Done when:',
      '- seo "/pricing": no errors, no warnings',
      '- the page looks and works as it did',
      '',
      'The editor checks the first line of “Done when” itself: it is a check in Checks of this task.',
    ]);

    const moved = taskFromSeo(read(), '/work/shop', true);
    expect(moved.title).toBe('Send the content of /pricing in the HTML, not only after JavaScript');
    expect(moved.text).toContain("12% of the page's text is in the HTML the server sends");
    expect(moved.text).toContain(
      'Done when:\n- nojs "/pricing": at least 90 % of the text in the HTML\n- the headings, the text and the links above are in the HTML the server sends',
    );
  });

  it('reads where the text of a finding stands in the files, and says how to get there', () => {
    const found = read((raw) => {
      (raw.findings[1] as Record<string, unknown>).sought = {
        text: '/leaf.png',
        what: 'text',
        places: [
          { file: 'src/Gallery.tsx', line: 1, column: 30, nearby: false },
          { file: 'src/Tea.tsx', line: 7, column: 17, nearby: false },
          { file: 7 },
        ],
        more: 2,
        sure: true,
        cut: false,
      };
    });
    const picture = found.findings[1]!;
    expect(picture.sought).toEqual({
      text: '/leaf.png',
      what: 'text',
      places: [
        { file: 'src/Gallery.tsx', line: 1, column: 30, nearby: false },
        { file: 'src/Tea.tsx', line: 7, column: 17, nearby: false },
      ],
      more: 2,
      sure: true,
      cut: false,
    });
    expect(found.findings[0]!.sought).toBeNull();

    // One place: the button opens it, and a place around the thing says so.
    expect(seoJump(found.findings[0]!)).toEqual({ kind: 'one', place: found.findings[0]!.place, nearby: true });
    expect(openLabel(found.findings[0]!.place!, '/work/shop')).toBe('src/app/layout.tsx:12');
    expect(openLabel({ file: 'robots.txt', line: null, column: null, nearby: false }, '/work/shop')).toBe('robots.txt');
    // Several: all of them, none picked, and how many more.
    expect(seoJump(picture)).toEqual({
      kind: 'several',
      said: '“/leaf.png” is in 4 places',
      places: picture.sought!.places,
      more: 2,
    });
    const unsure: SeoFinding = {
      ...picture,
      sought: { ...picture.sought!, places: [picture.sought!.places[0]!], more: 0, sure: false },
    };
    expect(seoJump(unsure)).toMatchObject({ kind: 'several', said: 'The same words “/leaf.png” stand in 1 place' });
    const head: SeoFinding = { ...picture, sought: { ...picture.sought!, what: 'head', more: 0 } };
    expect(seoJump(head)).toMatchObject({ said: 'Around it: the head is written in 2 places' });
    // None: said why, when the text was looked for.
    expect(seoJump({ ...picture, sought: { ...picture.sought!, places: [], more: 0 } })).toEqual({
      kind: 'none',
      said: "“/leaf.png” is in none of the task's files.",
    });
    expect(seoJump({ ...picture, sought: null })).toEqual({ kind: 'none', said: null });
    expect(seoJump({ ...picture, sought: { ...picture.sought!, places: [], more: 0, cut: true } })).toEqual({
      kind: 'none',
      said: '“/leaf.png” is in none of the files that were read: the task has more than are read for a check.',
    });

    // The agent is told the same, and only what is known.
    expect(seoForAgent(found, '/work/shop').text).toContain(
      'Where: “/leaf.png” is in src/Gallery.tsx, line 1; src/Tea.tsx, line 7 and 2 more.',
    );
    expect(seoFixPrompt(found, [unsure], '/work/shop', false)).toContain(
      'Where: the same words “/leaf.png” stand in src/Gallery.tsx, line 1.',
    );
  });

  it('numbers the findings as they are listed and marks them on the page as a search result shows it', () => {
    const found = read((raw) => {
      raw.title = 'Pricing and plans of the tea shop of Uji, for a shop of any size and any year';
      raw.description = '';
      raw.findings.push({
        kind: 'title.long',
        level: 'warning',
        text: 'The title is 76 characters long.',
        subject: '',
        element: '<title>',
        place: null,
        against: 'new',
      });
    });
    // What the task brought first, then what the base has too.
    expect(seoNumbered(found).map((one) => one.kind)).toEqual(['h1.missing', 'title.long', 'img.alt']);
    const snippet = seoSnippet(found, 'https://shop.example/');
    expect(snippet.crumbs).toBe('shop.example › pricing');
    // Cut where search results cut a title, at 60 signs.
    expect(snippet.title).toBe('Pricing and plans of the tea shop of Uji, for a shop of any…');
    expect(snippet.titleMarks).toEqual([2]);
    expect(snippet.description).toBeNull();
    expect(snippet.descriptionMarks).toEqual([]);
    expect(
      seoSnippet(
        read((raw) => (raw.path = '/')),
        'localhost:5173/tea?x=1',
      ).crumbs,
    ).toBe('localhost:5173');

    // The gravest is the first error, and whether the task brought it.
    expect(seoGravest(found)).toMatchObject({ number: 1, since: 'It came with this task.' });
    expect(seoGravest(found)!.finding.kind).toBe('h1.missing');
    expect(seoGravest(read((raw) => (raw.findings = [])))).toBeNull();
  });

  it('puts the numbers of the findings on the page by their elements, and keeps the one picked', () => {
    const found = read((raw) => {
      Object.assign(raw.findings[1]!, { selector: 'main > img' });
      raw.findings.push({
        kind: 'img.alt',
        level: 'warning',
        text: 'A picture has no description (`alt`): `/leaf.png`.',
        subject: '/leaf.png',
        element: '<img src="/leaf.png">',
        place: null,
        against: 'before',
      });
    });
    // As numbered in the list; what is about the page as a whole has no element, and goes in a corner.
    expect(seoPageMarks(found)).toEqual([
      {
        n: 1,
        selector: null,
        level: 'error',
        label: 'The page has no main heading (<h1>): nothing says what the page is about.',
      },
      { n: 2, selector: 'main > img', level: 'warning', label: 'A picture has no description (alt): /leaf.png.' },
      { n: 3, selector: null, level: 'warning', label: 'A picture has no description (alt): /leaf.png.' },
    ]);
    expect(seoPageMarks(null)).toEqual([]);

    // Two findings of one kind about the same thing are told apart by which of them they are.
    const numbered = seoNumbered(found);
    expect(seoChoice(numbered, 2)).toBe('img.alt /leaf.png #1');
    expect(seoChoice(numbered, 3)).toBe('img.alt /leaf.png #2');
    expect(seoChoice(numbered, 9)).toBeNull();
    expect(seoChosen(numbered, 'img.alt /leaf.png #2')).toBe(3);
    // Checked again with the heading in place, the picked picture keeps its pick under its new number.
    const later = seoNumbered(read((raw) => raw.findings.splice(0, 1)));
    expect(seoChosen(later, 'img.alt /leaf.png #1')).toBe(1);
    expect(seoChosen(later, 'h1.missing  #1')).toBeNull();
    expect(seoChosen(later, null)).toBeNull();
  });

  it('says what was looked at and found fine', () => {
    expect(seoFine(read())).toEqual([
      'answers 200',
      'no redirects',
      'title',
      'description',
      'canonical address',
      'what robots are told',
      'headings in order',
      'language',
      'tags for shared links',
      'viewport',
    ]);
    const moved = read((raw) => {
      raw.fetched.status = 301 as never;
      raw.fetched.hops = [{ status: 301, from: '/old', to: '/pricing' }] as never;
    });
    expect(seoFine(moved)).not.toContain('answers 200');
    expect(seoFine(moved)).not.toContain('no redirects');
  });

  it('asks the agent to fix findings with their tags and files, and says what fixed means', () => {
    const found = read();
    expect(seoFixPrompt(found, found.findings, '/work/shop', false)).toBe(
      [
        'The page /pricing of the app has these 2 findings for search robots, read off the page in the Preview:',
        '',
        '- [error] The page has no main heading (<h1>): nothing says what the page is about. Where: near src/app/layout.tsx, line 12.',
        '- [warning] A picture has no description (alt): /leaf.png. Tag: <img src="/leaf.png">. Where: no file is known.',
        '',
        'Fix them in the code. Keep the page looking and working as it did, then say what you changed.',
      ].join('\n'),
    );
    expect(seoFixPrompt(found, [found.findings[0]!], '/work/shop', false)).toContain('has this finding');
    const lacks = found.without!.lacks;
    const without = seoFixPrompt(found, lacks, '/work/shop', true);
    expect(without).toContain(
      "A robot that runs no scripts gets too little of the page /pricing of the app. 12% of the page's text",
    );
    expect(without).toContain('Make the server send it in the HTML, not only after JavaScript.');
    expect(withoutHeadline(found)).toBe('1 thing missing or different on /pricing without JavaScript');
    expect(withoutHeadline(read((raw) => (raw.without.lacks = [])))).toBe(
      'Nothing is missing on /pricing without JavaScript',
    );
  });

  it('makes the page as sent ready for a frame that runs nothing', () => {
    const at = 'http://127.0.0.1:5999/pricing?plan="pro"&x=1';
    const base = '<base href="http://127.0.0.1:5999/pricing?plan=&quot;pro&quot;&amp;x=1">';
    expect(pageWithoutScripts('<!doctype html><html><HEAD lang="en"><link href="a.css"></HEAD></html>', at)).toBe(
      `<!doctype html><html><HEAD lang="en">${base}<link href="a.css"></HEAD></html>`,
    );
    // A page without a head gets it at its start, after the line that says what kind of page it is.
    expect(pageWithoutScripts('<!DOCTYPE html><p>Hello</p>', at)).toBe(`<!DOCTYPE html>${base}<p>Hello</p>`);
    expect(pageWithoutScripts('<p>Hello</p>', at)).toBe(`${base}<p>Hello</p>`);
    // A header is not a head.
    expect(pageWithoutScripts('<header>Shop</header>', at)).toBe(`${base}<header>Shop</header>`);
  });
});
