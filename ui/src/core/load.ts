import { createSignal } from 'solid-js';
import { core } from './client';

/**
 * The load of the computer and the limit the user set for it.
 *
 * The core measures and decides; this keeps what it says for the header to
 * show, and holds the words the numbers are said in.
 */

/** A task the editor is holding back until the load falls. */
export type HeldTask = {
  taskId: string;
  title: string;
  /** Its commands run in the system's background class. */
  slowed: boolean;
  /** Its next turn does not begin. */
  held: boolean;
  since: number;
  /** What it took of the machine when it was first held back, in percent. */
  share: number;
  /** The numbers behind the step, in words. */
  why: string;
  /** What it is held back for: the processor, the computer's memory, or Docker's. */
  of: 'processor' | 'memory' | 'docker';
};

/** One pool of memory: the computer's, or the one Docker has for its containers. */
export type MemoryPool = {
  of: 'memory' | 'docker';
  /** How much of it is taken, in percent. */
  used: number;
  over: boolean;
  /** What each task holds of it, the heaviest first. */
  tasks: { taskId: string; title: string; share: number }[];
  other: number;
};

export type Load = {
  /** Percent of all processors together; `null` when the user set no limit. */
  limit: number | null;
  /** False on a system the editor cannot measure; `note` says why. */
  available: boolean;
  note: string | null;
  /** How many seconds the load is averaged over. */
  window: number;
  /** How busy the whole machine is, in percent; `null` until it was measured. */
  busy: number | null;
  /** What each task's processes take, the heaviest first. */
  tasks: { taskId: string; title: string; share: number }[];
  /** Everything on the computer that is not a task of the editor. */
  other: number | null;
  over: boolean;
  /** For how many seconds the load has been over the limit. */
  overFor: number | null;
  /** True while the editor starts nothing new by itself. */
  holdingNew: boolean;
  /** What waits for the load to fall, by name: automations. */
  waiting: string[];
  held: HeldTask[];
  /** The tasks whose agent was asked to lighten the load in this overload. */
  asked: string[];
  /** Why the editor takes no further step although the load is over the limit. */
  stuck: string | null;
  /** Memory: the limit on it, and how full each pool is. No pools until it was measured. */
  memory: { limit: number | null; over: boolean; pools: MemoryPool[] };
  /** What the editor goes by right now: of what has a limit, what is furthest over it. */
  driving: 'processor' | 'memory' | 'docker' | null;
  /**
   * The battery: whether the computer runs on it (`null` when that is not known), whether the limit
   * on the processor is lower then, by how many points, and the limit as it was set. `limit` above
   * is the one that counts right now.
   */
  battery: { on: boolean | null; lowers: boolean; by: number; set: number | null };
  /** The tasks the user marked as important: their turn to be held back comes last. */
  important: string[];
};

/** The limit on memory as Settings shows it. */
export type MemoryLimit = { limit: number | null; available: boolean; note: string | null; lowest: number };

/** The limit as Settings shows it. */
export type CpuLimit = {
  limit: number | null;
  available: boolean;
  note: string | null;
  /** Whether this system can slow a process down and put it back. */
  canSlow: boolean;
  window: number;
  /** The lowest limit that can be set. */
  lowest: number;
  /** Whether the limit is lower while the computer runs on its battery, and by how many points. */
  onBattery: boolean;
  lowerBy: number;
};

const [load, setLoad] = createSignal<Load | null>(null);
export { load };

let watching = false;

/** Keeps the load current: asked for when the connection opens, then told by the core. Call once. */
export function watchLoad() {
  if (watching) return;
  watching = true;
  const ask = () =>
    core
      .request<Load>('load.get')
      .then(setLoad)
      .catch(() => {});
  core.onEvent((event) => {
    if (event.event === 'link.open') void ask();
    else if (event.event === 'load.changed') setLoad(event.data as Load);
  });
}

/** Lets a task go on although the load is over the limit. It is not held again while the overload lasts. */
export function releaseTask(taskId: string) {
  return core.request<Load>('load.release', { taskId }).then(setLoad);
}

/** Marks a task as one that matters, or takes the mark away: its turn to be held back comes last. */
export function setImportant(taskId: string, on: boolean) {
  return core.request<Load>('load.important', { taskId, on }).then(setLoad);
}

/** The task as it is held back right now, if it is. */
export function heldOf(state: Load | null, taskId: string): HeldTask | undefined {
  return state?.held.find((held) => held.taskId === taskId);
}

// ----- the limit, as Settings offers it -----

