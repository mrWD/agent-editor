import { describe, expect, it } from 'vitest';
import {
  closedLine,
  indexBaseLine,
  indexCounts,
  indexForAgent,
  indexGroups,
  indexHeadline,
  indexMark,
  indexNote,
  progressLine,
  readIndexing,
  readIndexState,
  readWalkProgress,
  robotsLine,
  rowAnswer,
  rowCanonical,
  rowClosed,
  sitemapLine,
  taskFromIndexing,
  walkLine,
  type IndexResult,
  type IndexRow,
} from './indexing';

const row = (change: Record<string, unknown>) => ({
  path: '/tea',
  status: 200,
  silent: null,
  to: null,
  isPage: true,
  title: 'Green tea',
  canonical: '/tea',
  canonicalOwn: true,
  inSitemap: true,
  closed: [],
  noindex: false,
  linked: 2,
  errors: 0,
  warnings: 0,
  against: null,
  ...change,
});

/** What the core keeps of a walk that found three things, set against the base. */
const kept = () => ({
  site: 'localhost:3000',
  at: 1_800_000_000_000,
  tookMs: 2340,
  caps: { pages: 200, seconds: 60 },
  cut: null,
  left: 0,
  takenForOwn: 'shop.example',
  robots: {
    standing: 'read',
    status: 200,
    text: 'User-agent: *\nDisallow: /private/\n',
    note: null,
    file: 'public/robots.txt',
    problems: [{ line: 3, text: '`Crawl-delay` is not part of the standard.' }],
    sitemaps: ['https://shop.example/sitemap.xml'],
    closed: [
      { robot: 'Googlebot', goesBy: '*', patterns: ['/private/'], whole: false },
      { robot: 'Bingbot', goesBy: 'own', patterns: [], whole: true },
      { robot: '*', goesBy: 'own', patterns: ['/private/'], whole: false },
    ],
  },
  sitemaps: [
    { path: '/sitemap.xml', from: 'robots.txt', status: 200, kind: 'urls', count: 2, broken: null, problems: [] },
  ],
  listed: 2,
  pages: [
    row({
      path: '/gone',
      status: 404,
      isPage: false,
      title: '',
      canonical: '',
      canonicalOwn: false,
      inSitemap: false,
      errors: 1,
    }),
    row({ path: '/new', inSitemap: false, canonical: '', canonicalOwn: false, warnings: 1, against: 'new' }),
    row({}),
  ],
  findings: [
    {
      kind: 'link.broken',
      level: 'error',
      text: '`/gone` answers 404. It is linked from `/`.',
      subject: '/gone',
      place: null,
      against: 'before',
    },
    {
      kind: 'sitemap.lacks',
      level: 'warning',
      text: '`/new` is a page robots may index, and it is not in the sitemap.',
      subject: '/new',
      place: null,
      against: 'new',
    },
    {
      kind: 'robots.line',
      level: 'warning',
      text: '`/robots.txt`, line 3: `Crawl-delay` is not part of the standard.',
      subject: '`Crawl-delay` is not part of the standard.',
      place: { file: 'public/robots.txt', line: 3, column: null, nearby: false },
      against: 'before',
    },
  ],
  fixed: [
    { kind: 'soft404', level: 'warning', text: '`/soft` answers 200 and says it is not found.', subject: '/soft' },
  ],
  counts: { errors: 1, warnings: 2, new: 1, fixed: 1 },
  outside: { allowed: false, links: 4, asked: 0 },
  base: { state: 'compared', address: 'localhost:4000', pages: 3, cut: null, note: null },
});

const read = (change: Record<string, unknown> = {}): IndexResult => readIndexing({ ...kept(), ...change })!;

