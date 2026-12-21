import { createEffect, on, onCleanup } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { core } from './client';
import { gitDiffOver, state, type FileDiff, type GitFile, type StartedRace, type Task, type TaskState } from './store';

/** How the checks of one entrant stand: lines of "Done when" that are done, of how many. */
export type RaceChecks = { done: number; total: number; failed: number; running: number };

/** How the tests of one entrant went, the last time each was run here. */
export type RaceTests = { passed: number; failed: number };

/** What another entrant said when it was asked to review this one's result. */
export type RaceReview = { taskId: string; agentName: string; at: number; said: string | null; done: boolean };

/** The dependencies an entrant's change adds, read from the files that declare them. */
export type RaceDependencies = {
  added: { name: string; file: string }[];
  /** Files of that kind it changed that are not read here, such as a Gemfile. */
  unread: string[];
};

/** One agent's task in a race, as the Compare view shows it. */
export type Entrant = {
  taskId: string;
  agentId: string;
  agentName: string;
  short: string | null;
  state: TaskState;
  startedAt: number | null;
  endedAt: number | null;
  /** From its first message to the end of its last turn. `null` while no turn has ended. */
  ms: number | null;
  /** The first paragraph of what its agent said last. */
  said: string | null;
  added: number;
  removed: number;
  /** The files its branch changed, committed or not. */
  files: GitFile[];
  checks: RaceChecks | null;
  /** `null` until a test was run in its copy. */
  tests: RaceTests | null;
  /** What its own turns cost, as its agent reported it. `null` when the agent tells no cost. */
  cost: number | null;
  dependencies: RaceDependencies;
  /** Set aside by the user: its copy of the code is kept and it can be brought back. */
  archived: boolean;
  reviews: RaceReview[];
  /** Why its changes could not be read. */
  problem: string | null;
};

/** One reason an agent gave for its pick: for it, a doubt, or neither. */
export type JudgeReason = { kind: 'for' | 'doubt' | 'plain'; text: string };

/** The agent asked to pick the best result, and what it answered. */
export type RaceJudge = {
  taskId: string;
  /** `null` when its task is gone. */
  agentName: string | null;
  askedAt: number;
  /** The results it was asked to pick from. */
  among: string[];
  /** The user said "Not this one". */
  dismissed: boolean;
  state: 'gone' | 'asked' | 'working' | 'answered';
  text: string | null;
  /** The name on its PICK line, as written. */
  named: string | null;
  /** The task of the result it picked, when the name is one of them. */
  pick: string | null;
  reasons: JudgeReason[];
};

/** One task text that went to several agents at once. */
export type Race = {
  id: string;
  projectId: string;
  text: string;
  agentIds: string[];
  /** Every task the race started with. `entrants` holds the ones that are still there. */
  tasks: string[];
  startedAt: number;
  entrants: Entrant[];
  /** The agents whose entrant starts when the computer is less busy: the race began over the user's limit. */
  waiting: { agentId: string; agentName: string }[];
  /** Nobody is working or waiting for an answer, and nobody is still to start. */
  over: boolean;
  finishedAt: number | null;
  /** What the entrants that are still there cost together, of those whose agents tell. */
  cost: number | null;
  judge: RaceJudge | null;
  picked: string | null;
  discarded: boolean;
  decidedAt: number | null;
};

const [races, setRaces] = createStore<Record<string, Race>>({});
const [problems, setProblems] = createStore<Record<string, string | null>>({});
const [notices, setNotices] = createStore<Record<string, string | null>>({});

/** What is known of a race. `undefined` until it has been read once. */
export function raceOf(raceId: string | undefined): Race | undefined {
  return raceId ? races[raceId] : undefined;
}

/** Why a race could not be read, if it could not. */
export function raceProblem(raceId: string | undefined): string | null {
  return (raceId && problems[raceId]) || null;
}

/** Something to tell the user about a race once, such as an agent that did not start. */
export function raceNotice(raceId: string | undefined): string | null {
  return (raceId && notices[raceId]) || null;
}

export function setRaceNotice(raceId: string, text: string | null) {
  setNotices(raceId, text);
}

export async function loadRace(raceId: string): Promise<void> {
  try {
    const race = await core.request<Race>('race.get', { raceId });
    setRaces(raceId, reconcile(race, { key: 'taskId' }));
    setProblems(raceId, null);
  } catch (error) {
    setProblems(raceId, error instanceof Error ? error.message : String(error));
  }
}

/** The events of a task that can change what a race says about it. */
const TELLING = ['state', 'turn_end', 'error', 'race_review', 'race_judge'];

/** Who is watching each race. A race on screen in two places is still read once. */
const watchers = new Map<string, { count: number; stop: () => void }>();

/**
 * Keeps a race current while something on screen shows it. Returns what stops it.
 * The race is read again when one of its entrants ends a turn, changes a file
 * or gets a new verdict from a check.
 */
