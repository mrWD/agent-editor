import type { JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { changesSoFar, problemsOfFiles, terminalOutput } from '../core/attached';
import { showCommit } from '../core/commits';
import { arrange, openMenu, openMenuAt } from '../core/menu';
import { problemsOf } from '../core/problems';
import { gitPatch, recentCommits, type Task } from '../core/store';
import { terminalsOf } from '../core/termText';
import { setWork, workOf } from '../core/work';
import { attachItems, commitItems } from '../menus/attach';
import { addFiles, addWaiting, sayAttachProblem, type TakesFiles } from './Attached';

/**
 * Adding to a message what the editor itself knows: the problems it shows,
 * what a terminal printed, the changes so far, a commit. Each is gathered at
 * the moment it is added, so what goes along is what was on screen then, and
 * the thing that waits above the message box says how much of it there is.
 */

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Adds the problems the editor shows: of one file, or of every file with `null`. */
export function attachProblems(taskId: string, only: string | null) {
  const thing = problemsOfFiles(problemsOf(taskId), only);
  if (thing) addWaiting(taskId, thing);
  else
    sayAttachProblem(
      taskId,
      only === null ? 'The editor shows no problems.' : `The editor shows no problem in ${only}.`,
    );
}

/** Adds what one of the task's terminals printed last: the one at `index`, counted from the one looked at last. */
export function attachTerminal(taskId: string, index = 0) {
  const terminal = terminalsOf(taskId)[index];
  if (!terminal) {
    sayAttachProblem(taskId, 'No terminal of this task has been opened. Open one under the code first.');
    return;
  }
  attachOutput(taskId, terminal.name, terminal.read());
}

/** Adds lines a terminal printed. Said in words when it printed nothing. */
export function attachOutput(taskId: string, name: string, lines: string[]) {
  const thing = terminalOutput(name, lines);
  if (thing) addWaiting(taskId, thing);
  else sayAttachProblem(taskId, `${name} has printed nothing yet.`);
}

/** Adds everything the task changed so far, as the core reads it from git now. */
export async function attachChanges(taskId: string) {
  try {
    addWaiting(taskId, changesSoFar(await gitPatch(taskId)));
  } catch (error) {
    sayAttachProblem(taskId, said(error));
  }
}

/** Shows a commit that went with a message in the Changes view of the task. */
export function openCommit(taskId: string, hash: string) {
  setWork(taskId, { lookBack: null });
  showCommit(taskId, hash);
  go(taskHref(taskId, 'changes'));
}

/** About as wide as the menu gets. It is not measured before it is shown. */
const MENU_ROOM = 340;

/** What the two menus of the button are called, for a screen reader. */
const MENUS = ['Add to your message', 'Commits of this task'];

/**
 * The one button for everything that can go with a message. It opens a menu:
 * a file or folder of the project, a file from the computer, and what the
 * editor knows. Pictures keep their short ways too: pasted or dropped into
 * the box, or picked in the dialog for a file.
 */
export function AttachButton(props: {
  task: Task;
  agent: TakesFiles;
  /** Opens the list of the project's files over the message box. */
  onProjectFile: () => void;
}): JSX.Element {
  let input: HTMLInputElement | undefined;
  let button: HTMLButtonElement | undefined;
  const taskId = () => props.task.info.id;
  // Whether a menu this button opened is open: said to a screen reader on the button.
  const expanded = () => {
    const open = openMenu();
    return open !== null && open.opener === button && MENUS.includes(open.label);
  };

  /**
   * Where the menu stands: over the button, from its left edge. Near the right edge of the window, where the
   * conversation usually is, it ends at the button's right edge instead of reaching out over the code.
   */
  const at = () => {
    const box = button!.getBoundingClientRect();
    const fits = box.left + MENU_ROOM <= window.innerWidth;
    return { x: fits ? box.left : box.right, y: box.top - 4 };
  };

  /** The commits of the task, to pick one: a second menu in place of the first. */
  const pickCommit = async (byKeys: boolean) => {
    const id = taskId();
    const { commits } = await recentCommits(id);
    if (commits.length === 0) throw new Error('There is no commit here yet.');
    openMenuAt({
      ...at(),
      rows: arrange(commitItems(commits, (commit) => addWaiting(id, { kind: 'commit', ...commit }))),
      label: MENUS[1]!,
      byKeys,
      opener: button ?? null,
    });
  };

  const open = (event: MouseEvent) => {
    const id = taskId();
    // A press of Enter or Space arrives as a click without a pointer: the menu then takes the keyboard at once.
    const byKeys = event.detail === 0;
    const terminals = terminalsOf(id);
    const shown = workOf(id).shown;
    const problems = problemsOf(id);
    openMenuAt({
      ...at(),
      rows: arrange(
        attachItems(
          {
            shown,
            problemsOfShown: problems.filter((problem) => problem.path === shown).length,
            problems: problems.length,
            terminals: terminals.map((terminal) => terminal.name),
            git: props.task.info.branch !== null,
          },
          {
            projectFile: props.onProjectFile,
            computerFile: () => input?.click(),
            problems: (only) => attachProblems(id, only),
            terminal: (index) => attachTerminal(id, index),
            changes: () => attachChanges(id),
            commit: () => pickCommit(byKeys),
          },
        ),
      ),
      label: MENUS[0]!,
      byKeys,
      opener: button ?? null,
    });
  };

  return (
    <>
      <input
        ref={input}
        type="file"
        class="sr-only"
        multiple
        tabindex="-1"
        aria-label="Files to add to your message"
        onChange={(event) => {
          void addFiles(taskId(), [...(event.currentTarget.files ?? [])], props.agent);
          event.currentTarget.value = '';
        }}
      />
      <button
        ref={button}
        type="button"
        class="btn ghost attach"
        aria-haspopup="menu"
        aria-expanded={expanded()}
        title="Add a file, a folder, a picture or what the editor knows to your message. In the message, @ finds a file of the project."
        onClick={open}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M13 7.5l-5.2 5.2a3.2 3.2 0 01-4.5-4.5l5.6-5.6a2.1 2.1 0 013 3L6.400 11.100a1 1 0 01-1.500-1.400L9.800 4.800" />
        </svg>
        Attach
      </button>
    </>
  );
}
