import { describe, expect, it } from 'vitest';
import {
  changesSoFar,
  chipWords,
  commandAt,
  commandsFor,
  entriesFor,
  foldersOf,
  isLongPaste,
  isPicture,
  lineCount,
  MAX_ALL_BYTES,
  MAX_ATTACHED,
  MAX_FILE_BYTES,
  mentionAt,
  namesFrom,
  pastedText,
  problemsOfFiles,
  refusalOfFile,
  refusalOfMore,
  sameThing,
  sentWords,
  stepIn,
  terminalOutput,
  toSend,
  withoutMention,
  type Waiting,
} from './attached';
import type { Problem } from './problems';

const file = (name: string, type: string, size: number) => ({ name, type, size });
const agent = { name: 'Practice agent', audio: false };
const kept = (name: string, size: number): Waiting => ({ kind: 'file', name, mimeType: '', data: '', size });

describe('what goes with a message', () => {
  it('takes any file up to a size, and sound only for an agent that takes it', () => {
    expect(refusalOfFile(file('spec.pdf', 'application/pdf', 2000), [], agent)).toBeNull();
    expect(refusalOfFile(file('notes', '', MAX_FILE_BYTES), [], agent)).toBeNull();
    expect(refusalOfFile(file('none.txt', 'text/plain', 0), [], agent)).toBe('none.txt is empty.');
    expect(refusalOfFile(file('big.zip', 'application/zip', MAX_FILE_BYTES + 1), [], agent)).toBe(
      'big.zip is larger than 5 MB.',
    );
    expect(refusalOfFile(file('memo.wav', 'audio/wav', 2000), [], agent)).toBe(
      'Practice agent does not take sound. Say it in words, or hand the task to an agent that does.',
    );
    expect(refusalOfFile(file('memo.wav', 'audio/wav', 2000), [], { name: 'Other', audio: true })).toBeNull();
  });

  it('holds so much in one message and no more', () => {
    const many = Array.from({ length: MAX_ATTACHED }, (_, n): Waiting => ({
      kind: 'path',
      path: `${n}`,
      folder: false,
    }));
    expect(refusalOfMore(many.slice(1))).toBeNull();
    expect(refusalOfMore(many)).toBe(
      'A message takes 20 files and other things at most, pictures aside. Leave some out.',
    );
    expect(refusalOfFile(file('one.pdf', '', 10), many, agent)).toContain('20 files and other things at most');
    const heavy = [kept('a.bin', MAX_FILE_BYTES), kept('b.bin', MAX_FILE_BYTES - 10)];
    expect(refusalOfFile(file('c.bin', '', 10), heavy, agent)).toBeNull();
    expect(refusalOfFile(file('c.bin', '', 11), heavy, agent)).toBe(
      `The files of this message would be larger than ${MAX_ALL_BYTES / 1024 / 1024} MB together. Leave one out to make room for c.bin.`,
    );
  });

  it('tells a picture from any other file', () => {
    expect(isPicture({ type: 'image/png' })).toBe(true);
    expect(isPicture({ type: 'image/svg+xml' })).toBe(false);
    expect(isPicture({ type: 'application/pdf' })).toBe(false);
  });

  it('takes the same file or commit once', () => {
    const a: Waiting = { kind: 'path', path: 'src/a.ts', folder: false };
    expect(sameThing(a, { ...a })).toBe(true);
    expect(sameThing(a, { kind: 'path', path: 'src/b.ts', folder: false })).toBe(false);
    const commit: Waiting = { kind: 'commit', hash: 'abc', short: 'abc', subject: 'One' };
    expect(sameThing(commit, { ...commit, subject: 'Other words' })).toBe(true);
    // Two pastes are two things, even of the same words.
    expect(sameThing(pastedText('x'), pastedText('x'))).toBe(false);
  });

  it('sends each thing as the core takes it, without what is only shown', () => {
    expect(toSend({ kind: 'path', path: 'src', folder: true })).toEqual({ kind: 'path', path: 'src' });
    expect(toSend(kept('a.pdf', 12))).toEqual({ kind: 'file', name: 'a.pdf', mimeType: '', data: '' });
    expect(toSend(pastedText('one\ntwo'))).toEqual({
      kind: 'text',
      what: 'pasted',
      name: 'Pasted text',
      text: 'one\ntwo',
    });
    expect(toSend({ kind: 'commit', hash: 'abc1234def', short: 'abc1234', subject: 'One' })).toEqual({
      kind: 'commit',
      hash: 'abc1234def',
    });
  });

  it('names what waits and what was sent', () => {
    expect(chipWords({ kind: 'path', path: 'src/middleware', folder: true })).toEqual({
      name: 'src/middleware',
      more: 'folder',
    });
    expect(chipWords(kept('spec.pdf', 12 * 1024))).toEqual({ name: 'spec.pdf', more: '12 KB' });
    expect(chipWords(pastedText('one\ntwo\n'))).toEqual({ name: 'Pasted text', more: '2 lines' });
    expect(chipWords({ kind: 'commit', hash: 'abc1234def', short: 'abc1234', subject: 'Add a limit' })).toEqual({
      name: 'Commit abc1234',
      more: 'Add a limit',
    });
    expect(
      sentWords({
        kind: 'text',
        id: 'x',
        name: 'Pasted text',
        mimeType: 'text/plain',
        size: 9,
        sent: 'inline',
        lines: 1,
      }),
    ).toEqual({ name: 'Pasted text', more: '1 line' });
    expect(
      sentWords({ kind: 'file', id: 'y', name: 'spec.pdf', mimeType: 'application/pdf', size: 70, sent: 'link' }),
    ).toEqual({ name: 'spec.pdf', more: '70 bytes' });
    expect(sentWords({ kind: 'path', path: 'src/a.ts', folder: false })).toEqual({ name: 'src/a.ts', more: '' });
  });

  it('reads the list of an event and leaves out what it does not know', () => {
    const list = [{ kind: 'path', path: 'a', folder: false }, { kind: 'spell' }, null, 'words'];
    expect(namesFrom(list)).toEqual([{ kind: 'path', path: 'a', folder: false }]);
    expect(namesFrom(undefined)).toEqual([]);
  });
});

