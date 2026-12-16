/**
 * The plain logic of the block "AI search" in Checks: reading what the core
 * found about the crawlers of AI companies, the site's llms.txt and one page,
 * and putting it into words for the user, for the agent and for a new task.
 * Nothing here touches the screen or the core, so all of it is tested as is.
 */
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
const lineForAgent = (line: AiLine) =>
  `- [${LEVEL_WORD[line.level]}] ${plain(line.text)}${line.against === 'new' ? ' (new with this task)' : ''}`;

/** What the look found, for the agent: what goes along with the next message. */
export function aiForAgent(result: AiResult): { title: string; text: string } {
  const lines = [
    `How an AI search stands to the site of this task at ${result.site}, and to its page ${result.path}. Read off robots.txt, the answers of the server and the HTML of the page; no model was asked.`,
    '',
    'The crawlers of AI companies (what robots.txt tells each, and what the server answered under its name):',
  ];
  for (const group of crawlerGroups(result)) {
    lines.push(`${group.purpose.name}:`);
    for (const crawler of group.crawlers) {
      const fresh = crawler.against === 'new' ? ` (new with this task; on the base: ${plain(crawler.was ?? '')})` : '';
      lines.push(`- [${LEVEL_WORD[crawler.level]}] ${crawler.token} (${crawler.by}): ${plain(crawler.text)}${fresh}`);
    }
  }
  lines.push('', 'llms.txt:', ...result.files.map((file) => `- ${llmsLine(file)}`), ...result.llms.map(lineForAgent));
  for (const group of pageGroups(result)) {
    lines.push('', `${group.name} (${result.path}):`, ...group.lines.map(lineForAgent));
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
export function taskFromAi(result: AiResult): { title: string; text: string } {
  const crawlers = result.crawlers.filter((one) => one.level === 'error' || one.level === 'warning');
  const lines = [...result.llms, ...result.page].filter((one) => one.level === 'error' || one.level === 'warning');
  const all = crawlers.length + lines.length;
  const text = [
    `An AI search has ${many(all, 'thing', 'things')} in its way on the site at ${result.site} and its page ${result.path}.`,
    '',
    'Everything below was read off robots.txt, the answers of the server and the HTML of the page, not guessed.',
    '',
    ...crawlers.map((one) => `- [${LEVEL_WORD[one.level]}] ${one.token}: ${plain(one.text)}`),
    ...lines.map((line) => `- [${LEVEL_WORD[line.level]}] ${plain(line.text)} Why it matters: ${line.why}`),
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
