import { createSignal } from 'solid-js';
import { state } from './store';

/**
 * Moving a task to the folder of another project: a task started in the backend that turns out
 * to be about the frontend. The task screen, Home, Issues and the menu of a task ask for it
 * here; one dialog for the whole window (`MoveTaskDialog`) answers.
 */
export type MoveAsked = {
  taskId: string;
  /** The project the dialog opens on, or `ANOTHER_FOLDER`; the first other project when not said. */
  to?: string;
};
const [asked, setAsked] = createSignal<MoveAsked | null>(null);
export { asked as moveAsked, setAsked as setMoveAsked };

/** The choice of a folder that is no project yet: typed, or picked in the system's dialog. */
export const ANOTHER_FOLDER = '__another__';

/** Opens the dialog for a task, on a project or on another folder when one was picked already. */
export function askToMove(taskId: string, to?: string) {
  setAsked({ taskId, to });
}

/** Whether a task can be moved: it is known. Any folder on disk can take it, not only another project's. */
export function canMove(taskId: string) {
  return Boolean(state.tasks[taskId]);
}
