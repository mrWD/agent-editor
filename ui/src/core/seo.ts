/**
 * The plain logic of the SEO check in the Preview: reading what the core found
 * about a page and what the page's script said of it, and putting both into
 * words for the user, for the agent and for a new task. Nothing here touches
 * the screen or the core, so all of it is tested as is.
 */
import { canOpen, sourcePath } from './preview';
import { CHECKED_BY_EDITOR, lineOf, noneOf, WHOLE_SHARE } from './sitelines';

export type SeoLevel = 'error' | 'warning';

/** Where a thing of the page was written, as far as that is known. */
export type SeoPlace = { file: string; line: number | null; column: number | null; nearby: boolean };

/**
 * Where the text a finding is about stands in the task's files, when the core looked for it there
 * because the page did not say where it was written (see `lookup` in the core).
 */
export type SeoSought = {
  /** What was looked for: the title, the address of a picture, the words of a heading. */
  text: string;
  /** "text" for the thing itself, "head" for the head a missing thing would be written in. */
  what: 'text' | 'head';
  /** Every place it stands, up to eight. */
  places: SeoPlace[];
  /** How many places besides those named. */
  more: number;
  /** Whether the places write the thing, and do not only hold the same words. */
  sure: boolean;
  /** Whether the task has more files than are read for a check, so "nowhere" is nowhere in those read. */
  cut: boolean;
};

/** One thing that is wrong with a page, or that is missing from it without JavaScript. */
export type SeoFinding = {
  /** Which rule it is, such as "title.missing". */
  kind: string;
  level: SeoLevel;
  /** What is wrong, in a sentence. Names the core put in code marks are shown as code. */
  text: string;
  subject: string;
  /** The tag it is about, as written. `null` for something that is missing. */
  element: string | null;
  place: SeoPlace | null;
  /** Where its text stands in the task's files, when it was looked for there. Lists of other checks leave it out. */
  sought?: SeoSought | null;
  /** Whether the base has it too, once the page was set against the base. */
  against: 'new' | 'before' | null;
  /**
   * How the page's script finds the element it is about in the frames, to put the finding's number
   * on it. `null` for what is about the page as a whole, or an element that cannot be pointed at.
   * Lists of other checks leave it out.
   */
  selector?: string | null;
};

/** The page as the server sent it. */
export type SeoFetched = {
  robot: string;
  status: number;
  /** The page that answered in the end, after the redirects that were followed. */
  landed: string;
  hops: { status: number; from: string; to: string }[];
  /** A redirect that leads off the task's service, which is not followed. */
  leaves: string | null;
  kind: string;
  /** What the answer told robots in its headers. */
  robots: string[];
  isPage: boolean;
  bytes: number;
  cut: boolean;
  html: string;
};

/** The page as sent, set against the page as it stands. */
export type SeoWithout = {
  /** How much of the text a reader sees is in the HTML, in percent. `null` for a page without text. */
  share: number | null;
  words: number;
  sent: number;
  lacks: SeoFinding[];
};

/** What became of the comparison with the base. */
export type SeoBase = {
  state: 'none' | 'compared' | 'absent' | 'silent' | 'refused';
  address: string;
  note: string | null;
  /** How the base was read: as it stands, or as its server sends it. */
  read: 'shown' | 'sent' | null;
  /** The share of the base's own text that its HTML has. */
  share: number | null;
  /** What the task moved out of the HTML into the browser. */
  moved: { texts: string[]; more: number; baseWords: number; taskWords: number } | null;
  /** Who gave the address: this view, or the API view and Run. */
  from: 'here' | 'api' | null;
};