/** The limits offered by name; any other number is "another number". */
export const LIMITS = [50, 70, 90] as const;
export type LimitChoice = 'off' | '50' | '70' | '90' | 'own';

export function choiceOf(limit: number | null): LimitChoice {
  if (limit === null) return 'off';
  return (LIMITS as readonly number[]).includes(limit) ? (String(limit) as LimitChoice) : 'own';
}

/** Reads a limit the user typed: the number, or what is wrong with it in words. */
export function readLimit(text: string, lowest: number): number | string {
  const typed = text.trim().replace(/\s*%$/, '');
  if (!/^\d+$/.test(typed)) return 'A limit is a whole number of percent.';
  const limit = Number(typed);
  if (limit < lowest || limit > 100) return `A limit is between ${lowest} and 100 percent.`;
  return limit;
}

// ----- the words -----

/** What a pool of memory is called. */
export const POOL_NAMES: Record<MemoryPool['of'], string> = {
  memory: 'the memory of this computer',
  docker: 'the memory Docker has for its containers',
};

/** The processor's load and limit, as "72% / 70%". `null` when it has no limit or was not measured yet. */
export function processorText(state: Load | null): string | null {
  if (!state || state.limit === null || state.busy === null) return null;
  return `${state.busy}% / ${state.limit}%`;
}

/** The fullest pool of memory: the one the limit is felt in first. `null` without a limit or a measurement. */
export function fullest(state: Load | null): MemoryPool | null {
  if (!state || state.memory.limit === null) return null;
  return state.memory.pools.reduce<MemoryPool | null>(
    (most, pool) => (most && most.used >= pool.used ? most : pool),
    null,
  );
}

/** Memory in the header, as "mem 90% / 80%". */
export function memoryText(state: Load | null): string | null {
  const pool = fullest(state);
  return pool ? `mem ${pool.used}% / ${state!.memory.limit}%` : null;
}

/** What the header shows: each load with its limit. `null` when there is nothing to show yet. */
export function chipText(state: Load | null): string | null {
  const parts = [processorText(state), memoryText(state)].filter((part) => part !== null);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** Whether anything that has a limit is over it. */
export function anyOver(state: Load): boolean {
  return state.over || state.memory.over;
}

const tasksWord = (count: number) => (count === 1 ? '1 task' : `${count} tasks`);

/** How many tasks are held back, as the header says it next to the numbers. `null` for none. */
export function heldWord(state: Load): string | null {
  return state.held.length > 0 ? `${state.held.length} held` : null;
}

/** The same in a full sentence, for whoever cannot see the colours. */
export function chipLabel(state: Load): string {
  const parts: string[] = [];
  if (processorText(state)) parts.push(`Processor: ${state.busy}% busy, your limit is ${state.limit}%.`);
  const pool = fullest(state);
  if (pool) parts.push(`Memory: ${pool.used}% taken, your limit is ${state.memory.limit}%.`);
  if (anyOver(state)) parts.push('Over the limit.');
  if (state.held.length > 0) parts.push(`${tasksWord(state.held.length)} held back by the editor.`);
  return parts.join(' ');
}

/** What is being done to a task that is held back. */
export function heldHow(held: Pick<HeldTask, 'slowed' | 'held'>): string {
  if (held.slowed && held.held) return 'Slowed down, and its next turn waits';
  if (held.slowed) return 'Slowed down';
  return 'Its next turn waits';
}

/** One line under the numbers: where things stand. */
export function standing(state: Load): string {
  if (chipText(state) === null) return '';
  const limits = [processorText(state) ? state.limit : null, fullest(state) ? state.memory.limit : null];
  if (limits.every((limit) => limit === null || limit >= 100)) {
    return 'A limit of 100% limits nothing: the load is only shown.';
  }
  if (anyOver(state)) {
    const how = state.overFor !== null && state.overFor > 0 ? ` for ${lasting(state.overFor)}` : '';
    return `Over your limit${how}. A short burst is no reason to act; a lasting one is answered one step at a time.`;
  }
  if (state.held.length > 0 || state.holdingNew) {
    return 'Back under your limit. What was held back is let go one task at a time.';
  }
  return 'Under your limit.';
}

/** What the battery does to the limit right now, in a sentence. `null` when it does nothing. */
export function batteryNote(state: Load): string | null {
  const { on, lowers, set } = state.battery;
  if (!on || !lowers || set === null || state.limit === null || state.limit >= set) return null;
  return `On battery: your limit of ${set}% is ${state.limit}% for now.`;
}

/** A number of seconds as it is read. */
export function lasting(seconds: number): string {
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}
