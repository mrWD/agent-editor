import { describe, expect, it } from 'vitest';
import { arrange, type MenuItem } from '../core/menu';
import {
  changedItems,
  folderFor,
  fullPath,
  groundItems,
  tabItems,
  tabsToClose,
  treeItems,
  type TabDoes,
  type TabFile,
  type TreeDoes,
} from './files';

const names = (items: MenuItem[]) => items.map((item) => item.label);
const byName = (items: MenuItem[], label: string) => {
  const found = items.find((item) => item.label === label);
  if (!found) throw new Error(`No item "${label}" among: ${names(items).join(', ')}`);
  return found;
};
/** A menu as a line of text: names of items, with "|" between two groups. */
const shape = (items: MenuItem[]) =>
  arrange(items)
    .map((row) => (row.kind === 'separator' ? '|' : row.item.label))
    .join(' ');

/** A tree that notes what it was asked to do. */
function tree(open = true) {
  const done: string[] = [];
  const does: TreeDoes = {
    open: (path) => done.push(`open ${path}`),
    create: (kind, at) => done.push(`new ${kind} in "${at}"`),
    rename: (entry) => done.push(`rename ${entry.path}`),
    askDelete: (path) => void done.push(`ask to delete ${path}`),
    foldAll: () => done.push('fold all'),
    anyOpen: () => open,
    keep: (path) => done.push(`keep ${path}`),
    undo: (path) => done.push(`undo ${path}`),
    findIn: (at) => done.push(`find in ${at}`),
    copy: (text) => done.push(`copy ${text}`),
  };
  return { done, does };
}

const cwd = '/work/shop';
const file = { path: 'src/app.ts', name: 'app.ts', isDir: false };
const folder = { path: 'src', name: 'src', isDir: true };

describe('paths', () => {
  it('are written the way the folder of the task is', () => {
    expect(fullPath('/work/shop', 'src/app.ts')).toBe('/work/shop/src/app.ts');
    expect(fullPath('/work/shop/', 'src/app.ts')).toBe('/work/shop/src/app.ts');
    expect(fullPath('C:\\work\\shop', 'src/app.ts')).toBe('C:\\work\\shop\\src\\app.ts');
    expect(fullPath('/work/shop', '')).toBe('/work/shop');
  });

  it('name the folder a new file goes into: the folder itself, or the one the file is in', () => {
    expect(folderFor(folder)).toBe('src');
    expect(folderFor(file)).toBe('src');
    expect(folderFor({ path: 'README.md', isDir: false })).toBe('');
  });
});

