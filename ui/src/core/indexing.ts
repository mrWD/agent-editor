/**
 * The plain logic of the list "Indexing" in Checks: reading what the core
 * found on its walk through the site of a task, and putting it into words for
 * the user, for the agent and for a new task. Nothing here touches the screen
 * or the core, so all of it is tested as is.
 */
import { placeOf, type SeoFinding, type SeoPlace } from './seo';
import { CHECKED_BY_EDITOR, lineOf, noneOf } from './sitelines';

/** How far a walk may go. */
export type WalkCaps = { pages: number; seconds: number };

/** How the site's robots.txt stands for one of the robots it is looked at for. */
export type RobotsFor = {
  /** "Googlebot", "Bingbot", or "*" for every robot without rules of its own. */
  robot: string;
  /** The lines it goes by: its own, those for all, or none. */
  goesBy: 'own' | '*' | null;
  /** What it is kept from, as the file writes it. */
  patterns: string[];
  /** Whether it is kept from the whole site. */
  whole: boolean;
};

export type RobotsFile = {
  standing: 'read' | 'missing' | 'unreachable';
  status: number | null;
  /** The file as it was sent. */
  text: string;
  note: string | null;
  /** The file of the task that was sent as it, when it is one. */
  file: string | null;
  problems: { line: number; text: string }[];
  sitemaps: string[];
  closed: RobotsFor[];
};

export type SitemapFile = {
  path: string;
  /** "robots.txt", the index that lists it, or "guess" for `/sitemap.xml`. */
  from: string;
  status: number | null;
  kind: 'urls' | 'index' | null;
  /** How many addresses it lists. */
  count: number;
  /** Why it could not be read, when it could not. */
  broken: string | null;
};

/** One address of the site, as a line of the table. */
export type IndexRow = {
  path: string;
  /** What it answered; 0 when it gave no answer. */
  status: number;
  silent: string | null;
  /** Where it redirects, when it does. */
  to: string | null;
  isPage: boolean;
  title: string;
  canonical: string;
  canonicalOwn: boolean;
  inSitemap: boolean;
  /** The robots among Googlebot, Bingbot and "*" that robots.txt closes it to. */
  closed: string[];
  noindex: boolean;
  linked: number;
  errors: number;
  warnings: number;
  /** "new" for an address the base does not have. */
  against: 'new' | null;
};

export type IndexBase = {
  state: 'none' | 'compared' | 'silent' | 'refused';
  address: string;
  note: string | null;
  pages: number;
};

/** What one walk through the site found. */
export type IndexResult = {
  /** The service that was walked: `localhost:3000`. */
  site: string;
  /** When, in milliseconds. */
  at: number;
  tookMs: number;
  caps: WalkCaps;
  /** What ended the walk before it had asked every address it knew. */
  cut: 'pages' | 'time' | 'stopped' | null;
  /** The addresses it knew and did not ask. */
  left: number;
  /** The host the sitemap names, when it was taken for the site's own. */
  takenForOwn: string | null;
  robots: RobotsFile;
  sitemaps: SitemapFile[];
  /** How many addresses the sitemaps list. */
  listed: number;
  pages: IndexRow[];
  findings: SeoFinding[];
  /** What the base had wrong and the task has not. */
  fixed: SeoFinding[];
  outside: { allowed: boolean; links: number; asked: number };
  base: IndexBase;
};

/** What the core keeps and knows of the walk of a task. */
export type IndexState = {
  /** The address of the site that is walked, and who gave it. */
  service: string;
  serviceFrom: 'here' | 'preview' | 'run' | null;
  base: string;
  baseFrom: 'here' | 'api' | null;
  /** Whether links to other sites may be asked. */
  outside: boolean;
  caps: WalkCaps;
  running: boolean;
  progress: WalkProgress | null;
  result: IndexResult | null;
  /** Why the last walk could not be made, when it could not. */
  problem: string | null;
};

export type WalkProgress = { side: 'task' | 'base'; read: number; known: number };

