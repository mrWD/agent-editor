import { describe, expect, it } from 'vitest';
import {
  aiAsides,
  aiBaseLine,
  aiCounts,
  aiFixPrompt,
  aiForAgent,
  aiHeadline,
  aiMark,
  aiMarks,
  aiNote,
  aiPassing,
  aiStanding,
  aiTitle,
  crawlerDoors,
  crawlerGroups,
  crawlerPieces,
  crawlerRobots,
  crawlerTrouble,
  fixCount,
  llmsLine,
  llmsStanding,
  modelNote,
  pageGroups,
  pageWords,
  placeShort,
  readAiKept,
  readAiSearch,
  readerPieces,
  splitSaid,
  taskFromAi,
  whoGets,
  type AiPiece,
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

/** A passage of the page as the core hands it over. */
const passage = (
  tag: string,
  text: string,
  notes: Record<string, unknown>[] = [],
  change: Record<string, unknown> = {},
) => ({
  tag,
  level: /^h[1-6]$/.test(tag) ? Number(tag[1]) : null,
  text,
  words: text.split(' ').length,
  around: false,
  notes: notes.map((note) => ({ span: 1, ...note })),
  place: null,
  ...change,
});

/**
 * The page as the core read it: a date the markup does not name, a question with a short answer
 * and one with a long one, a paragraph too long to quote, and a block that exists only after JavaScript.
 */
const text = () => ({
  sent: [
    passage('h1', 'Custom password policies'),
    passage(
      'p',
      'Updated 3 December 2026',
      [{ kind: 'quote.dates', level: 'warning', said: 'a date the markup does not name' }],
      {
        place: { file: '/work/shop/src/Policy.tsx', line: 11, column: 7, nearby: false },
      },
    ),
    passage('h2', 'What can a policy require?', [
      { kind: 'quote.answers', level: 'good', said: 'a short answer right under the question', span: 2 },
    ]),
    passage('p', 'A minimum length from 8 to 64 characters.'),
    passage('h2', 'Can admins require a change?', [
      { kind: 'quote.answers', level: 'warning', said: 'no short answer: 189 words under it', span: 2 },
    ]),
    passage('p', 'Yes. '.repeat(189).trim(), [
      { kind: 'quote.paragraphs', level: 'warning', said: '189 words in one paragraph' },
    ]),
    passage('h2', 'Plans'),
  ],
  shown: [
    passage('h1', 'Custom password policies'),
    passage('p', 'Updated 3 December 2026'),
    passage('h2', 'What can a policy require?'),
    passage('p', 'A minimum length from 8 to 64 characters.'),
    passage('h2', 'Can admins require a change?'),
    passage('p', 'Yes. '.repeat(189).trim()),
    passage('h2', 'Questions', [{ kind: 'ai.text', level: 'warning', said: 'only after JavaScript' }]),
    passage('p', 'Does a policy sign people out? No.', [
      { kind: 'ai.text', level: 'warning', said: 'only after JavaScript' },
    ]),
    passage('h2', 'Plans'),
  ],
  told: [{ kind: 'ai.nosnippet', subject: 'meta', said: 'index, follow, nosnippet', place: null }],
  cut: false,
  words: 216,
  seen: 224,
  inHtml: 216,
});

const page = [
  {
    ...line(
      'ai.nosnippet',
      'note',
      'The page tells search engines to show no piece of its text. Google then leaves it out.',
    ),
    subject: 'meta',
  },
  line('ai.text', 'warning', '96% of the text a reader sees is in the HTML the server sends (216 of 224 words).'),
  line('quote.h1', 'good', 'The page has one main heading: “Custom password policies”.'),
  line('quote.answers', 'warning', '1 of 2 headings that are questions has no short answer right under it.', 'new'),
  line('quote.paragraphs', 'warning', 'One paragraph is longer than 150 words; the longest has 189.'),
  line('quote.author', 'warning', 'The page does not say who wrote it, in the markup or in the text.'),
  line('quote.dates', 'warning', 'The page shows a date in its text, and does not say in the markup what it is.'),
  line('quote.sources', 'note', 'The page is short and links to no source outside the site.'),
];

const withText = (): AiResult =>
  read({
    page: page.map((one) =>
      one.kind === 'quote.dates' ? { ...one, place: { file: 'src/Policy.tsx', line: 11 } } : one,
    ),
    text: text(),
  });

const said = (pieces: AiPiece[]) =>
  pieces.map((piece) =>
    piece.kind === 'late'
      ? `late: ${piece.passages.map((one) => one.text).join(' / ')}`
      : piece.passage.text.slice(0, 20),
  );

describe('the page as a crawler gets it, its passages marked', () => {
  it('is read with its passages, what the head tells, and where each thing was written', () => {
    const found = withText();
    expect(found.text?.sent).toHaveLength(7);
    expect(found.text?.sent[1]).toMatchObject({
      tag: 'p',
      level: null,
      notes: [{ kind: 'quote.dates', level: 'warning', said: 'a date the markup does not name', span: 1 }],
      place: { file: '/work/shop/src/Policy.tsx', line: 11, column: 7, nearby: false },
    });
    expect(found.text?.told).toEqual([
      { kind: 'ai.nosnippet', subject: 'meta', said: 'index, follow, nosnippet', place: null },
    ]);
    expect(found.page.find((one) => one.kind === 'quote.dates')?.place).toEqual({
      file: 'src/Policy.tsx',
      line: 11,
      column: null,
      nearby: false,
    });
    // A look of an older editor has no text, and its lines no places.
    expect(read().text).toBeNull();
    expect(read().page[0].place).toBeNull();
    expect(read({ text: { sent: 'no' } }).text).toBeNull();
  });

  it('puts what is built in the browser where a reader meets it, and the reader its own page', () => {
    const found = withText();
    expect(said(crawlerPieces(found.text!))).toEqual([
      'Custom password poli',
      'Updated 3 December 2',
      'What can a policy re',
      'A minimum length fro',
      'Can admins require a',
      'Yes. Yes. Yes. Yes. ',
      'late: Questions / Does a policy sign people out? No.',
      'Plans',
    ]);
    const late = crawlerPieces(found.text!)[6];
    expect(late).toMatchObject({ kind: 'late', words: 8, level: 'warning' });
    // Text the HTML has too keeps what the lines say of it; the rest is the page's own.
    const reader = readerPieces(found.text!);
    expect(reader).toHaveLength(9);
    expect(reader[1].kind === 'passage' && reader[1].passage.notes.map((one) => one.kind)).toEqual(['quote.dates']);
    expect(reader[6].kind === 'passage' && reader[6].passage.notes.map((one) => one.kind)).toEqual(['ai.text']);
    // Without the page as it stands, there is nothing to put anywhere, and no reader's page.
    const sentOnly = { ...found.text!, shown: null };
    expect(crawlerPieces(sentOnly)).toHaveLength(7);
    expect(readerPieces(sentOnly)).toEqual([]);
    // A run at the end of the page goes after the last passage the reader met.
    const atEnd = { ...found.text!, shown: [...found.text!.shown!.slice(0, 8)] };
    expect(said(crawlerPieces(atEnd)).slice(-2)).toEqual([
      'Plans',
      'late: Questions / Does a policy sign people out? No.',
    ]);
  });

  it('numbers the marks from the top of the page down, and keeps the notes about nothing on it apart', () => {
    const found = withText();
    expect(aiMarks(found).map((one) => [one.n, one.line.kind])).toEqual([
      [1, 'ai.nosnippet'],
      [2, 'quote.dates'],
      [3, 'quote.answers'],
      [4, 'quote.paragraphs'],
      [5, 'ai.text'],
      [6, 'quote.author'],
    ]);
    expect(aiAsides(found).map((one) => one.kind)).toEqual(['quote.sources']);
    // Without the text of the page, the errors and warnings are still numbered, in the order of the lines.
    const bare = read({ page });
    expect(aiMarks(bare).map((one) => one.line.kind)).toEqual([
      'ai.text',
      'quote.answers',
      'quote.paragraphs',
      'quote.author',
      'quote.dates',
    ]);
    expect(aiAsides(bare).map((one) => one.kind)).toEqual(['ai.nosnippet', 'quote.sources']);
  });

  it('names the rules that pass, and says what stands in the way in a line', () => {
    const found = withText();
    expect(aiPassing(found)).toEqual({ names: ['One main heading'], of: 8 });
    // The gravest three: the dead link of llms.txt is in the counts under the title.
    expect(aiTitle(read())).toBe(
      'Perplexity cannot fetch it, a crawler gets little of its text, and one rule of quoting is not met',
    );
    expect(aiTitle(found)).toBe(
      'Perplexity cannot fetch it, a crawler gets only part of its text, and 4 rules of quoting are not met',
    );
    const calm = read({ crawlers: [], page: [line('quote.h1', 'good', 'One.')], llms: [] });
    expect(aiTitle(calm)).toBe('Nothing in the way of an AI search');
    expect(aiStanding(read())).toBe('3 errors · 1 warning · 2 new with this task · 1 fixed · against localhost:4000');
    expect(aiStanding(read({ base: { state: 'none' } }))).toBe('3 errors · 1 warning · no base to compare with');
    expect(aiStanding(read({ base: { state: 'silent', note: 'Nothing answers.' } }))).toBe('3 errors · 1 warning');
    expect(pageWords(found.text, 'crawler')).toBe('No script run · 216 of 224 words');
    expect(pageWords(found.text, 'reader')).toBe('After its scripts ran · 224 words');
    expect(pageWords({ ...found.text!, seen: null, inHtml: null }, 'crawler')).toBe('No script run · 216 words');
  });

  it('splits what a line says at its first sentence, and never inside a mark of code', () => {
    expect(splitSaid('The page tells search engines to show no piece of its text. Google then leaves it out.')).toEqual(
      ['The page tells search engines to show no piece of its text.', 'Google then leaves it out.'],
    );
    expect(splitSaid('One paragraph is longer than 150 words; the longest has 189.')).toEqual([
      'One paragraph is longer than 150 words; the longest has 189.',
      '',
    ]);
    expect(splitSaid('It says `a. B` in code. Then more.')).toEqual(['It says `a. B` in code.', 'Then more.']);
  });

  it('says who gets the page: the crawlers in three heaps, and the ones that stand out in few words', () => {
    const found = read();
    const who = whoGets(found);
    expect(who.turnedAway.map((one) => one.token)).toEqual(['PerplexityBot']);
    expect(who.closed.map((one) => one.token)).toEqual(['GPTBot', 'ChatGPT-User']);
    expect(who.read.map((one) => one.token)).toEqual(['ClaudeBot', 'Google-Extended']);
    expect(who.trouble.map(crawlerTrouble)).toEqual(['PerplexityBot gets 403 at /']);
    expect(llmsStanding(found)).toEqual({ level: 'error', said: '1 error', fresh: false });
    expect(llmsStanding(read({ llms: [] }))).toEqual({
      level: 'good',
      said: 'there, and as the format asks',
      fresh: false,
    });
  });

  it('asks the agent to fix every error and warning at once, saying where each was written', () => {
    const found = withText();
    expect(fixCount(found)).toBe(1 + 1 + 5);
    const prompt = aiFixPrompt(found, '/work/shop');
    expect(prompt).toMatch(/^Fix what stands in the way of an AI search on the site of this task at localhost:3000/);
    expect(prompt).toContain(
      '- [error] PerplexityBot: /robots.txt lets it in, and at / it answers 403 where a browser gets 200.',
    );
    expect(prompt).toContain(
      '- [warning] The page shows a date in its text, and does not say in the markup what it is. (in src/Policy.tsx:11) Why it matters:',
    );
    expect(prompt).not.toContain('quote.sources');
    expect(aiForAgent(found, '/work/shop').text).toContain('(in src/Policy.tsx:11)');
    expect(taskFromAi(found, '/work/shop').text).toContain('(in src/Policy.tsx:11)');
    expect(
      placeShort({ file: '/work/shop/src/pages/Policy.tsx', line: 11, column: null, nearby: false }, '/work/shop'),
    ).toBe('Policy.tsx:11');
  });
});
