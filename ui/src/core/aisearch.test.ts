import { describe, expect, it } from 'vitest';
import {
  aiBaseLine,
  aiCounts,
  aiForAgent,
  aiHeadline,
  aiMark,
  aiNote,
  crawlerDoors,
  crawlerGroups,
  crawlerRobots,
  llmsLine,
  modelNote,
  pageGroups,
  readAiKept,
  readAiSearch,
  taskFromAi,
  type AiResult,
} from './aisearch';

const crawler = (change: Record<string, unknown>) => ({
  token: 'ClaudeBot',
  by: 'Anthropic',
  purpose: 'training',
  what: 'Gathers text that models are trained on.',
  goesBy: '*',
  whole: false,
  patterns: [],
  routes: 12,
  closedCount: 0,
  closedRoutes: [],
  doors: [
    { path: '/', status: 200, verdict: 'same', said: '' },
    { path: '/tea', status: 200, verdict: 'same', said: '' },
  ],
  fetchedBy: null,
  level: 'good',
  text: 'Let in by `/robots.txt`, and the server answers it as it answers a browser.',
  against: null,
  was: null,
  ...change,
});

const line = (kind: string, level: string, text: string, against: string | null = null) => ({
  kind,
  level,
  text,
  why: 'It matters.',
  subject: '',
  against,
});

/** What the core found: one crawler turned away, one closed by the task, a dead link in llms.txt, and a page. */
const found = () => ({
  site: 'localhost:3000',
  at: 1_800_000_000_000,
  path: '/tea',
  second: '/tea',
  shown: true,
  robots: { standing: 'read', note: null },
  crawlers: [
    crawler({}),
    crawler({
      token: 'PerplexityBot',
      by: 'Perplexity',
      purpose: 'search',
      doors: [
        { path: '/', status: 403, verdict: 'refused', said: 'answers 403 where a browser gets 200' },
        { path: '/tea', status: null, verdict: 'silent', said: 'gives no answer' },
      ],
      level: 'error',
      text: '`/robots.txt` lets it in, and at `/` it answers 403 where a browser gets 200.',
      against: 'before',
    }),
    crawler({
      token: 'GPTBot',
      by: 'OpenAI',
      goesBy: 'own',
      whole: true,
      patterns: ['/'],
      closedCount: 12,
      level: 'note',
      text: 'Closed: `/robots.txt` keeps it from the whole site, in the lines that name it.',
      against: 'new',
      was: 'Let in by `/robots.txt`, and the server answers it as it answers a browser.',
    }),
    crawler({ token: 'ChatGPT-User', by: 'OpenAI', purpose: 'user', closedCount: 3 }),
    crawler({ token: 'Google-Extended', by: 'Google', doors: [], fetchedBy: 'Googlebot' }),
  ],
  page: [
    line('ai.told', 'good', 'Nothing in the page or in its headers asks AI systems to stay away from it.'),
    line('ai.text', 'error', '12% of the text a reader sees is in the HTML the server sends (4 of 33 words).'),
    line('quote.h1', 'good', 'The page has one main heading: “Green tea”.'),
    line('quote.author', 'warning', 'The page does not say who wrote it, in the markup or in the text.', 'new'),
  ],
  files: [
    {
      path: '/llms.txt',
      state: 'there',
      status: 200,
      bytes: 2300,
      title: 'Tea shop',
      summary: 'Loose leaf tea.',
      sections: [{ name: 'Pages', links: 2, line: 5 }],
      links: 2,
      file: 'public/llms.txt',
    },
    {
      path: '/llms-full.txt',
      state: 'absent',
      status: 404,
      bytes: 0,
      title: null,
      summary: null,
      sections: [],
      links: 0,
      file: null,
    },
  ],
  llms: [line('llms.link', 'error', '`/llms.txt`, line 8: the link to `/lost.md` answers 404.', 'before')],
  notAsked: 1,
  outside: false,
  fixed: [line('quote.sections', 'warning', 'The page has 400 words and no heading under the main one.')],
  counts: { errors: 3, warnings: 1, new: 2, fixed: 1 },
  base: { state: 'compared', address: 'localhost:4000', from: 'here' },
});

const read = (change: Record<string, unknown> = {}): AiResult => readAiSearch({ ...found(), ...change })!;