const text = (value: unknown, most = 4000) => (typeof value === 'string' ? value.slice(0, most) : '');
const textOrNull = (value: unknown, most = 4000) => (typeof value === 'string' && value ? value.slice(0, most) : null);
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : null);
const words = (value: unknown, most = 600) =>
  list(value).flatMap((one) => (typeof one === 'string' ? [one.slice(0, most)] : []));

function readPlace(raw: unknown): SeoPlace | null {
  const data = record(raw);
  if (!data || !text(data.file)) return null;
  return { file: text(data.file, 600), line: count(data.line) || null, column: null, nearby: false };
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
        subject: text(data.subject, 2048),
        element: null,
        place: readPlace(data.place),
        against: data.against === 'new' || data.against === 'before' ? data.against : null,
      } satisfies SeoFinding,
    ];
  });
}

function readRobots(raw: unknown): RobotsFile {
  const data = record(raw) ?? {};
  return {
    standing: data.standing === 'read' || data.standing === 'unreachable' ? data.standing : 'missing',
    status: typeof data.status === 'number' ? data.status : null,
    text: text(data.text, 64 * 1024),
    note: textOrNull(data.note),
    file: textOrNull(data.file, 600),
    problems: list(data.problems).flatMap((one) => {
      const problem = record(one);
      return problem && text(problem.text) ? [{ line: count(problem.line), text: text(problem.text) }] : [];
    }),
    sitemaps: words(data.sitemaps, 2048),
    closed: list(data.closed).flatMap((one) => {
      const closed = record(one);
      if (!closed || !text(closed.robot)) return [];
      const goesBy = closed.goesBy === 'own' || closed.goesBy === '*' ? closed.goesBy : null;
      return [
        { robot: text(closed.robot, 60), goesBy, patterns: words(closed.patterns), whole: closed.whole === true },
      ];
    }),
  };
}

function readRows(raw: unknown): IndexRow[] {
  return list(raw).flatMap((one) => {
    const data = record(one);
    if (!data || !text(data.path).startsWith('/')) return [];
    return [
      {
        path: text(data.path, 2048),
        status: count(data.status),
        silent: textOrNull(data.silent, 300),
        to: textOrNull(data.to, 2048),
        isPage: data.isPage === true,
        title: text(data.title, 200),
        canonical: text(data.canonical, 2048),
        canonicalOwn: data.canonicalOwn === true,
        inSitemap: data.inSitemap === true,
        closed: words(data.closed, 60),
        noindex: data.noindex === true,
        linked: count(data.linked),
        errors: count(data.errors),
        warnings: count(data.warnings),
        against: data.against === 'new' ? 'new' : null,
      } satisfies IndexRow,
    ];
  });
}

/** Makes what the core kept of a walk into something that can be shown. `null` when it is not one. */
export function readIndexing(raw: unknown): IndexResult | null {
  const data = record(raw);
  if (!data || !text(data.site) || !Array.isArray(data.pages)) return null;
  const caps = record(data.caps) ?? {};
  const outside = record(data.outside) ?? {};
  const base = record(data.base) ?? {};
  const states = ['compared', 'silent', 'refused'] as const;
  const cuts = ['pages', 'time', 'stopped'] as const;
  return {
    site: text(data.site, 300),
    at: count(data.at),
    tookMs: count(data.tookMs),
    caps: { pages: count(caps.pages), seconds: count(caps.seconds) },
    cut: cuts.find((cut) => cut === data.cut) ?? null,
    left: count(data.left),
    takenForOwn: textOrNull(data.takenForOwn, 300),
    robots: readRobots(data.robots),
    sitemaps: list(data.sitemaps).flatMap((one) => {
      const file = record(one);
      if (!file || !text(file.path)) return [];
      const broken = record(file.broken);
      return [
        {
          path: text(file.path, 2048),
          from: text(file.from, 2048),
          status: typeof file.status === 'number' ? file.status : null,
          kind: file.kind === 'urls' || file.kind === 'index' ? file.kind : null,
          count: count(file.count),
          broken: broken ? text(broken.text) : null,
        } satisfies SitemapFile,
      ];
    }),
    listed: count(data.listed),
    pages: readRows(data.pages),
    findings: readFindings(data.findings),
    fixed: readFindings(data.fixed),
    outside: { allowed: outside.allowed === true, links: count(outside.links), asked: count(outside.asked) },
    base: {
      state: states.find((state) => state === base.state) ?? 'none',
      address: text(base.address, 300),
      note: textOrNull(base.note),
      pages: count(base.pages),
    },
  };
}