export type SeoResult = {
  path: string;
  /** The title and the description of the page, as a robot reads them. Empty when it has none. */
  title: string;
  description: string;
  /** What the findings were read from: the page as it stands, or as the server sends it. */
  read: 'shown' | 'sent';
  robot: string;
  fetched: SeoFetched | null;
  /** Why the server's own page could not be had, when it could not. */
  problem: string | null;
  findings: SeoFinding[];
  /** What the base had wrong and the task has not. */
  fixed: SeoFinding[];
  without: SeoWithout | null;
  base: SeoBase;
  /** Addresses on other hosts that were not asked whether they answer. */
  notAsked: string[];
  /** The file of the task that was sent as the page, when the page is one. */
  file: string | null;
  /** How many pages of the task were looked at so far. */
  pages: number;
};

const text = (value: unknown, most = 4000) => (typeof value === 'string' ? value.slice(0, most) : '');
const textOrNull = (value: unknown, most = 4000) => (typeof value === 'string' && value ? value.slice(0, most) : null);
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : null);

function readPlace(raw: unknown): SeoPlace | null {
  const data = record(raw);
  if (!data || !text(data.file)) return null;
  return {
    file: text(data.file, 600),
    line: count(data.line) || null,
    column: count(data.column) || null,
    nearby: data.nearby === true,
  };
}

function readSought(raw: unknown): SeoSought | null {
  const data = record(raw);
  if (!data) return null;
  return {
    text: text(data.text, 200),
    what: data.what === 'head' ? 'head' : 'text',
    places: list(data.places)
      .slice(0, 20)
      .flatMap((one) => {
        const place = readPlace(one);
        return place ? [place] : [];
      }),
    more: count(data.more),
    sure: data.sure === true,
    cut: data.cut === true,
  };
}

function readFindings(raw: unknown): SeoFinding[] {
  return list(raw).flatMap((one) => {
    const data = record(one);
    if (!data || !text(data.kind) || !text(data.text)) return [];
    return [
      {
        kind: text(data.kind, 60),
        level: data.level === 'error' ? 'error' : 'warning',
        text: text(data.text),
        subject: text(data.subject, 600),
        element: textOrNull(data.element, 400),
        place: readPlace(data.place),
        sought: readSought(data.sought),
        against: data.against === 'new' || data.against === 'before' ? data.against : null,
        selector: textOrNull(data.selector, 1000),
      } satisfies SeoFinding,
    ];
  });
}

function readFetched(raw: unknown): SeoFetched | null {
  const data = record(raw);
  if (!data) return null;
  return {
    robot: text(data.robot, 40),
    status: count(data.status),
    landed: text(data.landed),
    hops: list(data.hops).flatMap((one) => {
      const hop = record(one);
      return hop ? [{ status: count(hop.status), from: text(hop.from), to: text(hop.to) }] : [];
    }),
    leaves: textOrNull(data.leaves),
    kind: text(data.kind, 120),
    robots: list(data.robots).flatMap((one) => (typeof one === 'string' ? [one.slice(0, 300)] : [])),
    isPage: data.isPage === true,
    bytes: count(data.bytes),
    cut: data.cut === true,
    html: typeof data.html === 'string' ? data.html : '',
  };
}

function readBase(raw: unknown): SeoBase {
  const data = record(raw) ?? {};
  const states = ['compared', 'absent', 'silent', 'refused'] as const;
  const moved = record(data.moved);
  return {
    state: states.find((state) => state === data.state) ?? 'none',
    address: text(data.address, 300),
    note: textOrNull(data.note),
    read: data.read === 'shown' || data.read === 'sent' ? data.read : null,
    share: typeof data.share === 'number' ? Math.round(data.share) : null,
    moved: moved
      ? {
          texts: list(moved.texts).flatMap((one) => (typeof one === 'string' ? [one.slice(0, 200)] : [])),
          more: count(moved.more),
          baseWords: count(moved.baseWords),
          taskWords: count(moved.taskWords),
        }
      : null,
    from: data.from === 'here' || data.from === 'api' ? data.from : null,
  };
}

