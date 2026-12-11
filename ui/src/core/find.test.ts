import { describe, expect, it } from 'vitest';
import {
  asksFirst,
  countOf,
  fileKey,
  findOf,
  folderGlob,
  groupsOf,
  isFindKey,
  keepRows,
  leaveOut,
  matchKey,
  outcomeOf,
  planOf,
  previewOf,
  questionOf,
  searchNow,
  seedOf,
  setFind,
  setFolded,
  showFind,
  spokenOf,
  stepTo,
  summaryOf,
  takeFindRequest,
  walkOf,
  type Asked,
  type Found,
} from './find';

const key = (over: Partial<KeyboardEvent>) => ({
  key: 'F',
  code: 'KeyF',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: true,
  ...over,
});

const found: Found = {
  files: [
    {
      path: 'config/limits.ts',
      version: 'v1',
      lines: [{ line: 1, text: 'export const limits = { login: 5 };', offset: 0, more: false, ranges: [[13, 18]] }],
    },
    {
      path: 'src/rateLimit.ts',
      version: 'v2',
      lines: [
        { line: 1, text: 'export const LIMIT = 5;', offset: 0, more: false, ranges: [[13, 18]] },
        {
          line: 2,
          text: '// the limit of the limit',
          offset: 0,
          more: false,
          ranges: [
            [7, 12],
            [20, 25],
          ],
        },
      ],
    },
  ],
  matches: 4,
  capped: false,
};
const nothingLeft = { files: [], matches: [] };

