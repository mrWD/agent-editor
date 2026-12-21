import { go, taskHref } from '../app/router';
import { copyText } from '../core/clipboard';
import type { MenuItem } from '../core/menu';
import { stageOfTask } from '../core/requests';
import type { Stage } from '../core/stages';
import { askToMove, canMove } from '../core/moving';
import { archiveTask, cancelTurn, cleanUpTask, setProjectFilter, state, type Project, type Task } from '../core/store';

/**
 * What a right click offers on a task and on a project, wherever they are
 * listed: the stages of Home, the projects rail and its open dock, and any
 * link to a task elsewhere.
 */

/** What the items of a task do. The defaults are what the buttons of Home and of the task screen do. */
export type TaskDoes = {
  go: (href: string) => void;
  copy: (text: string) => unknown;
  stop: (taskId: string) => unknown;
  archive: (taskId: string) => unknown;
  cleanUp: (taskId: string) => unknown;
  /** Opens the dialog that moves the task to another project's folder; `null` where there is none to move it to. */
  move: ((taskId: string) => unknown) | null;
  /** "Merge and finish", where the list the task is in offers it. */
  finish?: (task: Task) => unknown;
};

const taskDoes: TaskDoes = {
  go,
  copy: copyText,
  stop: cancelTurn,
  archive: archiveTask,
  cleanUp: cleanUpTask,
  move: askToMove,
};

/**
 * The items of one task. What ends a task follows what Home offers for its
 * stage: a task whose turn it is can be archived, a merged one cleaned up,
 * one that is ready merged and finished. A task that is still running is
 * stopped first.
 */
export function taskItems(
  task: Pick<Task, 'info'>,
  stage: Stage,
  does: Partial<TaskDoes> = {},
  onScreen: string | null = null,
): MenuItem[] {
  const act = { ...taskDoes, ...does };
  const { id, title, branch, state: now } = task.info;
  const items: MenuItem[] = [];
  if (onScreen !== id) items.push({ group: 'open', label: 'Open', run: () => act.go(taskHref(id)) });
  items.push({ group: 'open', label: 'Open its changes', run: () => act.go(taskHref(id, 'changes')) });
  if (now === 'running' || now === 'waiting_permission') {
    items.push({ group: 'edit', label: 'Stop this turn', run: () => act.stop(id) });
  }
  const move = act.move;
  if (move && stage !== 'merged' && canMove(id)) {
    items.push({ group: 'edit', label: 'Move to another folder…', run: () => move(id) });
  }
  items.push({ group: 'clipboard', label: 'Copy the title', run: () => act.copy(title) });
  if (branch) items.push({ group: 'clipboard', label: 'Copy the name of its branch', run: () => act.copy(branch) });
  if (stage === 'ready' && act.finish) {
    const finish = act.finish;
    items.push({ group: 'danger', label: 'Merge and finish', run: () => finish(task as Task) });
  }
  if (stage === 'merged') items.push({ group: 'danger', label: 'Clean up', run: () => act.cleanUp(id) });
  if (stage === 'turn') items.push({ group: 'danger', label: 'Archive', run: () => act.archive(id) });
  return items;
}

/** What the items of a project do. */
export type ProjectDoes = {
  /** Shows Home with the tasks of one project only. */
  showOnHome: (projectId: string) => void;
  copy: (text: string) => unknown;
  /** Opens the form that puts the project into a folder of the dock. */
  move?: (projectId: string) => void;
};

const projectDoes: ProjectDoes = {
  showOnHome: (projectId) => {
    setProjectFilter(projectId);
    go('#/');
  },
  copy: copyText,
};

/** The items of one project. */
export function projectItems(
  project: Pick<Project, 'id' | 'name' | 'path' | 'folder'>,
  does: Partial<ProjectDoes> = {},
): MenuItem[] {
  const act = { ...projectDoes, ...does };
  const items: MenuItem[] = [
    { group: 'open', label: 'Show only its tasks on Home', run: () => act.showOnHome(project.id) },
  ];
  if (act.move) {
    const move = act.move;
    items.push({
      group: 'edit',
      label: project.folder ? 'Move to another folder…' : 'Put into a folder…',
      run: () => move(project.id),
    });
  }
  items.push({ group: 'clipboard', label: 'Copy the path of its folder', run: () => act.copy(project.path) });
  return items;
}

/** The id of the task a link leads to: `#/task/<id>` or `#/task/<id>/<view>`. */
export function taskIdIn(href: string): string | null {
  return /^#\/task\/([^/?#]+)/.exec(href)?.[1] ?? null;
}

/** The task that was clicked: a link to it, or a row that is marked as its row. */
export function taskAt(target: EventTarget | null): Task | null {
  const el = target instanceof Element ? target : null;
  if (!el) return null;
  const marked = el.closest<HTMLElement>('[data-menu-task]')?.dataset.menuTask;
  const link = el.closest('a[href^="#/task/"]')?.getAttribute('href');
  const id = marked ?? (link ? taskIdIn(link) : null);
  return id ? (state.tasks[id] ?? null) : null;
}

/** The project that was clicked: an element marked as its place on the rail or in the dock. */
export function projectAt(target: EventTarget | null): Project | null {
  const el = target instanceof Element ? target : null;
  const id = el?.closest<HTMLElement>('[data-menu-project]')?.dataset.menuProject;
  return id ? (state.projects.find((project) => project.id === id) ?? null) : null;
}

/**
 * The items for a click in a list of tasks and projects: a task when the
 * click was on one, else the project it was in. Empty when it was on neither.
 */
export function listItems(
  target: EventTarget | null,
  does: { task?: Partial<TaskDoes>; project?: Partial<ProjectDoes>; onScreen?: string | null } = {},
): { items: MenuItem[]; label: string } {
  const task = taskAt(target);
  if (task) {
    return { items: taskItems(task, stageOfTask(task), does.task, does.onScreen ?? null), label: task.info.title };
  }
  const project = projectAt(target);
  if (project) return { items: projectItems(project, does.project), label: project.name };
  return { items: [], label: '' };
}