describe('text that is gathered for a message', () => {
  it('keeps a long paste out of the box', () => {
    expect(isLongPaste('a few words')).toBe(false);
    expect(isLongPaste('x'.repeat(2000))).toBe(false);
    expect(isLongPaste('x'.repeat(2001))).toBe(true);
    expect(isLongPaste('line\n'.repeat(40))).toBe(false);
    expect(isLongPaste('line\n'.repeat(41))).toBe(true);
    expect(lineCount('')).toBe(0);
    expect(lineCount('one')).toBe(1);
    expect(lineCount('one\ntwo\n')).toBe(2);
  });

  it('takes the last lines of a terminal, and nothing from one that printed nothing', () => {
    expect(terminalOutput('Terminal', ['', '  '])).toBeNull();
    expect(terminalOutput('Terminal', ['$ npm test', 'ok'])).toEqual({
      kind: 'text',
      what: 'terminal',
      name: 'Output of Terminal',
      text: '$ npm test\nok',
      about: '2 lines',
    });
    const long = terminalOutput(
      'Terminal 2',
      Array.from({ length: 300 }, (_, n) => `line ${n}`),
    )!;
    expect(long.kind === 'text' && long.text.split('\n').length).toBe(200);
    expect(long.kind === 'text' && long.text.startsWith('line 100\n')).toBe(true);
    expect(chipWords(long)).toEqual({ name: 'Output of Terminal 2', more: 'the last 200 lines' });
  });

  it('writes the problems out with where each is, of one file or of all', () => {
    const problems: Problem[] = [
      { path: 'src/a.ts', line: 3, column: 5, severity: 'error', message: "Cannot find name 'x'.", from: 'TypeScript' },
      { path: 'src/b.ts', line: 9, severity: 'warning', message: 'Unused\n  variable', from: 'ESLint' },
    ];
    expect(problemsOfFiles([], null)).toBeNull();
    expect(problemsOfFiles(problems, 'src/c.ts')).toBeNull();
    expect(problemsOfFiles(problems, null)).toEqual({
      kind: 'text',
      what: 'problems',
      name: 'Problems',
      text: "src/a.ts:3:5 error: Cannot find name 'x'. (TypeScript)\nsrc/b.ts:9 warning: Unused variable (ESLint)",
      about: '2 problems',
    });
    const one = problemsOfFiles(problems, 'src/b.ts')!;
    expect(chipWords(one)).toEqual({ name: 'Problems of b.ts', more: '1 problem' });
    // A file with hundreds of problems does not fill the message: the rest is counted.
    const many = Array.from({ length: 250 }, (_, n): Problem => ({ ...problems[0]!, line: n + 1 }));
    const all = problemsOfFiles(many, null)!;
    expect(all.kind === 'text' && all.text.split('\n').length).toBe(201);
    expect(all.kind === 'text' && all.text.endsWith('(50 more are left out)')).toBe(true);
  });

  it('says how much of the changes there is, and when they were cut', () => {
    expect(chipWords(changesSoFar({ text: 'diff', files: 3, cut: false }))).toEqual({
      name: 'Changes so far',
      more: '3 files',
    });
    expect(chipWords(changesSoFar({ text: 'diff', files: 1, cut: true })).more).toBe('1 file, cut to fit');
  });
});