describe('what the core found for an AI search', () => {
  it('is read into something that can be shown, and what is no look at a site is refused', () => {
    const result = read();
    expect(result.crawlers.map((one) => [one.token, one.purpose, one.level])).toEqual([
      ['ClaudeBot', 'training', 'good'],
      ['PerplexityBot', 'search', 'error'],
      ['GPTBot', 'training', 'note'],
      ['ChatGPT-User', 'user', 'good'],
      ['Google-Extended', 'training', 'good'],
    ]);
    expect(result.crawlers[1]!.doors[1]).toEqual({
      path: '/tea',
      status: null,
      verdict: 'silent',
      said: 'gives no answer',
    });
    expect(result.files[0]!.sections).toEqual([{ name: 'Pages', links: 2 }]);
    expect(result.page[3]).toMatchObject({
      kind: 'quote.author',
      level: 'warning',
      against: 'new',
      why: 'It matters.',
    });
    expect(result.base).toEqual({ state: 'compared', address: 'localhost:4000', note: null });
    expect(readAiSearch(null)).toBeNull();
    expect(readAiSearch({ site: 'localhost:3000' })).toBeNull();
    // A level or a purpose the interface does not know is shown as the mildest, not as an error.
    const odd = read({
      crawlers: [crawler({ purpose: 'spying', level: 'fatal' })],
      page: [line('x', 'fatal', 'Text')],
    });
    expect([odd.crawlers[0]!.purpose, odd.crawlers[0]!.level, odd.page[0]!.level]).toEqual([
      'training',
      'note',
      'note',
    ]);
  });

  it('is read with what is kept for the look: the service, the page, how many crawlers are known', () => {
    const kept = readAiKept({
      service: 'localhost:3000',
      serviceFrom: 'run',
      base: '',
      outside: true,
      path: '/tea',
      crawlers: 14,
      result: found(),
    });
    expect(kept).toMatchObject({
      service: 'localhost:3000',
      serviceFrom: 'run',
      outside: true,
      path: '/tea',
      crawlers: 14,
    });
    expect(kept.result?.path).toBe('/tea');
    expect(readAiKept({})).toMatchObject({ service: '', serviceFrom: null, path: '/', crawlers: 0, result: null });
  });
});

describe('the words of the block "AI search"', () => {
  it('counts what stands in the way, for the headline and for the line in the list of checks', () => {
    const result = read();
    expect(aiCounts(result)).toEqual({ errors: 3, warnings: 1, fresh: 2 });
    expect(aiHeadline(result)).toBe('localhost:3000 and its page /tea: 3 errors, 1 warning');
    const clean = read({ crawlers: [crawler({})], page: [], llms: [] });
    expect(aiHeadline(clean)).toBe('localhost:3000 and its page /tea: nothing in the way of an AI search');

    const kept = (change: Record<string, unknown>) =>
      readAiKept({ service: 'localhost:3000', result: found(), ...change });
    expect(aiNote(null, false)).toBe('reading');
    expect(aiNote(kept({}), true)).toBe('looking');
    expect(aiNote(kept({ result: null, service: '' }), false)).toBe('no service is known');
    expect(aiNote(kept({ result: null }), false)).toBe('not looked at yet');
    expect(aiNote(kept({}), false)).toBe('3 errors, 1 warning, 2 new with this task');
    expect(aiNote(kept({ result: { ...found(), base: { state: 'none' } } }), false)).toBe('3 errors, 1 warning');
    expect(aiNote(kept({ result: { ...found(), crawlers: [], page: [], llms: [] } }), false)).toBe(
      'nothing in the way',
    );
    expect([aiMark(null, false), aiMark(kept({}), true), aiMark(kept({}), false)]).toEqual(['open', 'busy', 'bad']);
    expect(aiMark(kept({ result: { ...found(), crawlers: [], page: [], llms: [] } }), false)).toBe('done');
  });

  it('puts the crawlers under what they are for, the ones of AI search first', () => {
    const groups = crawlerGroups(read());
    expect(groups.map((group) => [group.purpose.name, group.crawlers.map((one) => one.token)])).toEqual([
      ['AI search', ['PerplexityBot']],
      ['Acting for a person', ['ChatGPT-User']],
      ['Training', ['ClaudeBot', 'GPTBot', 'Google-Extended']],
    ]);
    expect(groups.every((group) => group.purpose.said.length > 0)).toBe(true);
    expect(crawlerGroups(read({ crawlers: [] }))).toEqual([]);
  });

  it('says a row of the table in the words of its columns', () => {
    const [claude, perplexity, gpt, chat, extended] = read().crawlers;
    expect([claude, gpt, chat].map((one) => crawlerRobots(one!))).toEqual([
      'let in',
      'closed',
      'closed for 3 of 12 routes',
    ]);
    expect(crawlerDoors(claude!)).toBe('/: 200; /tea: 200');
    expect(crawlerDoors(perplexity!)).toBe('/: 403, turned away; /tea: no answer');
    expect(crawlerDoors(extended!)).toBe('asks for nothing itself (Googlebot fetches)');
    expect(crawlerDoors({ ...claude!, doors: [{ path: '/', status: 200, verdict: 'challenge', said: '' }] })).toBe(
      '/: 200, a page for robots',
    );
  });

  it('says how the files for models stand, and how the base compares', () => {
    const [first, full] = read().files;
    expect(llmsLine(first!)).toBe(
      '/llms.txt is there (2 KB, the file public/llms.txt of this task): “Tea shop”, 1 section, 2 links.',
    );
    expect(llmsLine(full!)).toBe('/llms-full.txt is not there (it answers 404).');
    expect(llmsLine({ ...full!, state: 'there', bytes: 300 })).toBe('/llms-full.txt is there (1 KB).');
    expect(llmsLine({ ...first!, state: 'notfile' })).toBe('/llms.txt answers with a page of HTML, not with the file.');
    expect(llmsLine({ ...first!, state: 'silent' })).toBe('/llms.txt gave no answer.');

    expect(aiBaseLine(read())).toBe(
      'Against the base at localhost:4000: 2 new with this task, 1 fixed. The page of the base was read as its server sends it.',
    );
    expect(aiBaseLine(read({ base: { state: 'none' } }))).toContain('No base is known to compare with');
    expect(
      aiBaseLine(
        read({ base: { state: 'refused', address: 'localhost:3000', note: 'The base and the task are one service.' } }),
      ),
    ).toBe('The base and the task are one service.');
    expect(pageGroups(read()).map((group) => [group.name, group.lines.length])).toEqual([
      ['What the page tells AI systems, and its text without JavaScript', 2],
      ['How quotable the page is', 2],
    ]);
  });
});