describe('what the core keeps of a walk through a site', () => {
  it('is read into something that can be shown, and what is no walk is refused', () => {
    const result = read();
    expect(result.pages.map((one) => one.path)).toEqual(['/gone', '/new', '/tea']);
    expect(result.findings[2]!.place).toEqual({ file: 'public/robots.txt', line: 3, column: null, nearby: false });
    expect(result.findings[0]!.element).toBeNull();
    expect(result.robots.closed[1]).toEqual({ robot: 'Bingbot', goesBy: 'own', patterns: [], whole: true });
    expect(result.sitemaps[0]).toEqual({
      path: '/sitemap.xml',
      from: 'robots.txt',
      status: 200,
      kind: 'urls',
      count: 2,
      broken: null,
    });
    expect(result.base).toEqual({ state: 'compared', address: 'localhost:4000', note: null, pages: 3 });
    expect(readIndexing(null)).toBeNull();
    expect(readIndexing({ site: 'localhost:3000' })).toBeNull();
    // What is not in the shape that is expected is left out, not shown wrong.
    const odd = read({ pages: [{ path: 'no-slash' }, row({ path: '/x', closed: ['Googlebot', 7] })], cut: 'weeks' });
    expect(odd.pages.map((one) => [one.path, one.closed])).toEqual([['/x', ['Googlebot']]]);
    expect(odd.cut).toBeNull();
  });

  it('is read with how the walk stands: who gave the address, how far it may go, how far it is', () => {
    const state = readIndexState({
      service: 'localhost:3000',
      serviceFrom: 'preview',
      base: 'localhost:4000',
      baseFrom: 'api',
      outside: true,
      caps: { pages: 50, seconds: 20 },
      running: true,
      progress: { side: 'base', read: 12, known: 30 },
      result: kept(),
      problem: null,
    });
    expect(state.serviceFrom).toBe('preview');
    expect(state.caps).toEqual({ pages: 50, seconds: 20 });
    expect(state.progress).toEqual({ side: 'base', read: 12, known: 30 });
    expect(state.result?.site).toBe('localhost:3000');
    const none = readIndexState({});
    expect(none).toMatchObject({ service: '', serviceFrom: null, running: false, progress: null, result: null });
    expect(none.caps).toEqual({ pages: 200, seconds: 60 });
    // Progress that is told of another task is not this task's.
    expect(readWalkProgress({ taskId: 'a', progress: { side: 'task', read: 3, known: 9 } }, 'a')).toEqual({
      side: 'task',
      read: 3,
      known: 9,
    });
    expect(readWalkProgress({ taskId: 'b', progress: { side: 'task', read: 3, known: 9 } }, 'a')).toBeNull();
  });
});