/** Makes what the core answered into something that can be shown. `null` when it is not a check of a page. */
export function readSeo(raw: unknown): SeoResult | null {
  const data = record(raw);
  if (!data || !text(data.path).startsWith('/')) return null;
  const without = record(data.without);
  return {
    path: text(data.path),
    title: text(data.title, 600),
    description: text(data.description, 2000),
    read: data.read === 'shown' ? 'shown' : 'sent',
    robot: text(data.robot, 40) || 'browser',
    fetched: readFetched(data.fetched),
    problem: textOrNull(data.problem),
    findings: readFindings(data.findings),
    fixed: readFindings(data.fixed),
    without: without
      ? {
          share: typeof without.share === 'number' ? Math.round(without.share) : null,
          words: count(without.words),
          sent: count(without.sent),
          lacks: readFindings(without.lacks),
        }
      : null,
    base: readBase(data.base),
    notAsked: list(data.notAsked).flatMap((one) => (typeof one === 'string' ? [one.slice(0, 600)] : [])),
    file: textOrNull(data.file, 600),
    pages: count(data.pages),
  };
}

/** What the project keeps for its pages, as the core says it. */
export type SeoKept = {
  /** The address the pages are compared with, and who gave it. */
  base: string;
  baseFrom: 'here' | 'api' | null;
  /** Where the site is published. */
  site: string;
  /** Whether other sites may be asked if an address answers. */
  outside: boolean;
  /** The pages of the task that were looked at. */
  pages: string[];
};

export function readSeoKept(raw: unknown): SeoKept {
  const data = record(raw) ?? {};
  return {
    base: text(data.base, 300),
    baseFrom: data.baseFrom === 'here' || data.baseFrom === 'api' ? data.baseFrom : null,
    site: text(data.site, 300),
    outside: data.outside === true,
    pages: list(data.pages).flatMap((one) => (typeof one === 'string' ? [one.slice(0, 2048)] : [])),
  };
}

/** The page as it stands, as the page's script said it; or why there is none. */
/** A place as the page's script gives it, with the selector it finds the element by, when it gave one. */
export type StandingPlace = SeoPlace & { selector?: string };

export type Standing =
  { html: string; places: StandingPlace[]; path: string | null } | { html: null; why: 'long' | 'failed' };

/** Reads the answer of a page that was asked how it stands. `null` when it is not an answer to `id`. */
export function readStanding(raw: unknown, id: number): Standing | null {
  const data = record(raw);
  if (!data || data.type !== 'standing' || data.id !== id) return null;
  if (data.tooLong === true) return { html: null, why: 'long' };
  if (typeof data.html !== 'string' || !data.html) return { html: null, why: 'failed' };
  const places = list(data.places)
    .slice(0, 4000)
    .map((one): StandingPlace => {
      const place = readPlace(one) ?? { file: '', line: null, column: null, nearby: false };
      const selector = textOrNull(record(one)?.selector, 1000);
      return selector ? { ...place, selector } : place;
    });
  const path = typeof data.path === 'string' && data.path.startsWith('/') ? data.path.slice(0, 2048) : null;
  return { html: data.html, places, path };
}

/** Under whose name a page can be asked for. */
export const SEO_ROBOTS = [
  { id: 'browser', name: 'a browser' },
  { id: 'googlebot', name: 'Googlebot' },
  { id: 'gptbot', name: 'GPTBot' },
] as const;

export const robotName = (id: string) => SEO_ROBOTS.find((one) => one.id === id)?.name ?? id;

const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

/** How many findings a page has, and whether any of them is an error: for the number on the button. */
export function seoBadge(result: SeoResult | null): { count: number; bad: boolean } {
  const findings = result?.findings ?? [];
  return { count: findings.length, bad: findings.some((one) => one.level === 'error') };
}