describe('what was found for an AI search, handed on', () => {
  it('goes to the agent whole: every crawler, the files, and each line with how it stands', () => {
    const made = aiForAgent(read());
    expect(made.title).toBe('AI search of localhost:3000: 3 errors, 1 warning');
    expect(made.text).toBe(
      [
        'How an AI search stands to the site of this task at localhost:3000, and to its page /tea. Read off robots.txt, the answers of the server and the HTML of the page; no model was asked.',
        '',
        'The crawlers of AI companies (what robots.txt tells each, and what the server answered under its name):',
        'AI search:',
        '- [error] PerplexityBot (Perplexity): /robots.txt lets it in, and at / it answers 403 where a browser gets 200.',
        'Acting for a person:',
        '- [ok] ChatGPT-User (OpenAI): Let in by /robots.txt, and the server answers it as it answers a browser.',
        'Training:',
        '- [ok] ClaudeBot (Anthropic): Let in by /robots.txt, and the server answers it as it answers a browser.',
        '- [note] GPTBot (OpenAI): Closed: /robots.txt keeps it from the whole site, in the lines that name it. (new with this task; on the base: Let in by /robots.txt, and the server answers it as it answers a browser.)',
        '- [ok] Google-Extended (Google): Let in by /robots.txt, and the server answers it as it answers a browser.',
        '',
        'llms.txt:',
        '- /llms.txt is there (2 KB, the file public/llms.txt of this task): “Tea shop”, 1 section, 2 links.',
        '- /llms-full.txt is not there (it answers 404).',
        '- [error] /llms.txt, line 8: the link to /lost.md answers 404.',
        '',
        'What the page tells AI systems, and its text without JavaScript (/tea):',
        '- [ok] Nothing in the page or in its headers asks AI systems to stay away from it.',
        '- [error] 12% of the text a reader sees is in the HTML the server sends (4 of 33 words).',
        '',
        'How quotable the page is (/tea):',
        '- [ok] The page has one main heading: “Green tea”.',
        '- [warning] The page does not say who wrote it, in the markup or in the text. (new with this task)',
        '',
        'Better with this task than on the base:',
        '- The page has 400 words and no heading under the main one.',
        '',
        'Against the base at localhost:4000: 2 new with this task, 1 fixed. The page of the base was read as its server sends it.',
      ].join('\n'),
    );
  });

  it('becomes a task made of the errors and the warnings, each with why it matters', () => {
    const task = taskFromAi(read());
    expect(task.title).toBe('Make the site readable and quotable for AI search: 4 findings');
    expect(task.text).toContain(
      'An AI search has 4 things in its way on the site at localhost:3000 and its page /tea.',
    );
    expect(task.text).toContain(
      '- [error] PerplexityBot: /robots.txt lets it in, and at / it answers 403 where a browser gets 200.',
    );
    expect(task.text).toContain(
      '- [warning] The page does not say who wrote it, in the markup or in the text. Why it matters: It matters.',
    );
    expect(task.text).not.toContain('GPTBot');
    expect(task.text).not.toContain('one main heading');
    expect(task.text).toContain(
      'Done when:\n- geo "/tea": no errors; no warnings\n- the pages look and work as they did',
    );
  });

  it('says before a message is sent who answers it and that its cost cannot be known', () => {
    expect(modelNote('Claude')).toBe(
      "Nothing has been sent yet. Sending puts this before Claude as a message of this task, so it spends Claude's tokens like any other message. What it will cost cannot be known before the answer; the head of the conversation shows what the task has cost so far.",
    );
  });
});