describe('the key that asks for the search of the whole project', () => {
  it('is ⇧⌘F on a Mac and Ctrl+Shift+F elsewhere', () => {
    expect(isFindKey(key({ metaKey: true }), true)).toBe(true);
    expect(isFindKey(key({ ctrlKey: true }), false)).toBe(true);
    expect(isFindKey(key({ ctrlKey: true }), true)).toBe(false);
    expect(isFindKey(key({ metaKey: true }), false)).toBe(false);
  });

  it('is not the key of the search in one file, nor one with a key more', () => {
    expect(isFindKey(key({ metaKey: true, shiftKey: false }), true)).toBe(false);
    expect(isFindKey(key({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isFindKey(key({ metaKey: true, ctrlKey: true }), true)).toBe(false);
    expect(isFindKey(key({ metaKey: true, key: 'G', code: 'KeyG' }), true)).toBe(false);
  });

  it('is told by its place on a keyboard without Latin letters', () => {
    expect(isFindKey(key({ metaKey: true, key: 'А', code: 'KeyF' }), true)).toBe(true);
  });
});

describe('what the search starts with', () => {
  it('is a selection on one line, as it is', () => {
    expect(seedOf('rateLimit(')).toBe('rateLimit(');
    expect(seedOf('  two words ')).toBe('  two words ');
  });

  it('is not a selection over several lines, an empty one, or a very long one', () => {
    expect(seedOf('one\ntwo')).toBeNull();
    expect(seedOf('one\r')).toBeNull();
    expect(seedOf('')).toBeNull();
    expect(seedOf('   ')).toBeNull();
    expect(seedOf('x'.repeat(201))).toBeNull();
  });

  it('names one folder from the top, with the signs of a glob taken as part of its name', () => {
    expect(folderGlob('src/middleware')).toBe('./src/middleware');
    expect(folderGlob('src')).toBe('./src');
    expect(folderGlob('app/[id]/(shop), old')).toBe('./app/\\[id\\]/(shop)\\, old');
    expect(folderGlob('')).toBe('');
  });
});

describe('what was found, as rows', () => {
  it('is one row for each match, file by file', () => {
    const groups = groupsOf(found, nothingLeft);
    expect(groups.map((group) => [group.path, group.version, group.rows.length])).toEqual([
      ['config/limits.ts', 'v1', 1],
      ['src/rateLimit.ts', 'v2', 3],
    ]);
    expect(groups[1]!.rows.map((row) => [row.line, row.from, row.to])).toEqual([
      [1, 13, 18],
      [2, 7, 12],
      [2, 20, 25],
    ]);
    expect(countOf(groups)).toBe(4);
    expect(groupsOf(null, nothingLeft)).toEqual([]);
  });

  it('leaves out what the user took out; a file with nothing left is not listed', () => {
    const one = matchKey('src/rateLimit.ts', 2, 7, 12);
    const without = groupsOf(found, { files: ['config/limits.ts'], matches: [one] });
    expect(without.map((group) => group.path)).toEqual(['src/rateLimit.ts']);
    expect(without[0]!.rows.map((row) => row.key)).not.toContain(one);
    expect(countOf(without)).toBe(2);
    const none = groupsOf(found, { files: ['src/rateLimit.ts'], matches: [matchKey('config/limits.ts', 1, 13, 18)] });
    expect(none).toEqual([]);
  });

  it('says how many there are in words that fit one and many', () => {
    expect(summaryOf(1, 1)).toBe('1 result in 1 file');
    expect(summaryOf(14, 3)).toBe('14 results in 3 files');
    expect(summaryOf(2, 1)).toBe('2 results in 1 file');
  });
});

describe('asking again for the same thing', () => {
  it('gives back the very rows that did not change, so the list on screen is not drawn anew', () => {
    const first = groupsOf(found, nothingLeft);
    const again = keepRows(first, groupsOf(found, nothingLeft));
    expect(again[0]).toBe(first[0]);
    expect(again[1]).toBe(first[1]);
  });

  it('makes anew only the file that is another file now, and keeps its matches that are as they were', () => {
    const first = groupsOf(found, nothingLeft);
    const changed: Found = {
      ...found,
      files: [
        found.files[0]!,
        {
          ...found.files[1]!,
          version: 'v3',
          lines: [found.files[1]!.lines[0]!, { ...found.files[1]!.lines[1]!, text: '// the limit of the limit!' }],
        },
      ],
    };
    const again = keepRows(first, groupsOf(changed, nothingLeft));
    expect(again[0]).toBe(first[0]);
    expect(again[1]).not.toBe(first[1]);
    expect(again[1]!.rows[0]).toBe(first[1]!.rows[0]);
    expect(again[1]!.rows[1]).not.toBe(first[1]!.rows[1]);
    expect(again[1]!.rows[1]!.text).toBe('// the limit of the limit!');
  });

  it('keeps the other rows of a file when one of them is left out', () => {
    const first = groupsOf(found, nothingLeft);
    const without = keepRows(first, groupsOf(found, { files: [], matches: [matchKey('src/rateLimit.ts', 1, 13, 18)] }));
    expect(without[0]).toBe(first[0]);
    expect(without[1]!.rows).toHaveLength(2);
    expect(without[1]!.rows[0]).toBe(first[1]!.rows[1]);
  });
});

describe('a match as it is shown', () => {
  it('is the line without its indentation, in three parts', () => {
    expect(previewOf({ text: '    const limit = 5;', offset: 0, more: false, from: 10, to: 15 })).toEqual({
      before: 'const ',
      match: 'limit',
      after: ' = 5;',
    });
  });

  it('has a long lead cut, so the match stays in a narrow pane', () => {
    const lead = 'export function makeTheLimiterOfTheLoginPage(options) { return ';
    const shown = previewOf({
      text: `${lead}limit; }`,
      offset: 0,
      more: false,
      from: lead.length,
      to: lead.length + 5,
    });
    expect(shown.match).toBe('limit');
    expect(shown.before.startsWith('…')).toBe(true);
    expect(shown.before.length).toBeLessThanOrEqual(23);
    expect(lead.endsWith(shown.before.slice(1))).toBe(true);
    expect(shown.after).toBe('; }');
  });

  it('of a piece of a very long line says that the line goes on at both ends', () => {
    const shown = previewOf({ text: 'aaaa limit bbbb', offset: 1000, more: true, from: 1005, to: 1010 });
    expect(shown).toEqual({ before: '…aaaa ', match: 'limit', after: ' bbbb…' });
  });

  it('cuts a long tail, and survives a match that reaches past the piece', () => {
    const tail = previewOf({ text: `limit${'x'.repeat(500)}`, offset: 0, more: false, from: 0, to: 5 });
    expect(tail.after.length).toBe(161);
    expect(tail.after.endsWith('…')).toBe(true);
    const past = previewOf({ text: 'abc', offset: 10, more: true, from: 11, to: 400 });
    expect(past).toEqual({ before: '…a', match: 'bc', after: '…' });
  });
});

describe('a match as it is read aloud', () => {
  it('is its place and its line, whole', () => {
    expect(spokenOf({ line: 3, from: 2, text: '  limit: 5,', offset: 0, more: false })).toBe(
      'Line 3, column 3: limit: 5,',
    );
  });

  it('of a very long line is the piece around it, and no more than a screen reader should have to say', () => {
    const piece = spokenOf({
      line: 1,
      from: 1040,
      text: `${'a'.repeat(40)}limit${'b'.repeat(195)}`,
      offset: 1000,
      more: true,
    });
    expect(piece.startsWith(`Line 1, column 1041: …${'a'.repeat(40)}limitb`)).toBe(true);
    expect(piece.endsWith('b…')).toBe(true);
    expect(piece.length).toBe('Line 1, column 1041: …'.length + 200 + 1);
  });
});

describe('going through the rows with the keyboard', () => {
  const groups = groupsOf(found, nothingLeft);
  const first = fileKey('config/limits.ts');
  const second = fileKey('src/rateLimit.ts');

  it('passes every file and every match from the top', () => {
    const walk = walkOf(groups, {});
    expect(walk).toHaveLength(6);
    expect(walk[0]).toBe(first);
    expect(walk[2]).toBe(second);
    expect(stepTo(walk, first, 1)).toBe(matchKey('config/limits.ts', 1, 13, 18));
    expect(stepTo(walk, second, -1)).toBe(matchKey('config/limits.ts', 1, 13, 18));
  });

  it('skips the matches of a file that is folded', () => {
    const walk = walkOf(groups, { 'src/rateLimit.ts': true });
    expect(walk).toEqual([first, matchKey('config/limits.ts', 1, 13, 18), second]);
  });

  it('stops at both ends, and starts at an end from nowhere', () => {
    const walk = walkOf(groups, {});
    expect(stepTo(walk, first, -1)).toBe(first);
    expect(stepTo(walk, walk[5]!, 1)).toBe(walk[5]);
    expect(stepTo(walk, null, 1)).toBe(first);
    expect(stepTo(walk, 'gone', -1)).toBe(walk[5]);
    expect(stepTo([], null, 1)).toBeNull();
  });
});

describe('a replace', () => {
  const groups = groupsOf(found, nothingLeft);

  it('names every shown match of every file, with what the file was when it was searched', () => {
    const plan = planOf(groups, []);
    expect(plan.count).toBe(4);
    expect(plan.files).toEqual([
      { path: 'config/limits.ts', version: 'v1', matches: [{ line: 1, from: 13, to: 18 }] },
      {
        path: 'src/rateLimit.ts',
        version: 'v2',
        matches: [
          { line: 1, from: 13, to: 18 },
          { line: 2, from: 7, to: 12 },
          { line: 2, from: 20, to: 25 },
        ],
      },
    ]);
    expect(questionOf(plan)).toBe('Replace 4 matches in 2 files?');
  });

  it('sets a file with unsaved edits aside instead of writing under them', () => {
    const plan = planOf(groups, ['src/rateLimit.ts']);
    expect(plan.files.map((file) => file.path)).toEqual(['config/limits.ts']);
    expect(plan.unsaved).toEqual(['src/rateLimit.ts']);
    expect(plan.count).toBe(1);
  });

  it('asks first only when it touches more than one file', () => {
    expect(asksFirst(planOf(groups, []))).toBe(true);
    expect(asksFirst(planOf([groups[1]!], []))).toBe(false);
    expect(asksFirst(planOf(groups, ['src/rateLimit.ts']))).toBe(false);
    expect(questionOf(planOf([{ ...groups[0]! }], []))).toBe('Replace 1 match in 1 file?');
  });

  it('says what it did, and of each file it left alone why', () => {
    const told = outcomeOf(
      {
        replaced: 3,
        fileCount: 1,
        files: [
          { path: 'src/rateLimit.ts', replaced: 3, version: 'v3' },
          { path: 'config/limits.ts', replaced: 0, problem: 'It changed since the search. Search again.' },
        ],
      },
      ['README.md'],
    );
    expect(told.done).toBe('Replaced 3 matches in 1 file.');
    expect(told.left).toEqual([
      'README.md has edits that are not saved, so it was left as it is. Save it and replace again.',
      'config/limits.ts was left as it is. It changed since the search. Search again.',
    ]);
    expect(outcomeOf(null, ['a.ts']).done).toBeNull();
    expect(outcomeOf({ replaced: 0, fileCount: 0, files: [] }, []).done).toBeNull();
  });
});

describe('the search of a task', () => {
  const asked = (taskId: string): Asked => {
    const { query, matchCase, wholeWord, regex, include, exclude } = findOf(taskId);
    return { query, matchCase, wholeWord, regex, include, exclude };
  };

  it('is kept per task, and starts empty', () => {
    setFind('kept-a', { query: 'limit', regex: true });
    expect(findOf('kept-a').query).toBe('limit');
    expect(findOf('kept-b').query).toBe('');
    expect(findOf('kept-b').found).toBeNull();
  });

  it('keeps the answer to the newest question and drops one that comes late', async () => {
    const waiting: ((answer: Found) => void)[] = [];
    const ask = () => new Promise<Found>((resolve) => waiting.push(resolve));
    setFind('late', { query: 'lim' });
    const first = searchNow('late', ask);
    setFind('late', { query: 'limit' });
    const second = searchNow('late', ask);
    expect(findOf('late').searching).toBe(true);
    // The newer question is answered first, the older one after it.
    waiting[1]!(found);
    await second;
    waiting[0]!({ files: [], matches: 0, capped: false });
    await first;
    expect(findOf('late').found?.matches).toBe(4);
    expect(findOf('late').asked).toEqual(asked('late'));
    expect(findOf('late').searching).toBe(false);
  });

  it('says next to its box what cannot be read, and says when the core could not be asked', async () => {
    setFind('bad', { query: 'limit(', regex: true });
    await searchNow('bad', () =>
      Promise.resolve({ unreadable: { field: 'query', problem: 'This expression cannot be read: unclosed group.' } }),
    );
    expect(findOf('bad').unreadable?.problem).toContain('unclosed group');
    expect(findOf('bad').found).toBeNull();
    await searchNow('bad', () => Promise.reject(new Error('The core is not there')));
    expect(findOf('bad').failure).toBe('The core is not there');
    expect(findOf('bad').unreadable).toBeNull();
  });

  it('keeps what it shows when the core let go of the search for a newer one of another task', async () => {
    setFind('let-go', { query: 'limit' });
    await searchNow('let-go', () => Promise.resolve(found));
    leaveOut('let-go', { file: 'config/limits.ts' });
    setFind('let-go', { query: 'limits' });
    await searchNow('let-go', () => Promise.resolve({ superseded: true }));
    expect(findOf('let-go').searching).toBe(false);
    expect(findOf('let-go').found?.matches).toBe(4);
    expect(findOf('let-go').asked?.query).toBe('limit');
    expect(findOf('let-go').left.files).toEqual(['config/limits.ts']);
  });

  it('asks nothing for an empty box, and forgets what was found', async () => {
    setFind('empty', { query: 'limit' });
    await searchNow('empty', () => Promise.resolve(found));
    setFind('empty', { query: '' });
    let asks = 0;
    await searchNow('empty', () => {
      asks++;
      return Promise.resolve(found);
    });
    expect(asks).toBe(0);
    expect(findOf('empty').found).toBeNull();
    expect(findOf('empty').asked).toBeNull();
  });

  it('keeps what was folded and left out when the same thing is asked again, and not for another search', async () => {
    const ask = () => Promise.resolve(found);
    setFind('again', { query: 'limit' });
    await searchNow('again', ask);
    setFolded('again', 'src/rateLimit.ts', true);
    leaveOut('again', { file: 'config/limits.ts' });
    leaveOut('again', { match: matchKey('src/rateLimit.ts', 1, 13, 18) });
    await searchNow('again', ask);
    expect(findOf('again').folded['src/rateLimit.ts']).toBe(true);
    expect(findOf('again').left).toEqual({
      files: ['config/limits.ts'],
      matches: [matchKey('src/rateLimit.ts', 1, 13, 18)],
    });
    setFolded('again', 'src/rateLimit.ts', false);
    expect(findOf('again').folded['src/rateLimit.ts']).toBeUndefined();

    setFind('again', { matchCase: true });
    await searchNow('again', ask);
    expect(findOf('again').left).toEqual({ files: [], matches: [] });
  });

  it('is asked for once: a view made later does not answer the same request again', () => {
    showFind('asked', { query: 'limit' });
    expect(takeFindRequest('other')).toBeNull();
    expect(takeFindRequest('asked')?.query).toBe('limit');
    expect(takeFindRequest('asked')).toBeNull();
    showFind('asked');
    expect(takeFindRequest('asked')?.query).toBeUndefined();
  });
});
