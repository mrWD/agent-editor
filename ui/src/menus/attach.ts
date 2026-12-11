import type { MenuItem } from '../core/menu';

/**
 * What the "Attach" button under the conversation offers: everything that
 * can go with a message besides the words typed. Pure, so it can be checked
 * without a page.
 */

/** What is known of the task when the menu is asked for. */
export type AttachAbout = {
  /** The file in front in the editor, if one is open. */
  shown: string | null;
  /** How many problems the editor shows in that file, and in all. */
  problemsOfShown: number;
  problems: number;
  /** The terminals of the task that are drawn, by name, the one looked at last first. */
  terminals: string[];
  /** The task works in a folder with git, so it has changes and commits. */
  git: boolean;
};

/** What the items do. */
export type AttachDoes = {
  /** Opens the list of the project's files and folders over the message box. */
  projectFile: () => void;
  /** Opens the system's dialog for a file. */
  computerFile: () => void;
  /** The problems of one file, or of all with `null`. */
  problems: (only: string | null) => unknown;
  /** What the terminal at this place of `terminals` printed. */
  terminal: (index: number) => unknown;
  changes: () => unknown;
  /** Lists the commits of the task to pick one. */
  commit: () => unknown;
};

const baseName = (path: string) => path.split('/').pop() ?? path;

/** The items of the "Attach" button, from what is known of the task. */
export function attachItems(about: AttachAbout, does: AttachDoes): MenuItem[] {
  const noGit = about.git ? undefined : 'This task works in a folder without git';
  const items: MenuItem[] = [
    { group: 'open', label: 'A file or folder of the project…', keys: '@', run: does.projectFile },
    { group: 'open', label: 'A file from your computer…', run: does.computerFile },
  ];
  if (about.shown !== null) {
    const shown = about.shown;
    items.push({
      group: 'create',
      label: `The problems of ${baseName(shown)}`,
      disabled: about.problemsOfShown > 0 ? undefined : 'The editor shows no problem in it',
      run: () => does.problems(shown),
    });
  }
  items.push({
    group: 'create',
    label: 'All the problems the editor shows',
    disabled: about.problems > 0 ? undefined : 'The editor shows no problems',
    run: () => does.problems(null),
  });
  if (about.terminals.length === 0) {
    items.push({
      group: 'create',
      label: 'What the terminal printed',
      disabled: 'No terminal of this task has been opened',
      run: () => {},
    });
  }
  about.terminals.forEach((name, index) =>
    items.push({ group: 'create', label: `What ${name} printed`, run: () => does.terminal(index) }),
  );
  items.push({ group: 'edit', label: 'The changes so far', disabled: noGit, run: does.changes });
  items.push({ group: 'edit', label: 'A commit…', disabled: noGit, run: does.commit });
  return items;
}

/** The commits of a task as a menu to pick one from, newest first. */
export function commitItems(
  commits: { hash: string; short: string; subject: string }[],
  pick: (commit: { hash: string; short: string; subject: string }) => void,
): MenuItem[] {
  return commits.map((commit) => ({
    group: 'open',
    label: `${commit.short} ${commit.subject}`,
    run: () => pick(commit),
  }));
}
