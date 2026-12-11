import type { GitFile } from './store';

/**
 * What git says of a file since the last commit, as the tree of files shows
 * it: by the colour of the name and a letter after it. A folder takes the
 * mark of what it holds, the one that most needs looking at.
 */
export type GitMark = 'conflict' | 'modified' | 'added';

export type GitMarks = { files: Map<string, GitMark>; folders: Map<string, GitMark> };

/** Which mark is shown when a folder holds files of several: a conflict before a change, a change before a new file. */
const WEIGHT: Record<GitMark, number> = { conflict: 3, modified: 2, added: 1 };

/** The letter after the name, and what it means, said to who cannot see the colour. */
export const MARK_WORDS: Record<GitMark, { letter: string; says: string }> = {
  conflict: { letter: '!', says: 'In conflict: a merge left both sides in it' },
  modified: { letter: 'M', says: 'Changed since the last commit' },
  added: { letter: 'N', says: 'New: not in the last commit' },
};

export function gitMarks(files: Pick<GitFile, 'path' | 'kind' | 'conflict'>[]): GitMarks {
  const marks: GitMarks = { files: new Map(), folders: new Map() };
  for (const file of files) {
    const mark: GitMark = file.conflict ? 'conflict' : file.kind === 'added' ? 'added' : 'modified';
    // A deleted file has no row of its own; the folders it was in still say that something changed.
    if (file.kind !== 'deleted' || file.conflict) marks.files.set(file.path, mark);
    const parts = file.path.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const folder = parts.slice(0, depth).join('/');
      const had = marks.folders.get(folder);
      if (!had || WEIGHT[mark] > WEIGHT[had]) marks.folders.set(folder, mark);
    }
  }
  return marks;
}
