/**
 * The plain logic of the block "AI search" in Checks: reading what the core
 * found about the crawlers of AI companies, the site's llms.txt and one page,
 * and putting it into words for the user, for the agent and for a new task.
 * Nothing here touches the screen or the core, so all of it is tested as is.
 */
import { canOpen, sourcePath } from './preview';
import type { SeoPlace } from './seo';
import { CHECKED_BY_EDITOR, lineOf, noneOf } from './sitelines';

/** How a line stands: something in the way, something worth fixing, something worth knowing, or as it should be. */
export type AiLevel = 'error' | 'warning' | 'note' | 'good';

/** One line: how something stands, and why that matters to an AI search. */
export type AiLine = {
  /** Which rule it is, such as "quote.h1". */
  kind: string;
  level: AiLevel;
  /** Names the core put in code marks are shown as code. */
  text: string;
  why: string;
  subject: string;
  /** Whether the base has it too, once the two were compared. */
  against: 'new' | 'before' | null;
  /** Where in the task's code the thing it is about was written, when that is known exactly. */
  place: SeoPlace | null;
};

/** What a line says of one passage of the page: the label it is shown with, and how far it reaches. */
export type AiNote = {
  /** The kind of the line it comes from, such as "quote.paragraphs". */
  kind: string;
  level: AiLevel;
  said: string;
  /** How many passages it is about, from this one on: a question and the answer under it are two. */
  span: number;
};

/** One passage of the page: a heading, a paragraph, an item of a list, a cell. */
export type AiPassage = {
  /** The element it stands in: "h2", "p", "li", "td". */
  tag: string;
  /** The level of the heading it is, when it is one. */
  level: number | null;
  text: string;
  words: number;
  /** Whether it stands around the content: in a nav, a header, a footer, an aside. */
  around: boolean;
  notes: AiNote[];
  place: SeoPlace | null;
};

/** A tag of the page's head, or a header of its answer, that tells AI systems something. */
export type AiTold = {
  kind: string;
  /** "meta", "header", or the crawler a tag of its own is for: the subject of the line it made. */
  subject: string;
  /** What it says, as written. */
  said: string;
  place: SeoPlace | null;
};

/** The text of the page, passage by passage. */
export type AiText = {
  /** As the server sends it: what a crawler that runs no scripts reads. */
  sent: AiPassage[];
  /** As it stands after its scripts ran, when it was shown: what a reader sees. */
  shown: AiPassage[] | null;
  told: AiTold[];
  /** Whether a passage was left out or cut where the text grew too long. */
  cut: boolean;
  /** The words of the page as sent; the words a reader sees, and how many of them the HTML has. */
  words: number;
  seen: number | null;
  inHtml: number | null;
};

/** What the server answered a crawler at one address, set against what it answers a browser. */
export type AiDoor = {
  path: string;
  status: number | null;
  verdict: 'same' | 'refused' | 'challenge' | 'different' | 'silent';
  said: string;
};

/** One crawler: what robots.txt tells it and what the server answers it. */
export type AiCrawler = {
  /** The name it looks for itself under in robots.txt. */
  token: string;
  by: string;
  purpose: 'training' | 'search' | 'user';
  what: string;
  goesBy: 'own' | '*' | null;
  /** Whether robots.txt closes the whole site to it. */
  whole: boolean;
  patterns: string[];
  /** How many routes its rules were held against, and how many of them it is kept from. */
  routes: number;
  closedCount: number;
  closedRoutes: string[];
  doors: AiDoor[];
  /** Who fetches for it, when it asks for nothing under its own name. */
  fetchedBy: string | null;
  level: AiLevel;
  text: string;
  against: 'new' | 'before' | null;
  /** How it stood on the base, when otherwise. */
  was: string | null;
  /** The line of robots.txt that keeps it out, when robots.txt is a file of the task. */
  place: SeoPlace | null;
};

export type LlmsFile = {
  path: string;
  state: 'there' | 'absent' | 'notfile' | 'silent';
  status: number | null;
  bytes: number;
  title: string | null;
  summary: string | null;
  sections: { name: string; links: number }[];
  links: number;
  /** The file of the task that was sent as it, when it is one. */
  file: string | null;
};

export type AiBase = {
  state: 'none' | 'compared' | 'silent' | 'refused';
  address: string;
  note: string | null;
};