/** "3 things to fix on /pricing: 1 error, 2 warnings". */
export function seoHeadline(result: SeoResult): string {
  const errors = result.findings.filter((one) => one.level === 'error').length;
  const warnings = result.findings.length - errors;
  if (result.findings.length === 0) return `Nothing to fix on ${result.path}`;
  const parts = [
    errors > 0 ? many(errors, 'error', 'errors') : '',
    warnings > 0 ? many(warnings, 'warning', 'warnings') : '',
  ];
  return `${many(result.findings.length, 'thing', 'things')} to fix on ${result.path}: ${parts.filter(Boolean).join(', ')}`;
}

/** What was looked at, in a line: the page as it stands at a width, or as the server sends it. */
export function seoReadLine(result: SeoResult, frame: string): string {
  return result.read === 'shown'
    ? `The page as it stands after its scripts ran, on ${frame}.`
    : 'The page as the server sends it: the page in the frame did not hand itself over, so no script of it ran for this.';
}

const kb = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** What the server answered when the core asked for the page itself, in a line or two. */
export function fetchedLine(result: SeoResult): string {
  const who = robotName(result.robot);
  const fetched = result.fetched;
  if (!fetched) return `Asked as ${who}: ${result.problem ?? 'the page could not be had.'}`;
  const parts = [`Asked as ${who}, the server answered ${fetched.status}`];
  if (fetched.hops.length > 0) {
    const way = fetched.hops.map((hop) => `${hop.from} (${hop.status})`).join(', then ');
    parts[0] += fetched.leaves ? ` after ${way}` : ` at ${fetched.landed}, after a redirect from ${way}`;
  }
  if (fetched.leaves) parts.push(`It redirects to ${fetched.leaves}, off this service, which is not followed.`);
  else if (fetched.isPage) parts[0] += `: a page of ${kb(fetched.bytes)}${fetched.cut ? ', read up to 4 MB' : ''}.`;
  else parts[0] += fetched.kind ? `, which is not a page (${fetched.kind}).` : ', which is not a page.';
  if (!parts[0].endsWith('.')) parts[0] += '.';
  if (fetched.robots.length > 0) parts.push(`Its headers tell robots: ${fetched.robots.join('; ')}.`);
  return parts.join(' ');
}

/** "12% of the page's text is in the HTML the server sends (34 of 280 words)". */
export function shareLine(without: SeoWithout): string {
  if (without.share === null) return 'The page shows no text, with JavaScript or without.';
  return `${without.share}% of the page's text is in the HTML the server sends (${without.sent} of ${many(without.words, 'word', 'words')}).`;
}

/** What the base says about text that moved into the browser. `null` when the base says nothing of it. */
export function movedLine(result: SeoResult): string | null {
  const { base, without } = result;
  if (base.state !== 'compared' || !without) return null;
  const parts: string[] = [];
  if (base.share !== null && without.share !== null && base.share !== without.share) {
    parts.push(`On the base ${base.share}% of the text was in the HTML; with this task ${without.share}% is.`);
  }
  const moved = base.moved;
  if (moved && moved.texts.length > 0) {
    const all = moved.texts.length + moved.more;
    parts.push(
      `${many(all, 'stretch', 'stretches')} of text the base sent in its HTML ${all === 1 ? 'is' : 'are'} now built in the browser.`,
    );
  } else if (parts.length === 0) {
    parts.push('This task moved no text out of the HTML: what the base sent, it still sends.');
  }
  return parts.join(' ');
}

/** The comparison with the base in one line: what it came to, or why there is none. */
export function baseLine(result: SeoResult): string {
  const { base } = result;
  const fresh = result.findings.filter((one) => one.against === 'new').length;
  const before = result.findings.filter((one) => one.against === 'before').length;
  switch (base.state) {
    case 'none':
      return 'No base is known to compare with, so the findings are shown as they are. Start the base of the service in Run, or give its address below.';
    case 'compared': {
      const counted = [
        many(fresh, 'new finding', 'new findings'),
        `${result.fixed.length} fixed`,
        `${before} as before`,
      ].join(', ');
      return `Against the base at ${base.address}: ${counted}.${base.note ? ` ${base.note}` : ''}`;
    }
    default:
      return base.note ?? `The base at ${base.address} could not be compared with.`;
  }
}

