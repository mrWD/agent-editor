import { describe, expect, it } from 'vitest';
import { canMoveInto, folderOf, foldersTo, inFolder, landsIn, nameOf } from './treeMove';

describe('paths in the tree', () => {
  it('are taken apart and put together', () => {
    expect(folderOf('src/middleware/rateLimit.ts')).toBe('src/middleware');
    expect(folderOf('README.md')).toBe('');
    expect(nameOf('src/middleware/rateLimit.ts')).toBe('rateLimit.ts');
    expect(nameOf('README.md')).toBe('README.md');
    expect(inFolder('src', 'app.ts')).toBe('src/app.ts');
    expect(inFolder('', 'app.ts')).toBe('app.ts');
  });

  it('name every folder on the way to a folder', () => {
    expect(foldersTo('src/middleware/deep')).toEqual(['src', 'src/middleware', 'src/middleware/deep']);
    expect(foldersTo('')).toEqual([]);
  });
});

describe('where something lands', () => {
  it('is the folder it was dropped on, or made in', () => {
    expect(landsIn({ path: 'app', isDir: true })).toBe('app');
    expect(landsIn({ path: 'src/middleware', isDir: true })).toBe('src/middleware');
  });

  it('is the folder of the file it was dropped on, or made beside', () => {
    expect(landsIn({ path: 'src/app.ts', isDir: false })).toBe('src');
    expect(landsIn({ path: 'README.md', isDir: false })).toBe('');
  });

  it('is the top folder on the empty ground of the tree', () => {
    expect(landsIn(null)).toBe('');
  });
});

describe('what can be moved where', () => {
  it('lets a file go into another folder and to the top', () => {
    expect(canMoveInto('src/app.ts', 'docs')).toBe(true);
    expect(canMoveInto('src/app.ts', '')).toBe(true);
    expect(canMoveInto('README.md', 'src/middleware')).toBe(true);
  });

  it('moves nothing to where it already is', () => {
    expect(canMoveInto('src/app.ts', 'src')).toBe(false);
    expect(canMoveInto('README.md', '')).toBe(false);
    expect(canMoveInto('src', '')).toBe(false);
  });

  it('keeps a folder out of itself and of what is inside it', () => {
    expect(canMoveInto('src', 'src')).toBe(false);
    expect(canMoveInto('src', 'src/middleware')).toBe(false);
    // A folder whose name only starts the same is another folder.
    expect(canMoveInto('src', 'src-old')).toBe(true);
  });
});