/** What one look at the site found. */
export type AiResult = {
  site: string;
  at: number;
  /** The page the lines are about, and the second address the crawlers were asked for. */
  path: string;
  second: string | null;
  /** Whether the page was handed over as it stands, to be set against the HTML. */
  shown: boolean;
  robots: { standing: 'read' | 'missing' | 'unreachable'; note: string | null };
  crawlers: AiCrawler[];
  /** How the page stands. */
  page: AiLine[];
  files: LlmsFile[];
  /** How llms.txt stands. */
  llms: AiLine[];
  /** The links of llms.txt on other sites that were not asked. */
  notAsked: number;
  /** What the base had and the task has not. */
  fixed: AiLine[];
  base: AiBase;
  /** The text of the page, passage by passage. `null` when the address is no page, or for a look of an older editor. */
  text: AiText | null;
};

/** What the core keeps for the look at a task's site. */
export type AiKept = {
  service: string;
  serviceFrom: 'here' | 'preview' | 'run' | null;
  base: string;
  /** Whether links to other sites may be asked. */
  outside: boolean;
  /** The page the lines are about. */
  path: string;
  /** How many crawlers the core knows. */
  crawlers: number;
  result: AiResult | null;
};

const text = (value: unknown, most = 4000) => (typeof value === 'string' ? value.slice(0, most) : '');
const textOrNull = (value: unknown, most = 4000) => (typeof value === 'string' && value ? value.slice(0, most) : null);
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : null);
const words = (value: unknown, most = 2048) =>
  list(value).flatMap((one) => (typeof one === 'string' ? [one.slice(0, most)] : []));

const LEVELS = ['error', 'warning', 'note', 'good'] as const;
const levelOf = (value: unknown): AiLevel => LEVELS.find((level) => level === value) ?? 'note';
const againstOf = (value: unknown) => (value === 'new' || value === 'before' ? value : null);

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

function readPassages(raw: unknown): AiPassage[] {
  return list(raw).flatMap((one) => {
    const data = record(one);
    if (!data || typeof data.text !== 'string') return [];
    const level = count(data.level);
    return [
      {
        tag: text(data.tag, 20) || 'div',
        level: level >= 1 && level <= 6 ? level : null,
        text: text(data.text, 4000),
        words: count(data.words),
        around: data.around === true,
        notes: list(data.notes).flatMap((note) => {
          const said = record(note);
          if (!said || !text(said.kind)) return [];
          return [
            {
              kind: text(said.kind, 60),
              level: levelOf(said.level),
              said: text(said.said, 200),
              span: Math.max(1, Math.min(2, count(said.span) || 1)),
            } satisfies AiNote,
          ];
        }),
        place: readPlace(data.place),
      } satisfies AiPassage,
    ];
  });
}

function readText(raw: unknown): AiText | null {
  const data = record(raw);
  if (!data || !Array.isArray(data.sent)) return null;
  const orNull = (value: unknown) => (typeof value === 'number' && value >= 0 ? value : null);
  return {
    sent: readPassages(data.sent),
    shown: Array.isArray(data.shown) ? readPassages(data.shown) : null,
    told: list(data.told).flatMap((one) => {
      const told = record(one);
      if (!told || !text(told.kind)) return [];
      return [
        {
          kind: text(told.kind, 60),
          subject: text(told.subject, 200),
          said: text(told.said, 400),
          place: readPlace(told.place),
        } satisfies AiTold,
      ];
    }),
    cut: data.cut === true,
    words: count(data.words),
    seen: orNull(data.seen),
    inHtml: orNull(data.inHtml),
  };
}

function readLines(raw: unknown): AiLine[] {
  return list(raw).flatMap((one) => {
    const data = record(one);
    if (!data || !text(data.kind) || !text(data.text)) return [];
    return [
      {
        kind: text(data.kind, 60),
        level: levelOf(data.level),
        text: text(data.text),
        why: text(data.why, 600),
        subject: text(data.subject, 2048),
        against: againstOf(data.against),
        place: readPlace(data.place),
      } satisfies AiLine,
    ];
  });
}

function readCrawlers(raw: unknown): AiCrawler[] {
  const verdicts = ['same', 'refused', 'challenge', 'different', 'silent'] as const;
  return list(raw).flatMap((one) => {
    const data = record(one);
    if (!data || !text(data.token)) return [];
    return [
      {
        token: text(data.token, 80),
        by: text(data.by, 80),
        purpose: data.purpose === 'search' || data.purpose === 'user' ? data.purpose : 'training',
        what: text(data.what, 400),
        goesBy: data.goesBy === 'own' || data.goesBy === '*' ? data.goesBy : null,
        whole: data.whole === true,
        patterns: words(data.patterns),
        routes: count(data.routes),
        closedCount: count(data.closedCount),
        closedRoutes: words(data.closedRoutes),
        doors: list(data.doors).flatMap((door) => {
          const said = record(door);
          if (!said || !text(said.path)) return [];
          return [
            {
              path: text(said.path, 2048),
              status: typeof said.status === 'number' ? said.status : null,
              verdict: verdicts.find((verdict) => verdict === said.verdict) ?? 'same',
              said: text(said.said, 600),
            } satisfies AiDoor,
          ];
        }),
        fetchedBy: textOrNull(data.fetchedBy, 80),
        level: levelOf(data.level),
        text: text(data.text),
        against: againstOf(data.against),
        was: textOrNull(data.was),
        place: readPlace(data.place),
      } satisfies AiCrawler,
    ];
  });
}