/** The findings in the order they are read: what the task brought first. */
export type SeoGroup = {
  name: string;
  said: string | null;
  findings: SeoFinding[];
  /** What the base has too: kept folded, so the eye stays on what the task did. */
  before: boolean;
};

export function seoGroups(result: SeoResult): SeoGroup[] {
  const compared = result.base.state === 'compared' || result.base.state === 'absent';
  if (!compared) {
    return result.findings.length > 0
      ? [{ name: 'Findings', said: null, findings: result.findings, before: false }]
      : [];
  }
  const of = (against: SeoFinding['against']) => result.findings.filter((one) => one.against === against);
  const groups: SeoGroup[] = [
    { name: 'New with this task', said: null, findings: of('new'), before: false },
    {
      name: 'Not set against the base',
      said: 'Told between the pages of this task, or found only after JavaScript where the base was read without it.',
      findings: of(null),
      before: false,
    },
    { name: 'As before', said: 'The base has these too.', findings: of('before'), before: true },
  ];
  return groups.filter((group) => group.findings.length > 0);
}

/** A place as it is shown and opened: the path from the task's folder, and whether the editor can open it. */
export function placeOf(place: SeoPlace, cwd: string): { path: string; label: string; opens: boolean } {
  const path = sourcePath(place.file, cwd);
  return { path, label: place.line ? `${path}, line ${place.line}` : path, opens: canOpen(path) };
}

/** A place as its button names it: "src/app.ts:5". */
export function openLabel(place: SeoPlace, cwd: string): string {
  const path = sourcePath(place.file, cwd);
  return place.line ? `${path}:${place.line}` : path;
}

/** Where a finding was written, in words for the agent: the place, or where its text stands. */
function whereForAgent(finding: SeoFinding, cwd: string): string {
  if (finding.place) return `${finding.place.nearby ? 'near ' : ''}${placeOf(finding.place, cwd).label}`;
  const sought = finding.sought;
  if (!sought || sought.places.length === 0) return 'no file is known';
  const named = sought.places.map((one) => placeOf(one, cwd).label).join('; ');
  const more = sought.more > 0 ? ` and ${sought.more} more` : '';
  if (sought.what === 'head') return `near the head of the page, which is written in ${named}${more}`;
  return sought.sure
    ? `“${sought.text}” is in ${named}${more}`
    : `the same words “${sought.text}” stand in ${named}${more}`;
}

/** One finding as a line for the agent: what, on which tag, in which file. */
function findingForAgent(finding: SeoFinding, cwd: string): string {
  const tag = finding.element ? ` Tag: ${finding.element}.` : '';
  return `- [${finding.level}] ${finding.text.replace(/`/g, '')}${tag} Where: ${whereForAgent(finding, cwd)}.`;
}

/** How the jump to where a finding was written is shown: one place to open, several, or none. */
export type SeoJump =
  | { kind: 'one'; place: SeoPlace; nearby: boolean }
  | { kind: 'several'; said: string; places: SeoPlace[]; more: number }
  | { kind: 'none'; said: string | null };

export function seoJump(finding: SeoFinding): SeoJump {
  if (finding.place) return { kind: 'one', place: finding.place, nearby: finding.place.nearby };
  const sought = finding.sought;
  if (!sought) return { kind: 'none', said: null };
  if (sought.places.length === 0) {
    const said = sought.cut
      ? `“${sought.text}” is in none of the files that were read: the task has more than are read for a check.`
      : `“${sought.text}” is in none of the task's files.`;
    return { kind: 'none', said: sought.what === 'head' ? null : said };
  }
  const all = sought.places.length + sought.more;
  const said =
    sought.what === 'head'
      ? `Around it: the head is written in ${many(all, 'place', 'places')}`
      : sought.sure
        ? `“${sought.text}” is in ${many(all, 'place', 'places')}`
        : `The same words “${sought.text}” stand in ${many(all, 'place', 'places')}`;
  return { kind: 'several', said, places: sought.places, more: sought.more };
}