describe('the menu of the file tree', () => {
  it('lists a file: open, new, rename, the paths, folding, and delete last', () => {
    const { does } = tree();
    expect(shape(treeItems(file, { cwd, review: null }, does))).toBe(
      'Open | New file… New folder… | Rename… | Copy the path Copy the path from the project | Fold every folder | Delete…',
    );
  });

  it('offers the file or the folder for the message, where there is an agent to write to', () => {
    const { does } = tree();
    const added: string[] = [];
    const attach = (entry: { path: string; isDir: boolean }) => void added.push(`${entry.path} ${entry.isDir}`);
    expect(shape(treeItems(file, { cwd, review: null }, { ...does, attach }))).toBe(
      'Open | New file… New folder… | Rename… | Copy the path Copy the path from the project | Add to your message | Fold every folder | Delete…',
    );
    void byName(treeItems(folder, { cwd, review: null }, { ...does, attach }), 'Add to your message').run();
    expect(added).toEqual(['src true']);
    // By hand nobody is written to: the item is not there.
    expect(names(treeItems(file, { cwd, review: null }, does))).not.toContain('Add to your message');
  });

  it('has no "Open" for a folder: a press on it opens it already', () => {
    const { does } = tree();
    expect(names(treeItems(folder, { cwd, review: null }, does))).not.toContain('Open');
  });

  it('looks through one folder alone, from the menu of that folder', () => {
    const { does, done } = tree();
    const items = treeItems(folder, { cwd, review: null }, does);
    expect(shape(items)).toBe(
      'New file… New folder… | Rename… | Copy the path Copy the path from the project | Find in this folder… Fold every folder | Delete…',
    );
    byName(items, 'Find in this folder…').run();
    expect(done).toEqual(['find in src']);
    // A file is not a place to look in.
    expect(names(treeItems(file, { cwd, review: null }, does))).not.toContain('Find in this folder…');
  });

  it('does what its buttons do', () => {
    const { does, done } = tree();
    const items = treeItems(file, { cwd, review: null }, does);
    byName(items, 'Open').run();
    byName(items, 'New file…').run();
    byName(items, 'Rename…').run();
    byName(items, 'Copy the path').run();
    byName(items, 'Copy the path from the project').run();
    byName(items, 'Delete…').run();
    byName(treeItems(folder, { cwd, review: null }, does), 'New folder…').run();
    expect(done).toEqual([
      'open src/app.ts',
      'new file in "src"',
      'rename src/app.ts',
      'copy /work/shop/src/app.ts',
      'copy src/app.ts',
      // Never deleted at once: the row asks first.
      'ask to delete src/app.ts',
      'new folder in "src"',
    ]);
  });

  it('offers to keep or undo what the agent wrote in a file, and holds "Undo" back while the file has edits', () => {
    const { does } = tree();
    const review = { agentLines: 2, dirty: false, agentName: 'Claude' };
    const items = treeItems(file, { cwd, review }, does);
    expect(byName(items, 'Keep what Claude wrote').group).toBe('edit');
    expect(byName(items, 'Undo what Claude wrote')).toMatchObject({ group: 'danger', disabled: undefined });
    const edited = treeItems(file, { cwd, review: { ...review, dirty: true } }, does);
    expect(byName(edited, 'Undo what Claude wrote').disabled).toBe('Save your own edits first');
    // Nothing of the agent's in the file: nothing to keep or undo.
    expect(names(treeItems(file, { cwd, review: { ...review, agentLines: 0 } }, does))).not.toContain(
      'Keep what Claude wrote',
    );
  });

  it('says why nothing can be folded when no folder is open', () => {
    expect(byName(groundItems(cwd, tree(false).does), 'Fold every folder').disabled).toBe('No folder is open');
    expect(byName(groundItems(cwd, tree(true).does), 'Fold every folder').disabled).toBeUndefined();
  });

  it('offers the ground what belongs to the whole folder', () => {
    const { does, done } = tree();
    const items = groundItems(cwd, does);
    expect(shape(items)).toBe('New file… New folder… | Copy the path of the folder | Fold every folder');
    byName(items, 'New file…').run();
    byName(items, 'Copy the path of the folder').run();
    expect(done).toEqual(['new file in ""', 'copy /work/shop']);
  });
});

describe('the menu of the "Changed" list', () => {
  const does = { open: () => {}, keep: () => {}, undo: () => {}, copy: () => {} };
  const about = { cwd, dirty: false, agentName: 'Claude' };

  it('lists a changed file with what the agent wrote in it', () => {
    expect(shape(changedItems({ path: 'src/app.ts', exists: true, agentLines: 3 }, about, does))).toBe(
      'Open | Keep what Claude wrote | Copy the path Copy the path from the project | Undo what Claude wrote',
    );
  });

  it('lists a file that only the user changed without them', () => {
    expect(shape(changedItems({ path: 'src/app.ts', exists: true, agentLines: 0 }, about, does))).toBe(
      'Open | Copy the path Copy the path from the project',
    );
  });

  it('can only put back a file the agent deleted', () => {
    expect(shape(changedItems({ path: 'src/app.ts', exists: false, agentLines: 3 }, about, does))).toBe(
      'Put back | Copy the path Copy the path from the project',
    );
    expect(names(changedItems({ path: 'src/app.ts', exists: false, agentLines: 0 }, about, does))).not.toContain(
      'Put back',
    );
  });
});