/** Makes what the core found into something that can be shown. `null` when it is not a look at a site. */
export function readAiSearch(raw: unknown): AiResult | null {
  const data = record(raw);
  if (!data || !text(data.site) || !Array.isArray(data.crawlers)) return null;
  const robots = record(data.robots) ?? {};
  const base = record(data.base) ?? {};
  const states = ['compared', 'silent', 'refused'] as const;
  const fileStates = ['there', 'notfile', 'silent'] as const;
  return {
    site: text(data.site, 300),
    at: count(data.at),
    path: text(data.path, 2048) || '/',
    second: textOrNull(data.second, 2048),
    shown: data.shown === true,
    robots: {
      standing: robots.standing === 'read' || robots.standing === 'unreachable' ? robots.standing : 'missing',
      note: textOrNull(robots.note),
    },
    crawlers: readCrawlers(data.crawlers),
    page: readLines(data.page),
    files: list(data.files).flatMap((one) => {
      const file = record(one);
      if (!file || !text(file.path)) return [];
      return [
        {
          path: text(file.path, 60),
          state: fileStates.find((state) => state === file.state) ?? 'absent',
          status: typeof file.status === 'number' ? file.status : null,
          bytes: count(file.bytes),
          title: textOrNull(file.title, 300),
          summary: textOrNull(file.summary, 1000),
          sections: list(file.sections).flatMap((section) => {
            const said = record(section);
            return said ? [{ name: text(said.name, 200), links: count(said.links) }] : [];
          }),
          links: count(file.links),
          file: textOrNull(file.file, 600),
        } satisfies LlmsFile,
      ];
    }),
    llms: readLines(data.llms),
    notAsked: count(data.notAsked),
    fixed: readLines(data.fixed),
    base: {
      state: states.find((state) => state === base.state) ?? 'none',
      address: text(base.address, 300),
      note: textOrNull(base.note),
    },
    text: readText(data.text),
  };
}

/** Reads what `aisearch.get` says. */
export function readAiKept(raw: unknown): AiKept {
  const data = record(raw) ?? {};
  const from = ['here', 'preview', 'run'] as const;
  return {
    service: text(data.service, 300),
    serviceFrom: from.find((one) => one === data.serviceFrom) ?? null,
    base: text(data.base, 300),
    outside: data.outside === true,
    path: text(data.path, 2048) || '/',
    crawlers: count(data.crawlers),
    result: readAiSearch(data.result),
  };
}

const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

/** What a crawler is for, in the words the table groups by. */
export const PURPOSES: { id: AiCrawler['purpose']; name: string; said: string }[] = [
  {
    id: 'search',
    name: 'AI search',
    said: 'They build the index an AI search answers from. A site they cannot read is not in those answers.',
  },
  {
    id: 'user',
    name: 'Acting for a person',
    said: 'They fetch a page at the moment somebody asks an assistant about it.',
  },
  {
    id: 'training',
    name: 'Training',
    said: 'They gather text that models are trained on. Closing them does not take the site out of AI search.',
  },
];

/** The crawlers under what they are for, in the order the table shows them. */
export function crawlerGroups(result: AiResult): { purpose: (typeof PURPOSES)[number]; crawlers: AiCrawler[] }[] {
  return PURPOSES.map((purpose) => ({
    purpose,
    crawlers: result.crawlers.filter((crawler) => crawler.purpose === purpose.id),
  })).filter((group) => group.crawlers.length > 0);
}

/** What robots.txt tells a crawler, as the table says it. */
export function crawlerRobots(crawler: AiCrawler): string {
  if (crawler.whole) return 'closed';
  if (crawler.closedCount > 0) return `closed for ${crawler.closedCount} of ${many(crawler.routes, 'route', 'routes')}`;
  return 'let in';
}