/** The findings as they are listed, to be numbered from 1: what the task brought first, then what the base has too. */
export function seoNumbered(result: SeoResult): SeoFinding[] {
  const groups = seoGroups(result);
  return [...groups.filter((group) => !group.before), ...groups.filter((group) => group.before)].flatMap(
    (group) => group.findings,
  );
}

/**
 * What tells a finding from every other in the list, to keep it picked when the page is checked
 * again: its kind and subject, and which of the findings so named it is.
 */
export function seoChoice(numbered: SeoFinding[], n: number): string | null {
  const finding = numbered[n - 1];
  if (!finding) return null;
  const key = `${finding.kind} ${finding.subject}`;
  const before = numbered.slice(0, n - 1).filter((one) => `${one.kind} ${one.subject}` === key).length;
  return `${key} #${before + 1}`;
}

/** The number of the finding a choice names, in the list as it stands now. `null` when the list no longer has it. */
export function seoChosen(numbered: SeoFinding[], choice: string | null): number | null {
  if (choice === null) return null;
  const at = numbered.findIndex((_, index) => seoChoice(numbered, index + 1) === choice);
  return at < 0 ? null : at + 1;
}

/** One finding as the page's script puts it on the page: its number, its element, and how grave it is. */
export type SeoPageMark = { n: number; selector: string | null; level: SeoLevel; label: string };

/**
 * The findings as numbered in the list, for the frames: each on the element it is about, by its
 * selector, and what is about the page as a whole without one (it goes in a corner).
 */
