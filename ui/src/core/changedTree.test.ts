import { describe, expect, it } from 'vitest';
import { changedTree, foldersOf, type ChangedNode } from './changedTree';

/** A tree as lines of text, each level two spaces in, a folder with "/" after its name. */
function drawn(tree: ChangedNode<{ path: string }>[], depth = 0): string[] {
  return tree.flatMap((node) =>
    node.kind === 'folder'
      ? [`${'  '.repeat(depth)}${node.name}/`, ...drawn(node.children, depth + 1)]
      : [`${'  '.repeat(depth)}${node.name}`],
  );
}
const files = (...paths: string[]) => paths.map((path) => ({ path }));

describe('changedTree', () => {
  it('puts files into their folders, folders first and each level by name', () => {
    const tree = changedTree(
      files(
        'main.py',
        'app/service/wallets.py',
        'app/schemas.py',
        'app/api/v1/wallets.py',
        'app/api/v1/operations.py',
        'app/repository/wallets.py',
        'requirements.txt',
        'app/service/operations.py',
      ),
    );
    expect(drawn(tree)).toEqual([
      'app/',
      '  api/v1/',
      '    operations.py',
      '    wallets.py',
      '  repository/',
      '    wallets.py',
      '  service/',
      '    operations.py',
      '    wallets.py',
      '  schemas.py',
      'main.py',
      'requirements.txt',
    ]);
  });

  it('writes a folder that holds one folder and nothing else on one row with it', () => {
    expect(drawn(changedTree(files('src/main/java/com/shop/Wallet.java')))).toEqual([
      'src/main/java/com/shop/',
      '  Wallet.java',
    ]);
    // A file beside the inner folder ends the row there.
    expect(drawn(changedTree(files('src/a/b/c.ts', 'src/a/d.ts')))).toEqual(['src/a/', '  b/', '    c.ts', '  d.ts']);
  });

  it('gives every node the whole path, and a file the thing it stands for', () => {
    const tree = changedTree([{ path: 'app/api/v1/wallets.py', lines: 3 }]);
    const folder = tree[0]!;
    expect(folder).toMatchObject({ kind: 'folder', name: 'app/api/v1', path: 'app/api/v1' });
    expect(folder.kind === 'folder' && folder.children[0]).toMatchObject({
      kind: 'file',
      name: 'wallets.py',
      path: 'app/api/v1/wallets.py',
      file: { lines: 3 },
    });
  });

  it('lists the folders of a tree, and has none for files at the top alone', () => {
    expect(foldersOf(changedTree(files('app/api/v1/a.py', 'app/b.py', 'docs/c.md')))).toEqual([
      'app',
      'app/api/v1',
      'docs',
    ]);
    expect(foldersOf(changedTree(files('a.py', 'b.py')))).toEqual([]);
    expect(changedTree([])).toEqual([]);
  });
});
