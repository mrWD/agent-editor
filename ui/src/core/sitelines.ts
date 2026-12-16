import type { AiCrawler, AiResult } from './aisearch';
import type { IndexResult } from './indexing';
import type { SeoResult } from './seo';
import type { MetricId, ProfileId, SpeedResult } from './vitals';

/**
 * Lines of "Done when" about the site a task serves: what a block of the
 * Preview or of Checks found, written down as a line the editor checks
 * itself. The core keeps, reads and checks them (`sitelines` there). Here is
 * what each block asks to be kept when "Keep it true" is pressed, and the
 * line as it is written, for showing it before the press and for the text of
 * a task: a line the first message of a task lists under "Done when" is read
 * back by the core, so it is written here in the core's own words.
 */

/** Which findings a line asks to be none of: every one, or only those the task brought. */
export type Which = 'any' | 'new';
export type Same = 'canonical' | 'title' | 'description';

export type SeoAsk = { kind: 'seo'; path: string; errors?: Which; warnings?: Which; same?: Same[] };
export type NojsAsk = { kind: 'nojs'; path: string; share?: number; notLess?: boolean; notMoved?: boolean };
export type IndexingAsk = { kind: 'indexing'; errors?: Which; warnings?: Which };
export type GeoAsk = {
  kind: 'geo';
  path?: string;
  allowed?: string[];
  llmsThere?: boolean;
  llmsLinks?: boolean;
  errors?: Which;
  warnings?: Which;
};
export type VitalsAsk = {
  kind: 'vitals';
  path: string;
  profile: ProfileId;
  /** Not worse than the base's by more than so many percent. */
  against?: { metric: MetricId; percent: number }[];
  /** At most this much: milliseconds, but for the shifts, which have no unit. */
  atMost?: { metric: MetricId; value: number }[];
};
export type SiteAsk = SeoAsk | NojsAsk | IndexingAsk | GeoAsk | VitalsAsk;

/** The share of a page's text that counts as the page arriving whole, in percent. */
export const WHOLE_SHARE = 90;
/** What Google calls good: the most a page may shift, and the latest its largest thing may be drawn, in milliseconds. */
export const GOOD_CLS = 0.1;
export const GOOD_LCP = 2500;
/** The crawlers a line names when nobody says which: the three most sites mean when they say "AI search". */
export const USUAL_CRAWLERS = ['GPTBot', 'ClaudeBot', 'PerplexityBot'];

const SAME_ORDER: Same[] = ['canonical', 'title', 'description'];
const METRIC_NAMES: Record<MetricId, string> = { lcp: 'LCP', cls: 'CLS', tbt: 'TBT', fcp: 'FCP', ttfb: 'TTFB' };