describe('the words of the list "Indexing"', () => {
  it('counts what was found, for the headline and for the line in the list of checks', () => {
    const result = read();
    expect(indexCounts(result)).toEqual({ errors: 1, warnings: 2, fresh: 1 });
    expect(indexHeadline(result)).toBe('3 addresses of localhost:3000: 1 error, 2 warnings');
    expect(indexHeadline(read({ findings: [], pages: [row({})] }))).toBe('1 address of localhost:3000: nothing wrong');

    const state = (change: Record<string, unknown>) =>
      readIndexState({ service: 'localhost:3000', caps: {}, result: kept(), ...change });
    expect(indexNote(null)).toBe('reading');
    expect(indexNote(state({ result: null, service: '' }))).toBe('no service is known');
    expect(indexNote(state({ result: null }))).toBe('not gone through yet');
    expect(indexNote(state({ running: true }))).toBe('going through the site');
    expect(indexNote(state({}))).toBe('1 error, 2 warnings, 1 new with this task');
    expect(indexNote(state({ result: { ...kept(), base: { state: 'none' } } }))).toBe('1 error, 2 warnings');
    expect(indexNote(state({ result: { ...kept(), findings: [] } }))).toBe('nothing wrong on 3 addresses');
    expect([indexMark(null), indexMark(state({ running: true })), indexMark(state({}))]).toEqual([
      'open',
      'busy',
      'bad',
    ]);
    expect(indexMark(state({ result: { ...kept(), findings: [] } }))).toBe('done');
  });

  it('says how the site was gone through, and in full what cut the walk short', () => {
    expect(walkLine(read())).toBe(
      'Gone through from the first page and from the sitemap in 2.3 s, with no script run.',
    );
    expect(walkLine(read({ cut: 'pages', left: 41, tookMs: 800 }))).toBe(
      'Gone through from the first page and from the sitemap in 800 ms, with no script run. It stopped at 200 addresses, which is as far as a walk is set to go: 41 addresses that were known were not asked. What only a walk to the end can tell (a page no page links to) is not said.',
    );
    expect(walkLine(read({ cut: 'time', left: 1 }))).toContain(
      'It stopped after 60 seconds, which is as long as a walk is set to take: 1 address that was known was not asked.',
    );
    expect(walkLine(read({ cut: 'stopped', left: 7 }))).toContain(
      'You stopped it: 7 addresses that were known were not asked.',
    );
    expect(progressLine(null)).toBe('Asking for the first page.');
    expect(progressLine({ side: 'task', read: 1, known: 14 })).toBe(
      'Going through the site: 1 address read, 14 more known.',
    );
    expect(progressLine({ side: 'base', read: 12, known: 0 })).toBe(
      'Going through the base: 12 addresses read, 0 more known.',
    );
  });

  it('says what the comparison with the base came to, or why there is none', () => {
    expect(indexBaseLine(read())).toBe(
      'Against the same walk through the base at localhost:4000 (3 addresses): 1 new finding, 1 fixed, 2 as before.',
    );
    expect(indexBaseLine(read({ base: { state: 'none' } }))).toContain('No base is known to compare with');
    expect(
      indexBaseLine(
        read({ base: { state: 'silent', address: 'localhost:4000', note: 'Nothing answers at localhost:4000.' } }),
      ),
    ).toBe('Nothing answers at localhost:4000.');
    expect(indexBaseLine(read({ base: { state: 'refused', address: 'localhost:3000' } }))).toBe(
      'The base at localhost:3000 could not be compared with.',
    );
  });

  it('leads with what the task brought, and folds what the base has too', () => {
    const groups = indexGroups(read());
    expect(groups.map((group) => [group.name, group.findings.length, group.before])).toEqual([
      ['New with this task', 1, false],
      ['As before', 2, true],
    ]);
    const alone = indexGroups(read({ base: { state: 'none' } }));
    expect(alone.map((group) => [group.name, group.findings.length])).toEqual([['Findings', 3]]);
    expect(indexGroups(read({ findings: [] }))).toEqual([]);
  });

  it('says robots.txt and the sitemaps in lines', () => {
    const { robots, sitemaps } = read();
    expect(robotsLine(robots)).toBe('/robots.txt, which is the file public/robots.txt of this task:');
    expect(robotsLine({ ...robots, file: null })).toBe('/robots.txt, as the server sends it:');
    expect(robotsLine({ ...robots, standing: 'missing', status: 404 })).toBe(
      'The site has no /robots.txt (it answers 404), so nothing is closed to any robot.',
    );
    expect(robotsLine({ ...robots, standing: 'missing', note: 'The server answers with a page of HTML.' })).toBe(
      '/robots.txt: The server answers with a page of HTML.',
    );
    expect(robotsLine({ ...robots, standing: 'unreachable', status: 503 })).toBe(
      '/robots.txt answers 503. Robots take the whole site for closed until it answers.',
    );
    expect(robots.closed.map(closedLine)).toEqual([
      'Googlebot: closed are /private/ (it goes by the lines for all robots).',
      'Bingbot: the whole site is closed.',
      'Every other robot: closed are /private/.',
    ]);
    expect(closedLine({ robot: 'Googlebot', goesBy: null, patterns: [], whole: false })).toBe(
      'Googlebot: nothing is closed; no line of the file is for it.',
    );
    expect(closedLine({ robot: '*', goesBy: 'own', patterns: [], whole: false })).toBe(
      'Every other robot: nothing is closed.',
    );

    expect(sitemapLine(sitemaps[0]!)).toBe('/sitemap.xml (named by robots.txt) lists 2 addresses.');
    expect(sitemapLine({ ...sitemaps[0]!, from: 'guess', kind: 'index', count: 1 })).toBe(
      '/sitemap.xml (found at its usual address) is an index of 1 sitemap.',
    );
    expect(sitemapLine({ ...sitemaps[0]!, status: 404, kind: null })).toBe(
      '/sitemap.xml (named by robots.txt) answers 404.',
    );
    expect(sitemapLine({ ...sitemaps[0]!, broken: 'The file is not XML.' })).toBe(
      '/sitemap.xml (named by robots.txt) cannot be read.',
    );
    expect(sitemapLine({ ...sitemaps[0]!, path: 'https://cdn.example/map.xml', status: null })).toBe(
      'https://cdn.example/map.xml (named by robots.txt) was not asked or gave no answer.',
    );
  });

  it('says a row of the table in the words of its columns', () => {
    const of = (change: Record<string, unknown>) => row(change) as unknown as IndexRow;
    expect(rowAnswer(of({}))).toBe('200');
    expect(rowAnswer(of({ status: 301, to: '/tea' }))).toBe('301 → /tea');
    expect(rowAnswer(of({ status: 0, silent: 'no answer in 15 seconds' }))).toBe('no answer');
    expect(rowCanonical(of({}))).toBe('itself');
    expect(rowCanonical(of({ canonical: '/other', canonicalOwn: false }))).toBe('/other');
    expect(rowCanonical(of({ canonical: '', canonicalOwn: false }))).toBe('none named');
    expect(rowCanonical(of({ isPage: false, canonical: '' }))).toBe('');
    expect(rowClosed(of({}))).toBe('open');
    expect(rowClosed(of({ closed: ['Googlebot', 'Bingbot', '*'] }))).toBe('closed to all');
    expect(rowClosed(of({ closed: ['Bingbot', '*'] }))).toBe('closed to Bingbot and the others');
  });
});

