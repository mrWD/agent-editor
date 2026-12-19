import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitFile } from './store';
import {
  fileName,
  folderOfFile,
  keepFolded,
  keepListed,
  keptFolded,
  keptListed,
  linesOf,
  listedEmpty,
  listedRows,
  listedTitle,
  readListed,
} from './touched';

const file = (path: string, added: number, removed: number, kind: GitFile['kind'] = 'modified'): GitFile => ({
  path,
  kind,
  added,
  removed,
  binary: false,
  changes: 1,
});

const touched = [file('README.md', 1, 1), file('src/api.ts', 22, 0, 'added'), file('src/old.ts', 0, 9, 'deleted')];

describe('the list above the tree of the code view', () => {
  it('lists what the task changed, with whether each is open too', () => {
    expect(listedRows(touched, ['src/api.ts'], 'touched')).toEqual([
      { path: 'README.md', touched: touched[0], open: false },
      { path: 'src/api.ts', touched: touched[1], open: true },
      { path: 'src/old.ts', touched: touched[2], open: false },
    ]);
  });

  it('lists the open files in the order of their tabs, with what the task did to the ones it changed', () => {
    expect(listedRows(touched, ['package.json', 'README.md'], 'open')).toEqual([
      { path: 'package.json', touched: null, open: true },
      { path: 'README.md', touched: touched[0], open: true },
    ]);
  });

  it('lists both: the changed files first, then the other open ones, each file once', () => {
    expect(listedRows(touched, ['package.json', 'README.md', 'package.json'], 'both')).toEqual([
      { path: 'README.md', touched: touched[0], open: true },
      { path: 'src/api.ts', touched: touched[1], open: false },
      { path: 'src/old.ts', touched: touched[2], open: false },
      { path: 'package.json', touched: null, open: true },
    ]);
  });

  it('adds up the lines, and splits a path into its name and its folder', () => {
    expect(linesOf(touched)).toEqual({ added: 23, removed: 10 });
    expect(linesOf([])).toEqual({ added: 0, removed: 0 });
    expect(fileName('src/settings/security/Modal.tsx')).toBe('Modal.tsx');
    expect(folderOfFile('src/settings/security/Modal.tsx')).toBe('src/settings/security');
    expect(fileName('README.md')).toBe('README.md');
    expect(folderOfFile('README.md')).toBe('');
  });

  it('says what it holds, over the whole task or only what is not committed', () => {
    expect(listedTitle('touched', true)).toBe('Changed by this task');
    expect(listedTitle('touched', false)).toBe('Not committed');
    expect(listedTitle('open', true)).toBe('Open in the editor');
    expect(listedTitle('both', true)).toBe('Changed or open');
    expect(listedEmpty('open', true)).toBe('No file is kept open.');
    expect(listedEmpty('touched', true)).toBe('This task has not changed a file yet.');
    expect(listedEmpty('touched', false)).toBe('Every file is as in the last commit.');
  });
});

describe('the choice of what the list shows, kept across reloads', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  afterEach(() => {
    store.clear();
    vi.unstubAllGlobals();
  });

  it('reads back one of the three, and the changed files for anything else', () => {
    expect(readListed('open')).toBe('open');
    expect(readListed('both')).toBe('both');
    expect(readListed(null)).toBe('touched');
    expect(readListed('all')).toBe('touched');
  });

  it('keeps the choice and the fold, and keeps nothing for the first way', () => {
    vi.stubGlobal('localStorage', storage);
    expect(keptListed()).toBe('touched');
    keepListed('both');
    expect(keptListed()).toBe('both');
    keepListed('touched');
    expect(store.size).toBe(0);
    expect(keptFolded()).toBe(false);
    keepFolded(true);
    expect(keptFolded()).toBe(true);
    keepFolded(false);
    expect(store.size).toBe(0);
  });

  it('holds without storage', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('refused');
      },
      setItem: () => {
        throw new Error('refused');
      },
      removeItem: () => {
        throw new Error('refused');
      },
    });
    expect(keptListed()).toBe('touched');
    expect(keptFolded()).toBe(false);
    expect(() => keepListed('open')).not.toThrow();
    expect(() => keepFolded(true)).not.toThrow();
  });
});
