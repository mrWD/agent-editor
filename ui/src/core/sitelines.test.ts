import { describe, expect, it } from 'vitest';
import type { AiResult } from './aisearch';
import type { IndexResult } from './indexing';
import type { SeoResult } from './seo';
import {
  asksSomething,
  crawlersLetIn,
  geoKeep,
  indexingKeep,
  lineOf,
  llmsHolds,
  nojsKeep,
  noneOf,
  seoKeep,
  speedKeep,
  type SiteAsk,
} from './sitelines';
import type { SpeedResult } from './vitals';

describe('a line of "Done when" about the site, as it is written', () => {
  // The same lines the core's own tests read back (`sitelines.rs`): what is written here is read there.
  const written: [SiteAsk, string][] = [
    [
      { kind: 'seo', path: '/pricing', errors: 'new', same: ['title', 'canonical'] },
      'seo "/pricing": no new errors, canonical and title as the base',
    ],
    [{ kind: 'seo', path: '/', errors: 'any', warnings: 'any' }, 'seo "/": no errors, no warnings'],
    [
      { kind: 'seo', path: '/tea?kind=green', warnings: 'new', same: ['description', 'canonical', 'title'] },
      'seo "/tea?kind=green": no new warnings, canonical, title and description as the base',
    ],
    [{ kind: 'seo', path: '/tea', same: ['title'] }, 'seo "/tea": title as the base'],
    [
      { kind: 'nojs', path: '/pricing', share: 90, notMoved: true },
      'nojs "/pricing": at least 90 % of the text in the HTML, nothing moved out of the HTML',
    ],
    [{ kind: 'nojs', path: '/', notLess: true }, 'nojs "/": no less of the text in the HTML than on the base'],
    [{ kind: 'indexing', errors: 'new' }, 'indexing: no new errors'],
    [{ kind: 'indexing', errors: 'any', warnings: 'new' }, 'indexing: no errors, no new warnings'],
    [
      { kind: 'geo', allowed: ['GPTBot', 'ClaudeBot', 'PerplexityBot'], llmsLinks: true },
      'geo: GPTBot, ClaudeBot and PerplexityBot are allowed; llms.txt links answer 200',
    ],
    [{ kind: 'geo', allowed: ['GPTBot'] }, 'geo: GPTBot is allowed'],
    [
      { kind: 'geo', path: '/tea', llmsThere: true, errors: 'new', warnings: 'any' },
      'geo "/tea": llms.txt is there; no new errors; no warnings',
    ],
    [
      {
        kind: 'vitals',
        path: '/',
        profile: 'mobile',
        against: [{ metric: 'lcp', percent: 10 }],
        atMost: [{ metric: 'cls', value: 0.1 }],
      },
      'vitals "/" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1',
    ],
    [
      {
        kind: 'vitals',
        path: '/tea',
        profile: 'desktop',
        against: [{ metric: 'cls', percent: 7.5 }],
        atMost: [
          { metric: 'lcp', value: 2500 },
          { metric: 'tbt', value: 200 },
        ],
      },
      'vitals "/tea" desktop: CLS not worse than the base by more than 7.5 %, LCP ≤ 2.5 s, TBT ≤ 200 ms',
    ],
  ];

  it('is the line the core reads back, word for word', () => {
    for (const [ask, line] of written) expect(lineOf(ask)).toBe(line);
  });

  it('leaves out what follows "#", which never reaches a server', () => {
    expect(lineOf({ kind: 'seo', path: '/pricing#plans', errors: 'any' })).toBe('seo "/pricing": no errors');
  });

  it('is no line when it asks nothing', () => {
    expect(asksSomething({ kind: 'seo', path: '/' })).toBe(false);
    expect(asksSomething({ kind: 'geo', allowed: [] })).toBe(false);
    expect(asksSomething({ kind: 'vitals', path: '/', profile: 'mobile', against: [], atMost: [] })).toBe(false);
    expect(asksSomething({ kind: 'indexing', warnings: 'any' })).toBe(true);
  });

  it('asks for none of the kinds of finding a task is about', () => {
    expect(noneOf([{ level: 'error' }, { level: 'warning' }], 'any')).toEqual({ errors: 'any', warnings: 'any' });
    expect(noneOf([{ level: 'warning' }], 'new')).toEqual({ warnings: 'new' });
    expect(noneOf([], 'any')).toEqual({});
  });
});