function readProgress(raw: unknown): WalkProgress | null {
  const data = record(raw);
  if (!data) return null;
  return { side: data.side === 'base' ? 'base' : 'task', read: count(data.read), known: count(data.known) };
}

/** Reads what `indexing.get` says. */
export function readIndexState(raw: unknown): IndexState {
  const data = record(raw) ?? {};
  const caps = record(data.caps) ?? {};
  const from = ['here', 'preview', 'run'] as const;
  return {
    service: text(data.service, 300),
    serviceFrom: from.find((one) => one === data.serviceFrom) ?? null,
    base: text(data.base, 300),
    baseFrom: data.baseFrom === 'here' || data.baseFrom === 'api' ? data.baseFrom : null,
    outside: data.outside === true,
    caps: { pages: count(caps.pages) || 200, seconds: count(caps.seconds) || 60 },
    running: data.running === true,
    progress: data.running === true ? readProgress(data.progress) : null,
    result: readIndexing(data.result),
    problem: textOrNull(data.problem),
  };
}

/** Reads the progress the core says of a walk that is going. `null` when it is not about this task. */
export function readWalkProgress(raw: unknown, taskId: string): WalkProgress | null {
  const data = record(raw);
  return data && data.taskId === taskId ? readProgress(data.progress) : null;
}

const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

/** How many findings there are, and how many of them are errors. */
export function indexCounts(result: IndexResult): { errors: number; warnings: number; fresh: number } {
  const errors = result.findings.filter((one) => one.level === 'error').length;
  return {
    errors,
    warnings: result.findings.length - errors,
    fresh: result.findings.filter((one) => one.against === 'new').length,
  };
}

/** The line under "Indexing" in the list on the left. */
export function indexNote(state: IndexState | null): string {
  if (!state) return 'reading';
  if (state.running) return 'going through the site';
  const result = state.result;
  if (!result) return state.service ? 'not gone through yet' : 'no service is known';
  const { errors, warnings, fresh } = indexCounts(result);
  if (errors + warnings === 0) return `nothing wrong on ${many(result.pages.length, 'address', 'addresses')}`;
  const parts = [
    errors > 0 ? many(errors, 'error', 'errors') : '',
    warnings > 0 ? many(warnings, 'warning', 'warnings') : '',
  ];
  const said = parts.filter(Boolean).join(', ');
  return result.base.state === 'compared' ? `${said}, ${fresh} new with this task` : said;
}

/** The mark in front of "Indexing": how the last walk stands. */
export function indexMark(state: IndexState | null): 'done' | 'bad' | 'busy' | 'open' {
  if (state?.running) return 'busy';
  const result = state?.result;
  if (!result) return 'open';
  return indexCounts(result).errors > 0 ? 'bad' : 'done';
}

/** "12 addresses of localhost:3000: 2 errors, 3 warnings". */
export function indexHeadline(result: IndexResult): string {
  const { errors, warnings } = indexCounts(result);
  const read = `${many(result.pages.length, 'address', 'addresses')} of ${result.site}`;
  if (errors + warnings === 0) return `${read}: nothing wrong`;
  const parts = [
    errors > 0 ? many(errors, 'error', 'errors') : '',
    warnings > 0 ? many(warnings, 'warning', 'warnings') : '',
  ];
  return `${read}: ${parts.filter(Boolean).join(', ')}`;
}

/** How long a walk took, in words. */
const took = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** What the walk went through and what held it in: said in full when it was cut short. */
export function walkLine(result: IndexResult): string {
  const went = `Gone through from the first page and from the sitemap in ${took(result.tookMs)}, with no script run.`;
  const left = many(result.left, 'address that was known was', 'addresses that were known were');
  switch (result.cut) {
    case 'pages':
      return `${went} It stopped at ${many(result.caps.pages, 'address', 'addresses')}, which is as far as a walk is set to go: ${left} not asked. What only a walk to the end can tell (a page no page links to) is not said.`;
    case 'time':
      return `${went} It stopped after ${result.caps.seconds} seconds, which is as long as a walk is set to take: ${left} not asked. What only a walk to the end can tell (a page no page links to) is not said.`;
    case 'stopped':
      return `${went} You stopped it: ${left} not asked. What it had gathered by then is below.`;
    default:
      return went;
  }
}