describe('"@" in the message box', () => {
  const at = (text: string) => mentionAt(text, text.length);

  it('opens for a word that begins with it', () => {
    expect(at('@')).toEqual({ from: 0, to: 1, query: '' });
    expect(at('look at @src/mid')).toEqual({ from: 8, to: 16, query: 'src/mid' });
    expect(at('line one\n@rate')).toEqual({ from: 9, to: 14, query: 'rate' });
    expect(at('see (@rate')).toEqual({ from: 5, to: 10, query: 'rate' });
  });

  it('stays shut in the middle of a word or an address, and once the word is over', () => {
    expect(at('mail me@example.com')).toBeNull();
    expect(at('a@b')).toBeNull();
    expect(at('look at @src ')).toBeNull();
    expect(at('@src and more')).toBeNull();
    expect(at('@a@b')).toBeNull();
    expect(at('plain words')).toBeNull();
    // The caret decides: back inside the word, the list is for the part before it.
    expect(mentionAt('look at @src/mid please', 12)).toEqual({ from: 8, to: 12, query: 'src' });
  });

  it('takes the word out when an entry is taken, with one of the spaces around it', () => {
    const text = 'look at @src/mid please';
    expect(withoutMention(text, mentionAt(text, 16)!)).toEqual({ text: 'look at please', caret: 8 });
    expect(withoutMention('@rate', at('@rate')!)).toEqual({ text: '', caret: 0 });
    expect(withoutMention('see (@rate', at('see (@rate')!)).toEqual({ text: 'see (', caret: 5 });
  });

  it('lists what the editor can add, the folders and the files for what was typed', () => {
    const found = ['src/middleware/rateLimit.ts', 'src/middleware/auth.ts', 'docs/middleware.md'];
    expect(foldersOf(found, 'middle')).toEqual(['src/middleware']);
    expect(foldersOf(found, 'src')).toEqual(['src']);
    expect(foldersOf(found, 'src/mid')).toEqual(['src/middleware']);
    expect(foldersOf(found, '')).toEqual([]);

    expect(entriesFor('middle', found, [])).toEqual([
      { kind: 'folder', path: 'src/middleware' },
      ...found.map((path) => ({ kind: 'file', path })),
    ]);
    // A word of the editor's own comes first when it begins so.
    expect(entriesFor('ter', ['src/term.ts'], []).map((entry) => ('path' in entry ? entry.path : entry.label))).toEqual(
      ['Terminal', 'src/term.ts'],
    );
    // Before anything is typed: the open files, then what the editor can add.
    expect(entriesFor('', [], ['src/a.ts']).map((entry) => ('path' in entry ? entry.path : entry.label))).toEqual([
      'src/a.ts',
      'Problems',
      'Terminal',
      'Changes',
    ]);
    expect(entriesFor('zzz', [], ['src/a.ts'])).toEqual([]);
  });

  it('moves round the ends of a list', () => {
    expect(stepIn(3, 0, 1)).toBe(1);
    expect(stepIn(3, 2, 1)).toBe(0);
    expect(stepIn(3, 0, -1)).toBe(2);
    expect(stepIn(0, 0, 1)).toBe(0);
  });
});

describe('"/" in the message box', () => {
  const commands = [
    { name: 'explain', description: 'Explain what a file does', input: { hint: 'a file' } },
    { name: 'review', description: 'Review the changes' },
    { name: 'pre-review' },
  ];

  it('opens only when the message is a slash and a word, with the caret at its end', () => {
    expect(commandAt('/', 1)).toBe('');
    expect(commandAt('/rev', 4)).toBe('rev');
    expect(commandAt('/rev', 2)).toBeNull();
    expect(commandAt('/review now', 11)).toBeNull();
    expect(commandAt('see /rev', 8)).toBeNull();
    expect(commandAt('', 0)).toBeNull();
  });

  it('lists the commands that begin with what was typed, then those that hold it', () => {
    expect(commandsFor('', commands).map((command) => command.name)).toEqual(['explain', 'review', 'pre-review']);
    expect(commandsFor('re', commands).map((command) => command.name)).toEqual(['review', 'pre-review']);
    expect(commandsFor('EX', commands).map((command) => command.name)).toEqual(['explain']);
    expect(commandsFor('zzz', commands)).toEqual([]);
  });
});