describe('what a walk found, handed on', () => {
  it('goes to the agent with what the task did first, each finding a line with its place when one is known', () => {
    const made = indexForAgent(read(), '/work/shop');
    expect(made.title).toBe('Indexing of localhost:3000: 3 findings');
    expect(made.text).toBe(
      [
        'The site of this task at localhost:3000 was gone through the way a search robot goes: 3 addresses.',
        'Gone through from the first page and from the sitemap in 2.3 s, with no script run.',
        'The sitemap names its addresses at shop.example; they were asked on this service.',
        '',
        'New with this task:',
        '- [warning] /new is a page robots may index, and it is not in the sitemap.',
        '',
        'Fixed by this task (the base has them, the task has not):',
        '- /soft answers 200 and says it is not found.',
        '',
        'As before:',
        '- [error] /gone answers 404. It is linked from /.',
        '- [warning] /robots.txt, line 3: Crawl-delay is not part of the standard. Where: public/robots.txt, line 3.',
        '',
        'Against the same walk through the base at localhost:4000 (3 addresses): 1 new finding, 1 fixed, 2 as before.',
      ].join('\n'),
    );
    const clean = indexForAgent(
      read({ findings: [], fixed: [], base: { state: 'none' }, takenForOwn: null }),
      '/work/shop',
    );
    expect(clean.text.split('\n').slice(2)).toEqual(['', 'Nothing was found wrong with it.']);
  });

  it('becomes a task made of what the task itself brought, or of everything when there is no base', () => {
    const fresh = taskFromIndexing(read(), '/work/shop');
    expect(fresh.title).toBe('Fix what keeps search robots from indexing the site: 1 finding');
    expect(fresh.text).toContain('found 1 thing to fix.');
    expect(fresh.text).toContain('- [warning] /new is a page robots may index, and it is not in the sitemap.');
    expect(fresh.text).not.toContain('/gone');
    // Only what the task brought is listed, so the line holds the task to nothing new of that kind.
    expect(fresh.text).toContain('Done when:\n- indexing: no new warnings\n- the pages look and work as they did');

    const all = taskFromIndexing(
      read({ base: { state: 'none' }, findings: kept().findings.map((one) => ({ ...one, against: null })) }),
      '/work/shop',
    );
    expect(all.title).toBe('Fix what keeps search robots from indexing the site: 3 findings');
    expect(all.text).toContain('found 3 things to fix, 1 error among them.');
    // Everything is listed: the line asks for none of it.
    expect(all.text).toContain('Done when:\n- indexing: no errors, no warnings\n');
    expect(all.text.endsWith('it is a check in Checks of this task.')).toBe(true);
  });
});