/** What the server answered a crawler, as the table says it. */
export function crawlerDoors(crawler: AiCrawler): string {
  if (crawler.doors.length === 0) {
    return crawler.fetchedBy ? `asks for nothing itself (${crawler.fetchedBy} fetches)` : 'not asked';
  }
  return crawler.doors
    .map((door) => {
      const answer = door.status === null ? 'no answer' : String(door.status);
      const how = {
        same: '',
        refused: ', turned away',
        challenge: ', a page for robots',
        different: ', another page',
        silent: '',
      };
      return `${door.path}: ${answer}${how[door.verdict]}`;
    })
    .join('; ');
}

/** Every line of a result, the crawlers that stand out among them, for counting. */
function standingOut(result: AiResult): { level: AiLevel; against: AiLine['against'] }[] {
  return [...result.crawlers, ...result.page, ...result.llms].filter((one) => one.level !== 'good');
}

export function aiCounts(result: AiResult): { errors: number; warnings: number; fresh: number } {
  const all = standingOut(result);
  return {
    errors: all.filter((one) => one.level === 'error').length,
    warnings: all.filter((one) => one.level === 'warning').length,
    fresh: all.filter((one) => one.against === 'new').length,
  };
}

/** The line under "AI search" in the list on the left. */
export function aiNote(kept: AiKept | null, looking: boolean): string {
  if (looking) return 'looking';
  if (!kept) return 'reading';
  const result = kept.result;
  if (!result) return kept.service ? 'not looked at yet' : 'no service is known';
  const { errors, warnings, fresh } = aiCounts(result);
  if (errors + warnings === 0) return 'nothing in the way';
  const parts = [
    errors > 0 ? many(errors, 'error', 'errors') : '',
    warnings > 0 ? many(warnings, 'warning', 'warnings') : '',
  ];
  const said = parts.filter(Boolean).join(', ');
  return result.base.state === 'compared' ? `${said}, ${fresh} new with this task` : said;
}

/** The mark in front of "AI search". */
export function aiMark(kept: AiKept | null, looking: boolean): 'done' | 'bad' | 'busy' | 'open' {
  if (looking) return 'busy';
  if (!kept?.result) return 'open';
  return aiCounts(kept.result).errors > 0 ? 'bad' : 'done';
}

/** "AI search of localhost:3000 and its page /tea: 1 error, 4 warnings". */
export function aiHeadline(result: AiResult): string {
  const { errors, warnings } = aiCounts(result);
  const what = `${result.site} and its page ${result.path}`;
  if (errors + warnings === 0) return `${what}: nothing in the way of an AI search`;
  const parts = [
    errors > 0 ? many(errors, 'error', 'errors') : '',
    warnings > 0 ? many(warnings, 'warning', 'warnings') : '',
  ];
  return `${what}: ${parts.filter(Boolean).join(', ')}`;
}

/** The comparison with the base in one line. */
export function aiBaseLine(result: AiResult): string {
  const { base } = result;
  switch (base.state) {
    case 'none':
      return 'No base is known to compare with, so everything is shown as it is. Start the base of the service in Run, or give its address in SEO in the Preview.';
    case 'compared': {
      const { fresh } = aiCounts(result);
      return `Against the base at ${base.address}: ${fresh} new with this task, ${result.fixed.length} fixed. The page of the base was read as its server sends it.`;
    }
    default:
      return base.note ?? `The base at ${base.address} could not be compared with.`;
  }
}

/** How llms.txt and llms-full.txt stand, in a line each. */
export function llmsLine(file: LlmsFile): string {
  switch (file.state) {
    case 'there': {
      const size = `${Math.max(1, Math.round(file.bytes / 1024))} KB`;
      const from = file.file ? `, the file ${file.file} of this task` : '';
      if (file.path !== '/llms.txt') return `${file.path} is there (${size}${from}).`;
      const name = file.title ? `“${file.title}”` : 'no title';
      return `${file.path} is there (${size}${from}): ${name}, ${many(file.sections.length, 'section', 'sections')}, ${many(file.links, 'link', 'links')}.`;
    }
    case 'notfile':
      return `${file.path} answers with a page of HTML, not with the file.`;
    case 'silent':
      return `${file.path} gave no answer.`;
    default:
      return `${file.path} is not there${file.status ? ` (it answers ${file.status})` : ''}.`;
  }
}

/** The lines of a page under what they are about. */
export function pageGroups(result: AiResult): { name: string; lines: AiLine[] }[] {
  const of = (start: string) => result.page.filter((line) => line.kind.startsWith(start));
  const groups = [
    { name: 'What the page tells AI systems, and its text without JavaScript', lines: of('ai.') },
    { name: 'How quotable the page is', lines: of('quote.') },
  ];
  return groups.filter((group) => group.lines.length > 0);
}

