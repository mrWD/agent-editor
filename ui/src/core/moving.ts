import { createSignal } from 'solid-js';
import { state } from './store';

/**
 * Moving a task to the folder of another project: a task started in the backend that turns out
 * to be about the frontend. The task screen, Home, Issues and the menu of a task ask for it
 * here; one dialog for the whole window (`MoveTaskDialog`) answers.
 */
const [asked, setAsked] = createSignal<string | null>(null);
export { asked as moveAsked, setAsked as setMoveAsked };

/** Opens the dialog for a task. */
export function askToMove(taskId: string) {
  setAsked(taskId);
}

/** Whether a task can be moved at all: there is another project to move it to. */
export function canMove(taskId: string) {
  const task = state.tasks[taskId];
  return Boolean(task) && state.projects.some((project) => project.id !== task!.info.projectId);
}