/** A walk that is going, in a line. */
export function progressLine(progress: WalkProgress | null): string {
  if (!progress) return 'Asking for the first page.';
  const whose = progress.side === 'base' ? 'the base' : 'the site';
  return `Going through ${whose}: ${many(progress.read, 'address', 'addresses')} read, ${progress.known} more known.`;
}

/** The comparison with the base in one line: what it came to, or why there is none. */
export function indexBaseLine(result: IndexResult): string {
  const { base } = result;
  const fresh = result.findings.filter((one) => one.against === 'new').length;
  const before = result.findings.filter((one) => one.against === 'before').length;
  switch (base.state) {
    case 'none':
      return 'No base is known to compare with, so the findings are shown as they are. Start the base of the service in Run, or give its address in SEO in the Preview.';
    case 'compared': {
      const counted = [
        many(fresh, 'new finding', 'new findings'),
        `${result.fixed.length} fixed`,
        `${before} as before`,
      ];
      return `Against the same walk through the base at ${base.address} (${many(base.pages, 'address', 'addresses')}): ${counted.join(', ')}.${base.note ? ` ${base.note}` : ''}`;
    }
    default:
      return base.note ?? `The base at ${base.address} could not be compared with.`;
  }
}

/** What robots.txt is, in a line. */
export function robotsLine(robots: RobotsFile): string {
  switch (robots.standing) {
    case 'unreachable':
      return robots.status
        ? `/robots.txt answers ${robots.status}. Robots take the whole site for closed until it answers.`
        : `/robots.txt gives no answer. ${robots.note ?? ''}`.trim();
    case 'missing':
      return robots.note
        ? `/robots.txt: ${robots.note}`
        : `The site has no /robots.txt${robots.status ? ` (it answers ${robots.status})` : ''}, so nothing is closed to any robot.`;
    default:
      return robots.file
        ? `/robots.txt, which is the file ${robots.file} of this task:`
        : '/robots.txt, as the server sends it:';
  }
}

/** What robots.txt closes to one robot, in a line. */
export function closedLine(one: RobotsFor): string {
  const who = one.robot === '*' ? 'Every other robot' : one.robot;
  const by =
    one.goesBy === 'own' || one.robot === '*' ? '' : one.goesBy === '*' ? ' (it goes by the lines for all robots)' : '';
  if (one.goesBy === null) return `${who}: nothing is closed; no line of the file is for it.`;
  if (one.whole) return `${who}: the whole site is closed${by}.`;
  if (one.patterns.length === 0) return `${who}: nothing is closed${by}.`;
  return `${who}: closed are ${one.patterns.join(', ')}${by}.`;
}

/** The sitemaps in a line each. */
export function sitemapLine(file: SitemapFile): string {
  const from = file.from === 'guess' ? 'found at its usual address' : `named by ${file.from}`;
  if (file.broken) return `${file.path} (${from}) cannot be read.`;
  if (file.status === null) return `${file.path} (${from}) was not asked or gave no answer.`;
  if (file.status !== 200) return `${file.path} (${from}) answers ${file.status}.`;
  return file.kind === 'index'
    ? `${file.path} (${from}) is an index of ${many(file.count, 'sitemap', 'sitemaps')}.`
    : `${file.path} (${from}) lists ${many(file.count, 'address', 'addresses')}.`;
}

/** What an address answered, as the table says it: "200", "301 → /tea", "no answer". */
export function rowAnswer(row: IndexRow): string {
  if (row.silent !== null || row.status === 0) return 'no answer';
  return row.to ? `${row.status} → ${row.to}` : String(row.status);
}

/** The canonical address of a row, as the table says it. */
export function rowCanonical(row: IndexRow): string {
  if (!row.isPage) return '';
  if (!row.canonical) return 'none named';
  return row.canonicalOwn ? 'itself' : row.canonical;
}