const LEVEL_WORD: Record<AiLevel, string> = { error: 'error', warning: 'warning', note: 'note', good: 'ok' };
const plain = (said: string) => said.replace(/`/g, '');

/** A place as the agent is told it: "src/Faq.tsx:22". */
export function placeLabel(place: SeoPlace, cwd: string): string {
  const path = sourcePath(place.file, cwd);
  return place.line ? `${path}:${place.line}` : path;
}

/** A place as its button names it, by the file's own name: "Faq.tsx:22". */
export function placeShort(place: SeoPlace, cwd: string): string {
  const name = sourcePath(place.file, cwd).split('/').pop() ?? place.file;
  return place.line ? `${name}:${place.line}` : name;
}

/** Whether the editor can open a place: it is in the task's folder. */
export const placeOpens = (place: SeoPlace, cwd: string) => canOpen(sourcePath(place.file, cwd));

const where = (place: SeoPlace | null, cwd: string) => (place ? ` (in ${placeLabel(place, cwd)})` : '');
const lineForAgent = (line: AiLine, cwd: string) =>
  `- [${LEVEL_WORD[line.level]}] ${plain(line.text)}${where(line.place, cwd)}${line.against === 'new' ? ' (new with this task)' : ''}`;

/** What the look found, for the agent: what goes along with the next message. */
export function aiForAgent(result: AiResult, cwd = ''): { title: string; text: string } {
  const lines = [
    `How an AI search stands to the site of this task at ${result.site}, and to its page ${result.path}. Read off robots.txt, the answers of the server and the HTML of the page; no model was asked.`,
    '',
    'The crawlers of AI companies (what robots.txt tells each, and what the server answered under its name):',
  ];
  for (const group of crawlerGroups(result)) {
    lines.push(`${group.purpose.name}:`);
    for (const crawler of group.crawlers) {
      const fresh = crawler.against === 'new' ? ` (new with this task; on the base: ${plain(crawler.was ?? '')})` : '';
      lines.push(
        `- [${LEVEL_WORD[crawler.level]}] ${crawler.token} (${crawler.by}): ${plain(crawler.text)}${where(crawler.place, cwd)}${fresh}`,
      );
    }
  }
  const said = (line: AiLine) => lineForAgent(line, cwd);
  lines.push('', 'llms.txt:', ...result.files.map((file) => `- ${llmsLine(file)}`), ...result.llms.map(said));
  for (const group of pageGroups(result)) {
    lines.push('', `${group.name} (${result.path}):`, ...group.lines.map(said));
  }
  if (result.fixed.length > 0) {
    lines.push('', 'Better with this task than on the base:', ...result.fixed.map((line) => `- ${plain(line.text)}`));
  }
  if (result.base.state !== 'none') lines.push('', aiBaseLine(result));
  const { errors, warnings } = aiCounts(result);
  return {
    title: `AI search of ${result.site}: ${many(errors, 'error', 'errors')}, ${many(warnings, 'warning', 'warnings')}`,
    text: lines.join('\n'),
  };
}

/** A task for an agent, made of what stands in the way: the errors and the warnings, each a line. */
export function taskFromAi(result: AiResult, cwd = ''): { title: string; text: string } {
  const crawlers = result.crawlers.filter((one) => one.level === 'error' || one.level === 'warning');
  const lines = [...result.llms, ...result.page].filter((one) => one.level === 'error' || one.level === 'warning');
  const all = crawlers.length + lines.length;
  const text = [
    `An AI search has ${many(all, 'thing', 'things')} in its way on the site at ${result.site} and its page ${result.path}.`,
    '',
    'Everything below was read off robots.txt, the answers of the server and the HTML of the page, not guessed.',
    '',
    ...crawlers.map((one) => `- [${LEVEL_WORD[one.level]}] ${one.token}: ${plain(one.text)}${where(one.place, cwd)}`),
    ...lines.map(
      (line) =>
        `- [${LEVEL_WORD[line.level]}] ${plain(line.text)}${where(line.place, cwd)} Why it matters: ${line.why}`,
    ),
    '',
    'Done when:',
    `- ${lineOf({ kind: 'geo', path: result.path, ...noneOf([...crawlers, ...lines], 'any') })}`,
    '- the pages look and work as they did',
    '',
    CHECKED_BY_EDITOR,
  ];
  return {
    title: `Make the site readable and quotable for AI search: ${many(all, 'finding', 'findings')}`,
    text: text.join('\n'),
  };
}

/** What is said before a message that asks a model is sent: who answers, and what it costs. */
export function modelNote(agent: string): string {
  return `Nothing has been sent yet. Sending puts this before ${agent} as a message of this task, so it spends ${agent}'s tokens like any other message. What it will cost cannot be known before the answer; the head of the conversation shows what the task has cost so far.`;
}

