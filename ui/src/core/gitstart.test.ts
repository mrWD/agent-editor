import { describe, expect, it } from 'vitest';
import {
  connectLabel,
  fitsGithub,
  folderName,
  foundTone,
  ignoreLine,
  startLine,
  tickedLines,
  type BeforeStart,
} from './gitstart';

const before = (over: Partial<BeforeStart> = {}): BeforeStart => ({
  folder: '/Users/me/Projects/courses',
  branch: 'main',
  refusal: null,
  holder: null,
  hasIgnore: false,
  ignore: [
    { line: '__pycache__/', why: 'what Python compiled, made again on every run' },
    { line: 'venv/', why: 'a Python environment' },
  ],
  ...over,
});

describe('starting git', () => {
  it('says in one line what the press does, naming the folder and the branch', () => {
    expect(startLine(before())).toBe(
      'Runs git init in courses, on the branch main. No commit is made: every file shows as not committed, and the first commit is yours.',
    );
    expect(startLine(before({ folder: 'C:\\work\\shop\\', branch: 'trunk' }))).toContain(
      'in shop, on the branch trunk',
    );
    expect(folderName('/')).toBe('/');
  });

  it('says what happens to .gitignore, and nothing when there is nothing to say', () => {
    expect(ignoreLine(before(), 2)).toBe(
      'Written as .gitignore, 2 lines. You can edit the file before the first commit.',
    );
    expect(ignoreLine(before(), 1)).toContain('one line');
    expect(ignoreLine(before(), 0)).toBe('No .gitignore is written: all of this would go into the first commit.');
    expect(ignoreLine(before({ hasIgnore: true, ignore: [] }), 0)).toBe(
      'The .gitignore of this folder is kept as it is.',
    );
    expect(ignoreLine(before({ ignore: [] }), 0)).toBe('');
  });

  it('writes the lines that are ticked, in the order they were offered', () => {
    expect(tickedLines(before(), new Set())).toEqual(['__pycache__/', 'venv/']);
    expect(tickedLines(before(), new Set(['__pycache__/']))).toEqual(['venv/']);
    expect(tickedLines(before(), new Set(['venv/', '__pycache__/', 'gone']))).toEqual([]);
  });
});

describe('connecting a remote', () => {
  it('lets an address that did not answer be connected all the same, and says so on the button', () => {
    expect(connectLabel('empty', false)).toBe('Connect it');
    expect(connectLabel('commits', false)).toBe('Connect it');
    expect(connectLabel('unreachable', false)).toBe('Connect it anyway');
    expect(connectLabel('signIn', false)).toBe('Connect it anyway');
    expect(connectLabel('empty', true)).toBe('Change to this address');
    expect(connectLabel('unreachable', true)).toBe('Change to it anyway');
  });

  it('takes only an empty repository for plain good news', () => {
    expect(foundTone('empty')).toBe('good');
    expect(foundTone('commits')).toBe('warn');
    expect(foundTone('signIn')).toBe('warn');
  });

  it('knows which names GitHub takes', () => {
    expect(fitsGithub('shop-api_2.0')).toBe(true);
    expect(fitsGithub(' shop ')).toBe(true);
    for (const bad of ['', 'my shop', '-shop', '.hidden', 'owner/name', 'x'.repeat(101)]) {
      expect(fitsGithub(bad)).toBe(false);
    }
  });
});
