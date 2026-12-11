/**
 * What a tab says besides the name of its file. Two open files may share a name
 * (`api/wallets.py` and `service/wallets.py`): their tabs then write the folder in front of
 * the name, as little of it as tells them apart. The whole path is in the tab's tip. No drawing here, so it can be tested as it is.
 */

const parts = (path: string) => path.split('/').filter((part) => part !== '');

/** The last `count` folders a file is in, as they are written in front of its name. */
function folders(path: string, count: number): string {
  const above = parts(path).slice(0, -1);
  // A file at the top of the project is in no folder: "./" says so next to one of the same name further in.
  if (above.length === 0) return './';
  return `${above.slice(-count).join('/')}/`;
}

/**
 * For every open file: the folder its tab writes in front of the name, with the "/" that ends it,
 * or nothing when no other open file has its name.
 * Files of one name get as many folders as it takes for each to read differently.
 */
export function foldersToName(paths: string[]): Record<string, string | null> {
  const named: Record<string, string | null> = {};
  const byName = new Map<string, string[]>();
  for (const path of paths) {
    const name = parts(path).pop() ?? path;
    byName.set(name, [...(byName.get(name) ?? []), path]);
  }
  for (const alike of byName.values()) {
    if (alike.length < 2) {
      for (const path of alike) named[path] = null;
      continue;
    }
    const deepest = Math.max(...alike.map((path) => parts(path).length - 1), 1);
    let count = 1;
    while (count < deepest && new Set(alike.map((path) => folders(path, count))).size < alike.length) count += 1;
    for (const path of alike) named[path] = folders(path, count);
  }
  return named;
}