/** The errors and the warnings, crawlers and lines, each once: what "fix all" fixes. */
function inTheWay(result: AiResult): { crawlers: AiCrawler[]; lines: AiLine[] } {
  const stands = (one: { level: AiLevel }) => one.level === 'error' || one.level === 'warning';
  return { crawlers: result.crawlers.filter(stands), lines: [...result.llms, ...result.page].filter(stands) };
}

/** How many things "Ask agent to fix all" asks to be fixed. */
export const fixCount = (result: AiResult) => {
  const { crawlers, lines } = inTheWay(result);
  return crawlers.length + lines.length;
};

/** The message that asks the task's agent to fix what stands in the way, sent as it is. */
export function aiFixPrompt(result: AiResult, cwd = ''): string {
  const { crawlers, lines } = inTheWay(result);
  return [
    `Fix what stands in the way of an AI search on the site of this task at ${result.site} and its page ${result.path}. Each line below was read off robots.txt, the answers of the server and the HTML of the page, not guessed:`,
    '',
    ...crawlers.map((one) => `- [${LEVEL_WORD[one.level]}] ${one.token}: ${plain(one.text)}${where(one.place, cwd)}`),
    ...lines.map(
      (line) =>
        `- [${LEVEL_WORD[line.level]}] ${plain(line.text)}${where(line.place, cwd)} Why it matters: ${line.why}`,
    ),
    '',
    'Change nothing else on the pages. Where a fix is not in the code (a firewall, the settings of a host), say what has to change and where.',
  ].join('\n');
}