export function watchRace(raceId: string): () => void {
  let watcher = watchers.get(raceId);
  if (!watcher) {
    // Several events often arrive together; one read a moment later covers them all.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void loadRace(raceId), 150);
    };
    // Before the race has been read once, its tasks are known from what each task says about itself.
    const mine = (taskId: unknown) =>
      (races[raceId]?.tasks ?? []).includes(String(taskId)) || state.tasks[String(taskId)]?.info.race?.id === raceId;
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    const stopEvents = core.onEvent((event) => {
      switch (event.event) {
        case 'race.changed':
          if (event.data.raceId === raceId) soon();
          return;
        case 'task.event':
          if (TELLING.includes(event.data.type) && mine(event.data.taskId)) soon();
          return;
        case 'review.changed':
        case 'git.changed':
        case 'checks.changed':
        case 'task.archived':
          if (mine(event.data.taskId)) soon();
          return;
        case 'link.open':
          soon();
          return;
      }
    });
    watcher = {
      count: 0,
      stop: () => {
        clearTimeout(timer);
        stopEvents();
      },
    };
    watchers.set(raceId, watcher);
    void loadRace(raceId);
  }
  watcher.count += 1;
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    watcher.count -= 1;
    if (watcher.count === 0) {
      watcher.stop();
      watchers.delete(raceId);
    }
  };
}

/** The race of a task, kept current for as long as the component that asks is on screen. */
export function useRace(task: () => Task | undefined): () => Race | undefined {
  const raceId = () => task()?.info.race?.id;
  createEffect(
    on(raceId, (id) => {
      if (id) onCleanup(watchRace(id));
    }),
  );
  return () => raceOf(raceId());
}

/** The entrants of a task's race that are still on the lists, in the order of the race. */
export function entrantTasks(task: Task): Task[] {
  return (task.info.race?.tasks ?? []).map((id) => state.tasks[id]).filter((one): one is Task => Boolean(one));
}

/** The lines of every file an entrant's branch changed, or why they could not be read. */
export type EntrantDiffs = { key: string; files: (FileDiff | { path: string; problem: string })[] };

const [diffs, setDiffs] = createStore<Record<string, EntrantDiffs>>({});

/** More files than this are listed by name only: the page is for comparing, not for a whole review. */
export const SHOWN_FILES = 30;

/** What says whether an entrant's files are still the ones whose lines were read. */
const filesKey = (files: GitFile[]) => files.map((file) => `${file.path}:${file.added}:${file.removed}`).join('|');

/**
 * The lines an entrant changed, as they were last read. While they are being
 * read again after a change, the earlier ones stay on screen.
 */
export function diffsOf(entrant: Entrant): EntrantDiffs | undefined {
  return diffs[entrant.taskId];
}

/** Reads the lines of an entrant's change, file by file. Asking again for the same files does nothing. */
export async function loadDiffs(entrant: Entrant): Promise<void> {
  const key = filesKey(entrant.files);
  const taskId = entrant.taskId;
  if (diffs[taskId]?.key === key) return;
  const paths = entrant.files.slice(0, SHOWN_FILES).map((file) => file.path);
  const files = await Promise.all(
    paths.map((path) =>
      gitDiffOver(taskId, path, 'branch').catch((error) => ({
        path,
        problem: error instanceof Error ? error.message : String(error),
      })),
    ),
  );
  setDiffs(taskId, { key, files });
}

/** Takes one entrant's result: it stays as an ordinary task, the others are removed. */
export function pickResult(raceId: string, taskId: string) {
  return core.request<Race>('race.pick', { raceId, taskId });
}

/**
 * One file taken from another result into the kept one: whole, or the parts numbered by
 * `race.versus` on the kept file set `against` some of the others, `from` among them. Parts of
 * one file may come from several results, one of these for each.
 */
export type Taken = { path: string; from: string; parts?: number[]; against?: string[]; fingerprint?: string };

/**
 * Takes one entrant's result with the files and parts of the mix written into its copy first,
 * and with `byHand` hands its task to the user to finish. The others are removed.
 */
export function takeResult(raceId: string, taskId: string, taken: Taken[], byHand: boolean) {
  return core.request<Race>('race.take', { raceId, taskId, taken, byHand });
}

/** Sets a result aside: its copy is kept, and it can be brought back. */
export function archiveResult(raceId: string, taskId: string) {
  return core.request<Race>('race.archive', { raceId, taskId });
}

export function bringBack(raceId: string, taskId: string) {
  return core.request<Race>('race.bringBack', { raceId, taskId });
}

/** Removes one result for good: its copy, its branch and its task. The race goes on. */
export function removeResult(raceId: string, taskId: string) {
  return core.request<Race>('race.remove', { raceId, taskId });
}

/** Asks the agent of `judgeTaskId` to pick the best of the results that are not set aside. */
export function askJudge(raceId: string, judgeTaskId: string) {
  return core.request('race.judge', { raceId, judgeTaskId });
}

