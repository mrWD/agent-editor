/**
 * What is suggested while the name of a new file is typed in the tree: the
 * rest of a name the project already uses somewhere else, or the ending the
 * files of the folder have.
 *
 * The suggestion is the text shown after what was typed. Tab takes it into
 * the box, Enter makes the file under the whole name, and it goes away when a
 * dot is typed: from there on the user is writing the ending themselves.
 */

/** Names that are whole without an ending: nothing is added to them. */
const WHOLE = new Set([
  'makefile',
  'dockerfile',
  'containerfile',
  'license',
  'licence',
  'readme',
  'procfile',
  'gemfile',
  'rakefile',
  'jenkinsfile',
  'vagrantfile',
  'brewfile',
  'justfile',
  'caddyfile',
  'codeowners',
  'notice',
  'authors',
  'changelog',
  'contributing',
  'copying',
  'version',
]);

/** How many letters are typed before a whole name is suggested. Fewer would fit too many names. */
export const NAME_AFTER = 3;

/** The ending of a file's name with its dot (".py"), or `null` for a name without one and for a name that is only a dot and letters (".env"). */
export function endingOf(name: string): string | null {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : null;
}

/** The ending most files of a folder have, by their names. The first one seen wins a tie. `null`: no file there has one. */
export function usualEnding(names: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const name of names) {
    const ending = endingOf(name);
    if (ending) counts.set(ending, (counts.get(ending) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [ending, count] of counts) if (best === null || count > counts.get(best)!) best = ending;
  return best;
}

/**
 * The names of files that are somewhere else in the project, the ones used most first: `paths` are
 * paths of the project, `folder` is where the new file is made. A name the folder has already is
 * left out by `suggestion`, which knows the folder's names.
 */
export function namesElsewhere(paths: readonly string[], folder: string): string[] {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const cut = path.lastIndexOf('/');
    if ((cut < 0 ? '' : path.slice(0, cut)) === folder) continue;
    const name = path.slice(cut + 1);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.keys()].sort(
    (a, b) => counts.get(b)! - counts.get(a)! || a.length - b.length || (a < b ? -1 : a > b ? 1 : 0),
  );
}

/**
 * What is shown after `typed`, or "" for nothing.
 *
 * `inFolder` are the names the folder has, `ending` is the ending its files usually have, and
 * `elsewhere` are names used in other folders, best first (see `namesElsewhere`).
 */
export function suggestion(
  typed: string,
  inFolder: readonly string[],
  ending: string | null,
  elsewhere: readonly string[],
): string {
  // Nothing typed, a path, or a dot: the user is writing the ending, or a name like ".env".
  if (typed === '' || typed !== typed.trim() || typed.includes('.') || typed.includes('/')) return '';
  const lower = typed.toLowerCase();
  if (typed.length >= NAME_AFTER) {
    const whole = elsewhere.find(
      (name) => name.length > typed.length && name.toLowerCase().startsWith(lower) && !inFolder.includes(name),
    );
    // The letters stay as they were typed; the rest of the name follows them.
    if (whole) return whole.slice(typed.length);
  }
  return ending && !WHOLE.has(lower) ? ending : '';
}