/** Names as they stand in a sentence: "GPTBot, ClaudeBot and PerplexityBot". */
function inARow(names: string[]): string {
  if (names.length < 2) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** A number as a person writes it: no zeros after the last digit that says something. */
function plainNumber(value: number): string {
  const written = value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  return written === '-0' || written === '' ? '0' : written;
}

function amount(metric: MetricId, value: number): string {
  if (metric === 'cls') return plainNumber(Math.round(value * 1000) / 1000);
  if (value >= 1000) return `${plainNumber(Math.round(value / 10) / 100)} s`;
  return `${plainNumber(Math.round(value))} ms`;
}

function counts(errors?: Which, warnings?: Which): string[] {
  const said = (which: Which, what: string) => (which === 'new' ? `no new ${what}` : `no ${what}`);
  return [...(errors ? [said(errors, 'errors')] : []), ...(warnings ? [said(warnings, 'warnings')] : [])];
}

/** What follows "#" never reaches a server, so it is no part of the page a line is about. */
const pageOf = (path: string) => path.split('#')[0] || '/';

/** The line an ask is kept as, word for word as the core writes it. */
export function lineOf(ask: SiteAsk): string {
  switch (ask.kind) {
    case 'seo': {
      const asked = counts(ask.errors, ask.warnings);
      const same = SAME_ORDER.filter((one) => ask.same?.includes(one));
      if (same.length > 0) asked.push(`${inARow(same)} as the base`);
      return `seo "${pageOf(ask.path)}": ${asked.join(', ')}`;
    }
    case 'nojs': {
      const asked: string[] = [];
      if (ask.share !== undefined) asked.push(`at least ${ask.share} % of the text in the HTML`);
      if (ask.notLess) asked.push('no less of the text in the HTML than on the base');
      if (ask.notMoved) asked.push('nothing moved out of the HTML');
      return `nojs "${pageOf(ask.path)}": ${asked.join(', ')}`;
    }
    case 'indexing':
      return `indexing: ${counts(ask.errors, ask.warnings).join(', ')}`;
    case 'geo': {
      const asked: string[] = [];
      const allowed = ask.allowed ?? [];
      if (allowed.length > 0) asked.push(`${inARow(allowed)} ${allowed.length === 1 ? 'is' : 'are'} allowed`);
      if (ask.llmsThere) asked.push('llms.txt is there');
      if (ask.llmsLinks) asked.push('llms.txt links answer 200');
      asked.push(...counts(ask.errors, ask.warnings));
      const path = pageOf(ask.path ?? '/');
      return path === '/' ? `geo: ${asked.join('; ')}` : `geo "${path}": ${asked.join('; ')}`;
    }
    case 'vitals': {
      const asked = [
        ...(ask.against ?? []).map(
          (one) =>
            `${METRIC_NAMES[one.metric]} not ${one.metric === 'cls' ? 'worse' : 'slower'} than the base by more than ${plainNumber(one.percent)} %`,
        ),
        ...(ask.atMost ?? []).map((one) => `${METRIC_NAMES[one.metric]} ≤ ${amount(one.metric, one.value)}`),
      ];
      return `vitals "${pageOf(ask.path)}" ${ask.profile}: ${asked.join(', ')}`;
    }
  }
}

/** Whether an ask asks anything: a line that asks nothing is no line. */
export function asksSomething(ask: SiteAsk): boolean {
  return !lineOf(ask).endsWith(': ');
}

/**
 * What a task written from findings says under its "Done when": the first line there is one of
 * these lines, and the core makes it a check of the new task.
 */
export const CHECKED_BY_EDITOR =
  'The editor checks the first line of “Done when” itself: it is a check in Checks of this task.';

/** "No errors", "no warnings" or both, by which of the two the findings a task is about have. */
export function noneOf(findings: { level: string }[], which: Which): { errors?: Which; warnings?: Which } {
  return {
    ...(findings.some((one) => one.level === 'error') ? { errors: which } : {}),
    ...(findings.some((one) => one.level === 'warning') ? { warnings: which } : {}),
  };
}

const compared = (base: { state: string }) => base.state === 'compared';

/** What is asked of a page's SEO when nobody chose: what the task brought, with a base; everything, without one. */
export function seoKeep(result: SeoResult): SeoAsk {
  return compared(result.base)
    ? { kind: 'seo', path: pageOf(result.path), errors: 'new', same: ['canonical', 'title'] }
    : { kind: 'seo', path: pageOf(result.path), errors: 'any' };
}

/**
 * What is asked of a page without JavaScript: that as much of its text stays in the HTML as is
 * there now, up to the share that counts as whole, and that nothing more moves into the browser.
 * `null` when the page was not looked at that way.
 */
export function nojsKeep(result: SeoResult): NojsAsk | null {
  const without = result.without;
  if (!without) return null;
  const ask: NojsAsk = { kind: 'nojs', path: pageOf(result.path) };
  if (without.share !== null && without.share >= 1) ask.share = Math.min(WHOLE_SHARE, without.share);
  if (compared(result.base) && result.base.moved) ask.notMoved = true;
  if (ask.share === undefined && compared(result.base) && result.base.share !== null) ask.notLess = true;
  return asksSomething(ask) ? ask : null;
}

export function indexingKeep(result: IndexResult): IndexingAsk {
  return { kind: 'indexing', errors: compared(result.base) ? 'new' : 'any' };
}

/** Whether a crawler is let in: robots.txt keeps it from nothing, and the server does not turn it away. */
export const letIn = (crawler: AiCrawler) => !crawler.whole && crawler.closedCount === 0 && crawler.level !== 'error';

/** The usual crawlers that are let in now: what a line asks to stay so. */
export function crawlersLetIn(result: AiResult): string[] {
  return USUAL_CRAWLERS.filter((name) => result.crawlers.some((one) => one.token === name && letIn(one)));
}

/** Whether llms.txt is there with every link of it answering: what a line can ask to stay so. */
export function llmsHolds(result: AiResult): boolean {
  const there = result.files.some((file) => file.path === '/llms.txt' && file.state === 'there');
  return there && !result.llms.some((line) => line.kind === 'llms.link');
}

export function geoKeep(result: AiResult): GeoAsk {
  const ask: GeoAsk = { kind: 'geo', path: pageOf(result.path), allowed: crawlersLetIn(result) };
  if (llmsHolds(result)) ask.llmsLinks = true;
  if (compared(result.base)) ask.errors = 'new';
  // A site that lets none of them in and has no base still has something to hold: no error at all.
  if (!asksSomething(ask)) ask.errors = 'any';
  return ask;
}

/**
 * What is asked of a page's speed: that its largest paint stays within the project's allowance of
 * the base's, when the two were measured together, and that the page keeps shifting as little as
 * a good page does, when it does now.
 */
export function speedKeep(result: SpeedResult): VitalsAsk {
  const ask: VitalsAsk = { kind: 'vitals', path: pageOf(result.path), profile: result.profile.id };
  if (compared(result.base) && result.metrics.lcp?.against) {
    ask.against = [{ metric: 'lcp', percent: result.percent }];
  }
  if (result.metrics.cls && result.metrics.cls.median <= GOOD_CLS) ask.atMost = [{ metric: 'cls', value: GOOD_CLS }];
  if (!asksSomething(ask)) ask.atMost = [{ metric: 'lcp', value: GOOD_LCP }];
  return ask;
}