/** Splits what a line says into its first sentence and the rest, without breaking inside code marks. */
export function splitSaid(said: string): [string, string] {
  let code = false;
  for (let at = 0; at < said.length - 2; at += 1) {
    const sign = said[at];
    if (sign === '`') code = !code;
    if (!code && sign === '.' && said[at + 1] === ' ' && /[A-Z0-9“`(]/.test(said[at + 2])) {
      return [said.slice(0, at + 1), said.slice(at + 2)];
    }
  }
  return [said, ''];
}

/** Whether a passage exists only after JavaScript. */
const isLate = (passage: AiPassage) => passage.notes.some((note) => note.kind === 'ai.text');

/**
 * Which passage of the page as sent each passage of the page as it stands is: the next one with the
 * same text and the same level, in order. `null` for one that exists only after JavaScript, and
 * for one the HTML has nowhere as it is.
 */
function align(sent: AiPassage[], shown: AiPassage[]): (number | null)[] {
  let from = 0;
  return shown.map((one) => {
    if (isLate(one)) return null;
    const at = sent.findIndex((other, index) => index >= from && other.level === one.level && other.text === one.text);
    if (at < 0) return null;
    from = at + 1;
    return at;
  });
}

/** A piece of the page as the block shows it: a passage, or what is built in the browser where a reader meets it. */
export type AiPiece =
  { kind: 'passage'; passage: AiPassage } | { kind: 'late'; passages: AiPassage[]; words: number; level: AiLevel };

const lateOf = (passages: AiPassage[]): AiPiece => ({
  kind: 'late',
  passages,
  words: passages.reduce((sum, one) => sum + one.words, 0),
  level: passages[0].notes.find((note) => note.kind === 'ai.text')?.level ?? 'warning',
});

/**
 * The page as a crawler gets it: the passages the server sends, and where a reader meets what
 * exists only after JavaScript, a piece that stands for it. It goes before the passage the reader
 * meets next that the HTML has too; after the last one, at the end.
 */
export function crawlerPieces(text: AiText): AiPiece[] {
  const passages = text.sent.map((passage): AiPiece => ({ kind: 'passage', passage }));
  if (!text.shown) return passages;
  const matched = align(text.sent, text.shown);
  const before = new Map<number, AiPassage[][]>();
  const atEnd: AiPassage[][] = [];
  let run: AiPassage[] = [];
  text.shown.forEach((one, index) => {
    if (isLate(one)) {
      run.push(one);
      return;
    }
    const at = matched[index];
    if (at !== null && run.length > 0) {
      before.set(at, [...(before.get(at) ?? []), run]);
      run = [];
    }
  });
  if (run.length > 0) atEnd.push(run);
  const pieces: AiPiece[] = [];
  passages.forEach((piece, index) => {
    for (const late of before.get(index) ?? []) pieces.push(lateOf(late));
    pieces.push(piece);
  });
  return [...pieces, ...atEnd.map(lateOf)];
}

/**
 * The page as a reader sees it, after its scripts ran: each passage the HTML has too keeps what
 * the lines say of it there.
 */
export function readerPieces(text: AiText): AiPiece[] {
  if (!text.shown) return [];
  const matched = align(text.sent, text.shown);
  return text.shown.map((passage, index) => {
    const at = matched[index];
    const notes = at === null ? passage.notes : [...text.sent[at].notes, ...passage.notes];
    return { kind: 'passage', passage: { ...passage, notes } };
  });
}

/** A line of the page that stands out, with the number its marks carry on the page. */
export type AiMark = { n: number; line: AiLine };

const marks = (passage: AiPassage, line: AiLine) =>
  passage.notes.some((note) => note.kind === line.kind && note.level === line.level);

/** Whether a piece of the page is what a line is about. */
export function pieceOf(piece: AiPiece, line: AiLine): boolean {
  return piece.kind === 'late' ? line.kind === 'ai.text' : marks(piece.passage, line);
}

/** The tag of the head a line was made of, when it was made of one. */
export const toldOf = (text: AiText | null, line: AiLine) =>
  text?.told.find((one) => one.kind === line.kind && one.subject === line.subject) ?? null;

/** Where on the page a line is about something: -1 for the head, the first piece it is about, or `null`. */
function placeOnPage(result: AiResult, pieces: AiPiece[], line: AiLine): number | null {
  if (toldOf(result.text, line)) return -1;
  const index = pieces.findIndex((piece) => pieceOf(piece, line));
  return index < 0 ? null : index;
}

/**
 * The lines of the page that stand out, numbered from the top of the page down: what the head
 * tells first, then by the first piece each is about, then the errors and warnings about nothing
 * on the page (a missing author, a page with no sections). A note about nothing on the page is
 * not marked: see `aiAsides`.
 */
export function aiMarks(result: AiResult): AiMark[] {
  const pieces = result.text ? crawlerPieces(result.text) : [];
  return result.page
    .map((line, index) => ({ line, index, at: placeOnPage(result, pieces, line) }))
    .filter(
      (one) =>
        one.line.level === 'error' || one.line.level === 'warning' || (one.line.level === 'note' && one.at !== null),
    )
    .sort((a, b) => (a.at ?? Number.POSITIVE_INFINITY) - (b.at ?? Number.POSITIVE_INFINITY) || a.index - b.index)
    .map((one, index) => ({ n: index + 1, line: one.line }));
}

/** The notes of the page about nothing on it: worth knowing, nothing to fix by themselves. */
export function aiAsides(result: AiResult): AiLine[] {
  const pieces = result.text ? crawlerPieces(result.text) : [];
  return result.page.filter((line) => line.level === 'note' && placeOnPage(result, pieces, line) === null);
}

/** The names of the rules of the page, as a rule that passes is shown. */
const RULE_NAMES: Record<string, string> = {
  'ai.told': 'Nothing asks AI to stay away',
  'ai.text': 'Its text is in the HTML',
  'quote.h1': 'One main heading',
  'quote.sections': 'Sections',
  'quote.answers': 'Short answers under questions',
  'quote.lists': 'Lists and tables',
  'quote.paragraphs': 'Paragraphs short enough to quote',
  'quote.author': 'Names its author',
  'quote.dates': 'Says when it was written',
  'quote.sources': 'Links to its sources',
  'quote.schema': 'Says what it is in schema.org',
  'quote.numbers': 'Numbers in its text',
};

/** The rules the page passes, by name, and how many rules it was gone through by. */
export function aiPassing(result: AiResult): { names: string[]; of: number } {
  const good = result.page.filter((line) => line.level === 'good');
  return { names: good.map((line) => RULE_NAMES[line.kind] ?? plain(splitSaid(line.text)[0])), of: result.page.length };
}

const joined = (names: string[]) =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** What stands in the way, said in one line from what was found: "Perplexity cannot fetch it, and 4 rules of quoting are not met". */
export function aiTitle(result: AiResult): string {
  const { errors, warnings } = aiCounts(result);
  if (errors + warnings === 0) return 'Nothing in the way of an AI search';
  const parts: string[] = [];
  const turnedAway = [...new Set(result.crawlers.filter((one) => one.level === 'error').map((one) => one.by))];
  if (turnedAway.length > 0) parts.push(`${joined(turnedAway)} cannot fetch it`);
  if (result.page.some((line) => line.kind === 'ai.page')) parts.push('the address is no page');
  const inHtml = result.page.find((line) => line.kind === 'ai.text');
  if (inHtml?.level === 'error') parts.push('a crawler gets little of its text');
  if (inHtml?.level === 'warning') parts.push('a crawler gets only part of its text');
  const rules = result.page.filter((line) => line.kind.startsWith('quote.') && line.level === 'warning').length;
  if (rules > 0) parts.push(rules === 1 ? 'one rule of quoting is not met' : `${rules} rules of quoting are not met`);
  const dead = result.llms.filter((line) => line.kind === 'llms.link').length;
  if (dead > 0) parts.push(dead === 1 ? 'llms.txt has a dead link' : `llms.txt has ${dead} dead links`);
  if (parts.length === 0) return aiHeadline(result).replace(`${result.site} and its page ${result.path}: `, '');
  // The gravest three; the counts under the title say the rest.
  const told = parts.slice(0, 3);
  const said = told.length === 1 ? told[0] : `${told.slice(0, -1).join(', ')}, and ${told[told.length - 1]}`;
  return said[0].toUpperCase() + said.slice(1);
}

/** The counts under the title: "2 errors · 3 warnings · 1 new with this task · 1 fixed · against localhost:5000". */
export function aiStanding(result: AiResult): string {
  const { errors, warnings, fresh } = aiCounts(result);
  const parts = [many(errors, 'error', 'errors'), many(warnings, 'warning', 'warnings')];
  if (result.base.state === 'compared') {
    parts.push(`${fresh} new with this task`, `${result.fixed.length} fixed`, `against ${result.base.address}`);
  } else if (result.base.state === 'none') {
    parts.push('no base to compare with');
  }
  return parts.join(' · ');
}

/** How a crawler that stands out was answered, in a few words: "PerplexityBot gets 403 at /". */
export function crawlerTrouble(crawler: AiCrawler): string {
  const door = crawler.doors.find((one) => ['refused', 'challenge', 'silent', 'different'].includes(one.verdict));
  if (!door) return `${crawler.token}: ${plain(splitSaid(crawler.text)[0])}`;
  switch (door.verdict) {
    case 'refused':
      return `${crawler.token} gets ${door.status} at ${door.path}`;
    case 'challenge':
      return `${crawler.token} is sent a page for robots at ${door.path}`;
    case 'silent':
      return `${crawler.token} gets no answer at ${door.path}`;
    default:
      return `${crawler.token} gets another page at ${door.path}`;
  }
}

/** Who gets the page: the crawlers in three heaps, and the ones that stand out. */
export function whoGets(result: AiResult): {
  read: AiCrawler[];
  closed: AiCrawler[];
  turnedAway: AiCrawler[];
  /** Errors first, then warnings: the crawlers let in and not answered as a browser is. */
  trouble: AiCrawler[];
} {
  const turnedAway = result.crawlers.filter((one) => one.level === 'error');
  const closed = result.crawlers.filter((one) => one.level !== 'error' && (one.whole || one.closedCount > 0));
  const read = result.crawlers.filter((one) => !turnedAway.includes(one) && !closed.includes(one));
  const trouble = [...turnedAway, ...result.crawlers.filter((one) => one.level === 'warning')];
  return { read, closed, turnedAway, trouble };
}

/** How llms.txt stands, in a few words: "1 error, 1 warning" or "as the format asks". */
export function llmsStanding(result: AiResult): { level: AiLevel; said: string; fresh: boolean } {
  const errors = result.llms.filter((line) => line.level === 'error').length;
  const warnings = result.llms.filter((line) => line.level === 'warning').length;
  const fresh = result.llms.some((line) => line.against === 'new');
  if (errors + warnings > 0) {
    const said = [
      errors > 0 ? many(errors, 'error', 'errors') : '',
      warnings > 0 ? many(warnings, 'warning', 'warnings') : '',
    ]
      .filter(Boolean)
      .join(', ');
    return { level: errors > 0 ? 'error' : 'warning', said, fresh };
  }
  const first = result.files.find((file) => file.path === '/llms.txt');
  if (first?.state === 'there') return { level: 'good', said: 'there, and as the format asks', fresh };
  return { level: 'note', said: 'not there', fresh };
}

/** What the bar over the page says of its words: "No script run · 281 of the 417 words a reader sees". */
export function pageWords(text: AiText | null, view: 'crawler' | 'reader'): string {
  const words = (n: number) => (n === 1 ? '1 word' : `${n} words`);
  if (!text) return 'No script run';
  if (view === 'reader') return `After its scripts ran · ${words(text.seen ?? 0)}`;
  if (text.seen === null || text.inHtml === null) return `No script run · ${words(text.words)}`;
  return `No script run · ${text.inHtml} of ${words(text.seen)}`;
}