describe('the menu of a tab', () => {
  const open: TabFile[] = [
    { path: 'a.ts', dirty: false, agentLines: 0 },
    { path: 'b.ts', dirty: true, agentLines: 0 },
    { path: 'c.ts', dirty: false, agentLines: 0 },
    { path: 'd.ts', dirty: true, agentLines: 0 },
  ];
  const about = { cwd, open, agentName: 'Claude', uncommitted: false };
  function tabs() {
    const done: string[] = [];
    const does: TabDoes = {
      save: (path) => done.push(`save ${path}`),
      close: async (path) => {
        // Closing takes a moment when the file is saved first; the next tab waits for it.
        await Promise.resolve();
        done.push(`close ${path}`);
      },
      keep: (path) => done.push(`keep ${path}`),
      undo: (path) => done.push(`undo ${path}`),
      showChanges: (path) => done.push(`changes of ${path}`),
      copy: (text) => done.push(`copy ${text}`),
    };
    return { done, does };
  }

  it('names the tabs each closing item closes', () => {
    expect(tabsToClose('this', 'b.ts', open)).toEqual(['b.ts']);
    expect(tabsToClose('others', 'b.ts', open)).toEqual(['a.ts', 'c.ts', 'd.ts']);
    expect(tabsToClose('right', 'b.ts', open)).toEqual(['c.ts', 'd.ts']);
    expect(tabsToClose('right', 'd.ts', open)).toEqual([]);
    expect(tabsToClose('saved', 'b.ts', open)).toEqual(['a.ts', 'c.ts']);
    expect(tabsToClose('all', 'b.ts', open)).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts']);
    // A tab that is gone meanwhile closes nothing by its place.
    expect(tabsToClose('right', 'gone.ts', open)).toEqual([]);
  });

  it('lists what can be done with the file, then how to close tabs', () => {
    expect(shape(tabItems(open[1]!, about, tabs().does))).toBe(
      'Save | Copy the path Copy the path from the project | ' +
        'Close Close the others Close the ones to the right Close the saved ones Close all',
    );
  });

  it('offers the file for the message, where there is an agent to write to', () => {
    const added: string[] = [];
    const items = tabItems(open[1]!, about, { ...tabs().does, attach: (path) => void added.push(path) });
    expect(shape(items)).toBe(
      'Save | Copy the path Copy the path from the project | Add to your message | ' +
        'Close Close the others Close the ones to the right Close the saved ones Close all',
    );
    void byName(items, 'Add to your message').run();
    expect(added).toEqual(['b.ts']);
  });

  it('gives up the unsaved edits of a file that has some', () => {
    const given: string[] = [];
    const does = { ...tabs().does, discard: (path: string) => void given.push(path) };
    const items = tabItems(open[1]!, about, does);
    expect(shape(items)).toBe(
      'Save Discard unsaved edits | Copy the path Copy the path from the project | ' +
        'Close Close the others Close the ones to the right Close the saved ones Close all',
    );
    void byName(items, 'Discard unsaved edits').run();
    expect(given).toEqual(['b.ts']);
    expect(byName(tabItems(open[0]!, about, does), 'Discard unsaved edits').disabled).toBe('Nothing to discard');
  });

  it('closes every tab the way its × does, one after another', async () => {
    const { does, done } = tabs();
    await byName(tabItems(open[1]!, about, does), 'Close the others').run();
    expect(done).toEqual(['close a.ts', 'close c.ts', 'close d.ts']);
    done.length = 0;
    await byName(tabItems(open[1]!, about, does), 'Close the ones to the right').run();
    await byName(tabItems(open[1]!, about, does), 'Close the saved ones').run();
    expect(done).toEqual(['close c.ts', 'close d.ts', 'close a.ts', 'close c.ts']);
    done.length = 0;
    await byName(tabItems(open[1]!, about, does), 'Close all').run();
    await byName(tabItems(open[1]!, about, does), 'Close').run();
    expect(done).toEqual(['close a.ts', 'close b.ts', 'close c.ts', 'close d.ts', 'close b.ts']);
  });

  it('says why an item has nothing to close', () => {
    const last = tabItems(open[3]!, about, tabs().does);
    expect(byName(last, 'Close the ones to the right').disabled).toBe('No file is open to the right');
    const alone = tabItems(open[1]!, { ...about, open: [open[1]!] }, tabs().does);
    expect(byName(alone, 'Close the others').disabled).toBe('No other file is open');
    expect(byName(alone, 'Close the saved ones').disabled).toBe('Every open file has edits that are not saved');
    expect(byName(alone, 'Close').disabled).toBeUndefined();
  });

  it('saves a file with edits, and says there is nothing to save in one without', () => {
    const { does, done } = tabs();
    expect(byName(tabItems(open[0]!, about, does), 'Save').disabled).toBe('Nothing to save');
    byName(tabItems(open[1]!, about, does), 'Save').run();
    expect(done).toEqual(['save b.ts']);
  });

  it('shows the changes of a file that is not committed, and what the agent wrote in it', () => {
    const { does, done } = tabs();
    const file = { path: 'a.ts', dirty: false, agentLines: 4 };
    const items = tabItems(file, { ...about, uncommitted: true }, does);
    expect(shape(items)).toBe(
      'Show its changes | Save Keep what Claude wrote | Copy the path Copy the path from the project | ' +
        'Close Close the others Close the ones to the right Close the saved ones Close all | Undo what Claude wrote',
    );
    byName(items, 'Show its changes').run();
    byName(items, 'Keep what Claude wrote').run();
    expect(done).toEqual(['changes of a.ts', 'keep a.ts']);
    expect(names(tabItems(file, about, does))).not.toContain('Show its changes');
  });
});