describe('what "Keep it true" asks when nobody chose', () => {
  const page = (base: Partial<SeoResult['base']>, without: SeoResult['without'] = null) =>
    ({ path: '/pricing#plans', base: { state: 'none', share: null, moved: null, ...base }, without }) as SeoResult;

  it('holds a page to what the task brought when a base is beside it, and to no error at all without one', () => {
    expect(lineOf(seoKeep(page({ state: 'compared' })))).toBe(
      'seo "/pricing": no new errors, canonical and title as the base',
    );
    expect(lineOf(seoKeep(page({})))).toBe('seo "/pricing": no errors');
    // A base that could not be compared with is no base to hold anything to.
    expect(lineOf(seoKeep(page({ state: 'silent' })))).toBe('seo "/pricing": no errors');
  });

  it('holds a page without JavaScript to the share it has now, up to what counts as whole', () => {
    const whole = { share: 100, words: 40, sent: 40, lacks: [] };
    const moved = { texts: [], more: 0, baseWords: 40, taskWords: 40 };
    expect(lineOf(nojsKeep(page({ state: 'compared', share: 100, moved }, whole))!)).toBe(
      'nojs "/pricing": at least 90 % of the text in the HTML, nothing moved out of the HTML',
    );
    expect(lineOf(nojsKeep(page({}, { ...whole, share: 62 }))!)).toBe(
      'nojs "/pricing": at least 62 % of the text in the HTML',
    );
    // A page with none of its text in the HTML has no share to keep: the base is what it is held to.
    expect(lineOf(nojsKeep(page({ state: 'compared', share: 0, moved: null }, { ...whole, share: 0 }))!)).toBe(
      'nojs "/pricing": no less of the text in the HTML than on the base',
    );
    expect(nojsKeep(page({}, { ...whole, share: null }))).toBeNull();
    expect(nojsKeep(page({}))).toBeNull();
  });

  it('holds a walk to what the task brought, or to no error', () => {
    expect(lineOf(indexingKeep({ base: { state: 'compared' } } as IndexResult))).toBe('indexing: no new errors');
    expect(lineOf(indexingKeep({ base: { state: 'none' } } as IndexResult))).toBe('indexing: no errors');
  });

  const crawler = (token: string, change: object = {}) => ({
    token,
    whole: false,
    closedCount: 0,
    level: 'good',
    ...change,
  });
  const looked = (change: object) =>
    ({
      path: '/',
      crawlers: [crawler('GPTBot'), crawler('ClaudeBot'), crawler('PerplexityBot'), crawler('CCBot')],
      files: [{ path: '/llms.txt', state: 'there' }],
      llms: [],
      base: { state: 'none' },
      ...change,
    }) as unknown as AiResult;

  it('names the usual crawlers that are let in now, and the links of llms.txt when they answer', () => {
    expect(lineOf(geoKeep(looked({})))).toBe(
      'geo: GPTBot, ClaudeBot and PerplexityBot are allowed; llms.txt links answer 200',
    );
    const shut = looked({
      path: '/tea',
      crawlers: [
        crawler('GPTBot', { whole: true, level: 'note' }),
        crawler('ClaudeBot', { level: 'error' }),
        crawler('PerplexityBot', { closedCount: 2, level: 'note' }),
      ],
      llms: [{ kind: 'llms.link', level: 'error' }],
      base: { state: 'compared' },
    });
    expect(crawlersLetIn(shut)).toEqual([]);
    expect(llmsHolds(shut)).toBe(false);
    expect(lineOf(geoKeep(shut))).toBe('geo "/tea": no new errors');
    // Nothing to name and no base: there is still no error to keep away.
    expect(lineOf(geoKeep(looked({ crawlers: [], files: [] })))).toBe('geo: no errors');
  });

  const measured = (change: object) =>
    ({
      path: '/tea',
      profile: { id: 'mobile' },
      percent: 10,
      base: { state: 'compared' },
      metrics: { lcp: { median: 1900, against: { over: false } }, cls: { median: 0.02 }, tbt: null },
      ...change,
    }) as unknown as SpeedResult;

  it('holds the speed of a page to the base by the allowance of the project, and to a good shift when it has one', () => {
    expect(lineOf(speedKeep(measured({})))).toBe(
      'vitals "/tea" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1',
    );
    const alone = measured({
      base: { state: 'none' },
      metrics: { lcp: { median: 1900, against: null }, cls: { median: 0.3 } },
    });
    // No base and a page that shifts: what is left to hold it to is what Google calls a good paint.
    expect(lineOf(speedKeep(alone))).toBe('vitals "/tea" mobile: LCP ≤ 2.5 s');
  });
});