/** Whether robots.txt closes a row, as the table says it. */
export function rowClosed(row: IndexRow): string {
  if (row.closed.length === 0) return 'open';
  if (row.closed.length === 3) return 'closed to all';
  return `closed to ${row.closed.map((robot) => (robot === '*' ? 'the others' : robot)).join(' and ')}`;
}

/** The findings in the order they are read: what the task brought first. */
export type IndexGroup = { name: string; said: string | null; findings: SeoFinding[]; before: boolean };

export function indexGroups(result: IndexResult): IndexGroup[] {
  if (result.base.state !== 'compared') {
    return result.findings.length > 0
      ? [{ name: 'Findings', said: null, findings: result.findings, before: false }]
      : [];
  }
  const of = (against: SeoFinding['against']) => result.findings.filter((one) => one.against === against);
  const groups: IndexGroup[] = [
    { name: 'New with this task', said: null, findings: of('new'), before: false },
    { name: 'As before', said: 'The base has these too.', findings: of('before'), before: true },
  ];
  return groups.filter((group) => group.findings.length > 0);
}

/** One finding as a line for the agent. */
function findingForAgent(finding: SeoFinding, cwd: string): string {
  const where = finding.place ? ` Where: ${placeOf(finding.place, cwd).label}.` : '';
  return `- [${finding.level}] ${finding.text.replace(/`/g, '')}${where}`;
}

/** What the walk found, for the agent: what goes along with the next message. */
export function indexForAgent(result: IndexResult, cwd: string): { title: string; text: string } {
  const lines = [
    `The site of this task at ${result.site} was gone through the way a search robot goes: ${many(result.pages.length, 'address', 'addresses')}.`,
    walkLine(result),
  ];
  if (result.takenForOwn) {
    lines.push(`The sitemap names its addresses at ${result.takenForOwn}; they were asked on this service.`);
  }
  const groups = indexGroups(result);
  if (groups.length === 0) lines.push('', 'Nothing was found wrong with it.');
  const say = (group: IndexGroup) =>
    lines.push('', `${group.name}:`, ...group.findings.map((one) => findingForAgent(one, cwd)));
  groups.filter((group) => !group.before).forEach(say);
  if (result.fixed.length > 0) {
    lines.push('', 'Fixed by this task (the base has them, the task has not):');
    lines.push(...result.fixed.map((one) => `- ${one.text.replace(/`/g, '')}`));
  }
  groups.filter((group) => group.before).forEach(say);
  if (result.base.state !== 'none') lines.push('', indexBaseLine(result));
  return {
    title: `Indexing of ${result.site}: ${many(result.findings.length, 'finding', 'findings')}`,
    text: lines.join('\n'),
  };
}

/** A task for an agent, made of what the walk found: every line of it is a finding. */
export function taskFromIndexing(result: IndexResult, cwd: string): { title: string; text: string } {
  // What the task did comes first; without a base, everything.
  const fresh = result.findings.filter((one) => one.against === 'new');
  const findings = fresh.length > 0 ? fresh : result.findings;
  const errors = findings.filter((one) => one.level === 'error').length;
  const lines = [
    `A walk through the site at ${result.site}, the way a search robot goes, found ${many(findings.length, 'thing', 'things')} to fix${errors > 0 ? `, ${many(errors, 'error', 'errors')} among them` : ''}.`,
    '',
    'Everything below was read off the answers of the site, not guessed.',
    '',
    ...findings.map((one) => findingForAgent(one, cwd)),
    '',
    'Done when:',
    // The line the editor checks itself. What the task alone brought is held to "nothing new": the
    // base has findings of its own that this task is not about.
    `- ${lineOf({ kind: 'indexing', ...noneOf(findings, fresh.length > 0 ? 'new' : 'any') })}`,
    '- the pages look and work as they did',
    '',
    CHECKED_BY_EDITOR,
  ];
  return {
    title: `Fix what keeps search robots from indexing the site: ${many(findings.length, 'finding', 'findings')}`,
    text: lines.join('\n'),
  };
}
