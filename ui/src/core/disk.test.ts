import { describe, expect, it } from 'vitest';
import { filesToRead, foldersToRead, oneAtATime } from './disk';

describe('what a batch of changes on disk says about the tree', () => {
  it('names the folders that are read and list other entries now', () => {
    const read = ['', 'src', 'src/deep'];
    expect(foldersToRead({ folders: ['src', 'node_modules/chalk'], all: false }, read)).toEqual(['src']);
    expect(foldersToRead({ folders: [''], all: false }, read)).toEqual(['']);
    expect(foldersToRead({ folders: ['docs'], all: false }, read)).toEqual([]);
  });

  it('names every folder that is read when more happened than a batch names', () => {
    expect(foldersToRead({ folders: [], all: true }, ['', 'src'])).toEqual(['', 'src']);
  });
});

describe('what a batch of changes on disk says about the open files', () => {
  const open = ['src/a.ts', 'src/deep/b.ts', 'README.md'];

  it('names the files that were touched', () => {
    expect(filesToRead({ paths: ['src/a.ts', 'src/c.ts'], all: false }, open)).toEqual(['src/a.ts']);
  });

  it('names the files inside a folder that was touched, and no file that only starts like it', () => {
    expect(filesToRead({ paths: ['src/deep'], all: false }, open)).toEqual(['src/deep/b.ts']);
    expect(filesToRead({ paths: ['src/dee'], all: false }, open)).toEqual([]);
  });

  it('names them all after a flood', () => {
    expect(filesToRead({ paths: [], all: true }, open)).toEqual(open);
  });
});

describe('reading a folder one run at a time', () => {
  it('runs once more, not once for each time it was asked meanwhile', async () => {
    const runs: string[] = [];
    /** Lets the run of a key that is under way end. */
    const gates = new Map<string, () => void>();
    const read = oneAtATime(async (key) => {
      runs.push(key);
      await new Promise<void>((resolve) => gates.set(key, resolve));
    });
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    const first = read('src');
    void read('src');
    void read('src');
    // Another folder does not wait for this one.
    void read('docs');
    expect(runs).toEqual(['src', 'docs']);

    gates.get('src')!();
    await tick();
    expect(runs).toEqual(['src', 'docs', 'src']);
    gates.get('src')!();
    gates.get('docs')!();
    await first;
    expect(runs).toEqual(['src', 'docs', 'src']);
  });

  it('goes on after a run that failed', async () => {
    let runs = 0;
    const read = oneAtATime(async () => {
      runs += 1;
      throw new Error('gone');
    });
    await read('src');
    await read('src');
    expect(runs).toBe(2);
  });
});
