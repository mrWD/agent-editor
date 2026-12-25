import { describe, expect, it } from 'vitest';
import { filesToRead, foldersToRead, inRounds, oneAtATime } from './disk';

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

describe('reading several folders in rounds', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Folders whose readings end when the test says so, and what was shown, one list for each change of the screen. */
  function tree() {
    const asked: string[] = [];
    const gates = new Map<string, { end: () => void; fail: () => void }>();
    const shown: string[][] = [];
    let now: string[] = [];
    const readTogether = inRounds(
      (key) => {
        asked.push(key);
        return new Promise((resolve, reject) => {
          gates.set(key, { end: () => resolve(() => now.push(key)), fail: () => reject(new Error('gone')) });
        });
      },
      (all) => {
        now = [];
        all();
        shown.push(now);
      },
    );
    return { asked, gates, shown, readTogether };
  }

  it('shows what was asked for in one go as one change, whichever is read first', async () => {
    const { asked, gates, shown, readTogether } = tree();
    // A move opens the folder the file went to, and has the others read again.
    readTogether(['src']);
    readTogether(['', 'src']);
    await tick();
    expect(asked).toEqual(['src', '']);
    gates.get('src')!.end();
    await tick();
    expect(shown).toEqual([]);
    gates.get('')!.end();
    await tick();
    expect(shown).toEqual([['src', '']]);
  });

  it('reads what is asked for meanwhile in one more round, however often it is asked', async () => {
    const { asked, gates, shown, readTogether } = tree();
    readTogether(['src']);
    await tick();
    readTogether(['src']);
    readTogether(['src', 'docs']);
    await tick();
    expect(asked).toEqual(['src']);
    gates.get('src')!.end();
    await tick();
    expect(asked).toEqual(['src', 'src', 'docs']);
    gates.get('src')!.end();
    gates.get('docs')!.end();
    await tick();
    expect(shown).toEqual([['src'], ['src', 'docs']]);
    // And what is asked for after the last round starts a new one.
    readTogether(['docs']);
    await tick();
    expect(asked).toEqual(['src', 'src', 'docs', 'docs']);
  });

  it('shows the others when one cannot be read', async () => {
    const { gates, shown, readTogether } = tree();
    readTogether(['src', 'docs']);
    await tick();
    gates.get('src')!.fail();
    gates.get('docs')!.end();
    await tick();
    expect(shown).toEqual([['docs']]);
  });
});