export function seoPageMarks(result: SeoResult | null): SeoPageMark[] {
  if (!result) return [];
  return seoNumbered(result).map((finding, index) => ({
    n: index + 1,
    // A result kept from before selectors were given has none: its numbers go in the corner.
    selector: finding.selector ?? null,
    level: finding.level,
    label: finding.text.replace(/`/g, '').slice(0, 160),
  }));
}

/** Where search results cut a title and a description, as the core counts them. */
const TITLE_CUT = 60;
const DESCRIPTION_CUT = 160;

const cutAt = (said: string, most: number) => {
  const signs = Array.from(said);
  return signs.length <= most ? said : `${signs.slice(0, most).join('').trimEnd()}…`;
};

/** How a list of search results shows the page: where it is, its title and its description. */
export type SeoSnippet = {
  /** "shop.example › pricing › plans". */
  crumbs: string;
  /** The title as a result shows it, cut where results cut it. `null` when the page has none. */
  title: string | null;
  description: string | null;
  /** The numbers of the findings about each, as they are listed. */
  titleMarks: number[];
  descriptionMarks: number[];
};

/** `host` is where the site is published when that is known, else where the task serves it. */
export function seoSnippet(result: SeoResult, host: string): SeoSnippet {
  // The host alone: an address bar may hold a page of the site too.
  const at = host.replace(/^https?:\/\//, '').split(/[/?#]/)[0] ?? '';
  const parts = (result.path.split(/[?#]/)[0] ?? '').split('/').filter(Boolean);
  const numbered = seoNumbered(result);
  const marks = (start: string) => numbered.flatMap((one, index) => (one.kind.startsWith(start) ? [index + 1] : []));
  return {
    crumbs: [at, ...parts].filter(Boolean).join(' › '),
    title: result.title ? cutAt(result.title, TITLE_CUT) : null,
    description: result.description ? cutAt(result.description, DESCRIPTION_CUT) : null,
    titleMarks: marks('title.'),
    descriptionMarks: marks('description.'),
  };
}

/** The rules of the table a page is looked at by, each with the kinds of finding it has. */
const RULES: [string, (kind: string) => boolean][] = [
  ['title', (kind) => kind.startsWith('title.')],
  ['description', (kind) => kind.startsWith('description.')],
  ['canonical address', (kind) => kind.startsWith('canonical.')],
  ['what robots are told', (kind) => kind.startsWith('robots.')],
  ['one main heading', (kind) => kind.startsWith('h1.')],
  ['headings in order', (kind) => kind === 'headings.jump'],
  ['language', (kind) => kind === 'lang.missing'],
  ['pictures described', (kind) => kind === 'img.alt'],
  ['tags for shared links', (kind) => kind.startsWith('og.') || kind.startsWith('twitter.')],
  ['viewport', (kind) => kind.startsWith('viewport.')],
];

/** What was looked at and found fine: the answer, and every rule the page has no finding of. */
export function seoFine(result: SeoResult): string[] {
  const kinds = result.findings.map((one) => one.kind);
  const fine: string[] = [];
  if (result.fetched?.status === 200) fine.push('answers 200');
  if (result.fetched && result.fetched.hops.length === 0 && !result.fetched.leaves) fine.push('no redirects');
  for (const [name, of] of RULES) if (!kinds.some(of)) fine.push(name);
  return fine;
}

/** What matters most of a page: its gravest finding, and whether the task brought it. `null` when nothing was found. */
export function seoGravest(result: SeoResult): { finding: SeoFinding; number: number; since: string | null } | null {
  const numbered = seoNumbered(result);
  const finding = numbered.find((one) => one.level === 'error') ?? numbered[0];
  if (!finding) return null;
  const since =
    finding.against === 'new'
      ? 'It came with this task.'
      : finding.against === 'before'
        ? 'The base has it too.'
        : null;
  return { finding, number: numbered.indexOf(finding) + 1, since };
}

/** "3 things missing or different on /pricing without JavaScript". */
export function withoutHeadline(result: SeoResult): string {
  const lacks = result.without?.lacks.length ?? 0;
  return lacks === 0
    ? `Nothing is missing on ${result.path} without JavaScript`
    : `${many(lacks, 'thing', 'things')} missing or different on ${result.path} without JavaScript`;
}

/**
 * What an agent is asked when it is asked to fix findings of a page: each of them with its tag and
 * where it was written, and what fixed means. `without` says they are what a robot without scripts lacks.
 */
export function seoFixPrompt(result: SeoResult, findings: SeoFinding[], cwd: string, without: boolean): string {
  const one = findings.length === 1;
  const lines = without
    ? [
        `A robot that runs no scripts gets too little of the page ${result.path} of the app. ${result.without ? shareLine(result.without) : ''}`.trim(),
        '',
        `Missing or different without JavaScript, read off the page in the Preview:`,
        ...findings.map((finding) => findingForAgent(finding, cwd)),
        '',
        `Make the server send ${one ? 'it' : 'them'} in the HTML, not only after JavaScript. Keep the page looking and working as it did, then say what you changed.`,
      ]
    : [
        `The page ${result.path} of the app has ${one ? 'this finding' : `these ${findings.length} findings`} for search robots, read off the page in the Preview:`,
        '',
        ...findings.map((finding) => findingForAgent(finding, cwd)),
        '',
        `Fix ${one ? 'it' : 'them'} in the code. Keep the page looking and working as it did, then say what you changed.`,
      ];
  return lines.join('\n');
}

/** The findings of a page, for the agent: what goes along with the next message. */
export function seoForAgent(result: SeoResult, cwd: string): { title: string; text: string } {
  const lines = [fetchedLine(result), seoReadLine(result, 'the Preview')];
  if (result.file) lines.push(`The server sends the file ${result.file} as this page.`);
  const groups = seoGroups(result);
  if (groups.length === 0) lines.push('', 'Nothing was found wrong with it.');
  const say = (group: SeoGroup) =>
    lines.push('', `${group.name}:`, ...group.findings.map((one) => findingForAgent(one, cwd)));
  // What the task did first, then what was there before it.
  groups.filter((group) => !group.before).forEach(say);
  if (result.fixed.length > 0) {
    lines.push('', 'Fixed by this task (the base has them, the task has not):');
    lines.push(...result.fixed.map((one) => `- ${one.text.replace(/`/g, '')}`));
  }
  groups.filter((group) => group.before).forEach(say);
  if (result.base.state !== 'none') lines.push('', baseLine(result));
  return {
    title: `SEO of ${result.path}: ${many(result.findings.length, 'finding', 'findings')}`,
    text: lines.join('\n'),
  };
}

/** What a robot without JavaScript does not get of a page, for the agent. `null` when that was not looked at. */
export function withoutForAgent(result: SeoResult, cwd: string): { title: string; text: string } | null {
  const without = result.without;
  if (!without) return null;
  const lines = [fetchedLine(result), shareLine(without)];
  const moved = movedLine(result);
  if (moved) lines.push(moved);
  for (const one of result.base.moved?.texts ?? []) lines.push(`- moved into the browser: "${one}"`);
  if (without.lacks.length === 0) lines.push('', 'Nothing is missing from the page without JavaScript.');
  else
    lines.push(
      '',
      'Missing or different without JavaScript:',
      ...without.lacks.map((one) => findingForAgent(one, cwd)),
    );
  return {
    title: `${result.path} without JavaScript: ${without.share === null ? 'no text' : `${without.share}% of its text is in the HTML`}`,
    text: lines.join('\n'),
  };
}

/** A task for an agent, made of what was found on a page: every line of it is a finding. */
export function taskFromSeo(result: SeoResult, cwd: string, without: boolean): { title: string; text: string } {
  const findings = without ? (result.without?.lacks ?? []) : result.findings;
  const errors = findings.filter((one) => one.level === 'error').length;
  const title = without
    ? `Send the content of ${result.path} in the HTML, not only after JavaScript`
    : `Fix what search robots find wrong on ${result.path}: ${many(findings.length, 'finding', 'findings')}`;
  const lines = [
    without
      ? `A robot that runs no scripts gets too little of ${result.path}. ${result.without ? shareLine(result.without) : ''}`.trim()
      : `${result.path} has ${many(findings.length, 'finding', 'findings')} for search robots${errors > 0 ? `, ${many(errors, 'error', 'errors')} among them` : ''}.`,
    '',
    'Everything below was read off the page, not guessed.',
    '',
    ...findings.map((one) => findingForAgent(one, cwd)),
    '',
    'Done when:',
    // The line the editor checks itself comes first; what no machine can tell follows it.
    without
      ? `- ${lineOf({ kind: 'nojs', path: result.path, share: WHOLE_SHARE })}`
      : `- ${lineOf({ kind: 'seo', path: result.path, ...noneOf(findings, 'any') })}`,
    ...(without ? ['- the headings, the text and the links above are in the HTML the server sends'] : []),
    '- the page looks and works as it did',
    '',
    CHECKED_BY_EDITOR,
  ];
  return { title, text: lines.join('\n') };
}

/**
 * The page as the server sent it, made ready for a frame that runs nothing: the addresses in it
 * are read from the address the page was served at, so its styles and pictures are found. A frame
 * that is given a page as text would otherwise look for them beside the editor's own window.
 */
export function pageWithoutScripts(html: string, servedAt: string): string {
  const base = `<base href="${servedAt.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`;
  // Right after <head>, before anything of the page names an address; in a page without one, at its start.
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + base + html.slice(head.index + head[0].length);
  const start = /<!doctype[^>]*>/i.exec(html);
  const at = start ? start.index + start[0].length : 0;
  return html.slice(0, at) + base + html.slice(at);
}