/** "Not this one": the agent's pick is put away. */
export function dismissJudge(raceId: string) {
  return core.request('race.judgeDismiss', { raceId });
}

/** One result's line on a row of a file laid along the base. */
export type AlignedCell = { kind: 'same' | 'removed' | 'added' | 'none'; no?: number; text?: string };
/** A line of the base (`base` set), or a row of lines results put in between two of them. */
export type AlignedRow = { base?: number; text?: string; cells: AlignedCell[] };
export type RaceFileEntrant = {
  taskId: string;
  agentId: string;
  agentName: string;
  /** Whether its copy has the file. */
  there: boolean;
  /** Whether its file is the base's, byte for byte. */
  same: boolean;
  added: number | null;
  removed: number | null;
};
/** One file of every result that is not set aside, laid along the base's lines. */
export type RaceFile = {
  path: string;
  /** Not text, or too large to lay out: `rows` is empty. */
  binary: boolean;
  /** Whether the base has the file. */
  base: boolean;
  /** False when an entrant started from another commit than the first one. */
  sameBase: boolean;
  entrants: RaceFileEntrant[];
  rows: AlignedRow[];
};

export function raceFile(raceId: string, path: string) {
  return core.request<RaceFile>('race.file', { raceId, path });
}

export type VersusStretch = { from: number; lines: string[] };
/** One way the others have a part: the results that have it so, where it starts in each, and its lines. */
export type VersusVersion = { by: string[]; at: number[]; lines: string[] };
export type VersusPiece =
  | { kind: 'same'; a: number; lines: string[] }
  /** The kept file's lines there, and every other way the others have them; one that has the kept lines is in none. */
  | { kind: 'part'; index: number; a: VersusStretch; versions: VersusVersion[] };
export type VersusSide = { taskId: string; agentName: string; there: boolean };
/** One file of the kept result set against one or more of the others, cut into the parts where any of them differs. */
export type Versus = {
  path: string;
  binary: boolean;
  a: VersusSide;
  others: VersusSide[];
  pieces: VersusPiece[];
  fingerprint: string | null;
};

export function raceVersus(raceId: string, path: string, a: string, others: string[]) {
  return core.request<Versus>('race.versus', { raceId, path, a, others });
}

/** Throws every result of a race away. */
export function discardRace(raceId: string) {
  return core.request<Race>('race.discard', { raceId });
}

/** Asks the agent of `reviewerTaskId` to review the result of `taskId`. Its answer comes in its own task. */
export function askReview(raceId: string, taskId: string, reviewerTaskId: string) {
  return core.request('race.review', { raceId, taskId, reviewerTaskId });
}

/** What to tell the user about the agents that did not start with a race. `null` when all of them did. */
export function failedNote(started: StartedRace): string | null {
  if (started.failed.length === 0) return null;
  const why = started.failed.map((one) => `${one.agentName}: ${one.message}`).join(' ');
  if (started.race) return `Not every agent started, so the race goes on without them. ${why}`;
  const only = state.agents.find((agent) => agent.id === started.tasks[0]?.agentId)?.name ?? 'one agent';
  return `Only ${only} started, so there is no race. Its task is kept as an ordinary task. ${why}`;
}

/**
 * Who of a race is still to start because the computer is too busy, in a sentence. `null` when
 * nobody is.
 */
export function waitingNote(waiting: { agentName: string }[] | undefined): string | null {
  if (!waiting || waiting.length === 0) return null;
  const names = waiting.map((one) => one.agentName);
  const listed = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${listed} ${names.length === 1 ? 'starts' : 'start'} when the computer is less busy. It is over the limit you set, so the race began with one agent.`;
}

const numbers = ['no', 'one', 'two', 'three', 'four'];

/** A small count as a word: "two", "three". */
export function countWord(count: number): string {
  return numbers[count] ?? String(count);
}

/** How long an entrant took, in words: "12 s", "4 min", "2 h". */
export function raceTime(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/** "1 file", "3 files". */
export function filesWord(count: number): string {
  return `${count} ${count === 1 ? 'file' : 'files'}`;
}

/** One line on how an entrant's checks stand, and how much it should stand out. */
export function checksWord(checks: RaceChecks): { text: string; tone: 'good' | 'bad' | 'plain' } {
  if (checks.total === 0) return { text: 'No checks', tone: 'plain' };
  if (checks.running > 0) return { text: 'Checks running', tone: 'plain' };
  if (checks.failed > 0) {
    return { text: `${checks.failed} ${checks.failed === 1 ? 'check' : 'checks'} failed`, tone: 'bad' };
  }
  if (checks.done >= checks.total) return { text: 'All checks passed', tone: 'good' };
  if (checks.done === 0) return { text: 'Checks not run yet', tone: 'plain' };
  return { text: `${checks.done} of ${checks.total} checks done`, tone: 'plain' };
}
