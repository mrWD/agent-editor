import type { Stage } from './stages';

/**
 * Home as a board: four columns, by what a task needs. The same four are the groups of Home's list.
 *
 * - `needs`: the task waits for the user: an agent's question, failed checks, jobs to start, or
 *   simply the user's turn after the agent finished.
 * - `working`: an agent is at it, or others are (checks run on the host), or the user works on it
 *   by hand.
 * - `ready`: its request passed its checks and nothing stands in its way.
 * - `merged`: its request is merged, and the task, its working copy and its branch are still here.
 */
export type Column = 'needs' | 'working' | 'ready' | 'merged';

export const COLUMNS: readonly Column[] = ['needs', 'working', 'ready', 'merged'];

/** The column a task of a stage stands in. */
export function columnOf(stage: Stage): Column {
  switch (stage) {
    case 'needs':
    case 'turn':
      return 'needs';
    case 'running':
    case 'checks':
    case 'hand':
      return 'working';
    case 'ready':
      return 'ready';
    case 'merged':
      return 'merged';
  }
}

/** Where a stage stands inside its column: a question before a turn, an agent at work before checks, checks before work by hand. */
const WITHIN: Record<Stage, number> = { needs: 0, turn: 1, running: 0, checks: 1, hand: 2, ready: 0, merged: 0 };

/** The tasks of one column in the order they are shown: by stage first, and in the order given within a stage. */
export function inColumn<T>(column: Column, tasks: readonly T[], stageOf: (task: T) => Stage): T[] {
  return tasks
    .map((task, at) => ({ task, at, stage: stageOf(task) }))
    .filter((one) => columnOf(one.stage) === column)
    .sort((a, b) => WITHIN[a.stage] - WITHIN[b.stage] || a.at - b.at)
    .map((one) => one.task);
}

/** The least width an open column of the board reads at. */
export const LEAST_COLUMN = 204;
/** The width of a column that is folded to a rail. */
export const RAIL = 40;
/** The room between two columns. */
export const BOARD_GAP = 12;

/**
 * The columns that fold to a rail on a board of `width`: none while every column has its least
 * width. When some must fold, the ones with the fewest tasks fold first, and of two with as many
 * the one further right. A column the user unfolded (`pinned`, the latest first) stays open before
 * any other; at least one column is always open.
 */
export function foldedColumns(
  width: number,
  columns: readonly { id: string; count: number }[],
  pinned: readonly string[] = [],
): string[] {
  const all = columns.length;
  const needs = (open: number) => open * LEAST_COLUMN + (all - open) * RAIL + (all - 1) * BOARD_GAP;
  let open = all;
  while (open > 1 && needs(open) > width) open -= 1;
  if (open === all) return [];
  const rank = (id: string) => {
    const at = pinned.indexOf(id);
    return at === -1 ? pinned.length : at;
  };
  const kept = columns
    .map((column, at) => ({ ...column, at }))
    .sort((a, b) => rank(a.id) - rank(b.id) || b.count - a.count || a.at - b.at)
    .slice(0, open)
    .map((column) => column.id);
  return columns.filter((column) => !kept.includes(column.id)).map((column) => column.id);
}

/** One entry of an agent's plan, as the feed has it. */
export type PlanEntry = { content: string; status: string };

/**
 * How far an agent is along the plan it made for its turn: the step it is at, of how many, and
 * what that step is. `null` without a plan. With no step in progress, the step after the last one
 * done is the one it is at.
 */
export function planStep(
  entries: readonly PlanEntry[] | null | undefined,
): { at: number; of: number; done: number; now: string } | null {
  if (!entries || entries.length === 0) return null;
  const done = entries.filter((entry) => entry.status === 'completed').length;
  const going = entries.findIndex((entry) => entry.status === 'in_progress');
  const at = going !== -1 ? going : Math.min(done, entries.length - 1);
  return { at: at + 1, of: entries.length, done, now: entries[at]!.content.trim() };
}

/** The start of the day `at` is in, on this computer's clock. */
export function startOfDay(at: number): number {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

/** The start of the week `at` is in, a week beginning on Monday. */
export function startOfWeek(at: number): number {
  const day = new Date(startOfDay(at));
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  return day.getTime();
}

/** "frontend", "frontend and backend", "4 projects": the projects a count of tasks is in. */
export function projectsWords(names: readonly string[]): string {
  if (names.length === 0) return 'no project';
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.length} projects`;
}
