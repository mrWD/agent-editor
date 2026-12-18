import { createStore, reconcile } from 'solid-js/store';
import { core } from './client';
import { setProblems, type Problem } from './problems';

/** A command that checks something about the project, and how its last run ended. */
export type Check = {
  id: string;
  title: string;
  command: string;
  kind: 'lint' | 'types' | 'format' | 'test' | 'e2e' | 'custom' | 'requests' | SiteKind;
  /** Where it was found: a file's name, "you", "the project's set" or "this task". */
  from: string;
  on: boolean;
  /** For a line about the site of the task: who gets it, and how it stands in this task. */
  site?: SiteStanding;
  state: 'none' | 'running' | 'passed' | 'failed';
  exitCode?: number;
  /** How long the run took. */
  ms?: number;
  /** When the run started. */
  at?: number;
  /** The files changed after the run: its verdict says nothing about them now. */
  stale?: boolean;
  /** The end of what the command printed. */
  tail?: string;
  problems?: CheckProblem[];
  /** How many tests the run failed and ran, as the runner's own summary says. Absent when it printed none. */
  tests?: TestCounts;
};

/**
 * The counts of a run of tests, from the summary line of Vitest, Jest, pytest or cargo test. What was
 * skipped did not run; pytest's errors are tests whose setting up broke, or files that did not load.
 */
export type TestCounts = { failed: number; passed: number; skipped: number; errors: number };

/** A place a check's output names as wrong. For a run of tests, the test that failed there. */
export type CheckProblem = Omit<Problem, 'from'> & { test?: string };

/** The kinds of line about the site a task serves, which the core checks itself. */
export type SiteKind = 'seo' | 'nojs' | 'indexing' | 'geo' | 'vitals';
export const SITE_KINDS: readonly string[] = ['seo', 'nojs', 'indexing', 'geo', 'vitals'];

/** How a line about the site stands in one task. */
export type SiteStanding = {
  /** The task brought the line with it, in its first message. */
  own: boolean;
  /** Every task gets it, whatever the task changes. */
  everyTask: boolean;
  /** It counts in this task when nobody said otherwise for the task. */
  applies: boolean;
  /** The files that make the task one that changes the frontend. `null` when that cannot be told. */
  files: string[] | null;
  /** What was said for this task alone: on, off, or nothing. */
  here: boolean | null;
  /** Whether it is on for the project, whatever this task makes of it. */
  project: boolean;
};

/** Whether a check is on for its project. For a line about the site that is not the same as being on in a task. */
export const onForProject = (check: Pick<Check, 'on' | 'site'>): boolean => check.site?.project ?? check.on;

/** A line only a person can confirm. */
export type DoneLine = { id: string; text: string; done: boolean; from: 'issue' | 'you' };

/** "Done when" for a task. */
export type Checks = {
  checks: Check[];
  lines: DoneLine[];
  done: number;
  total: number;
  /** Checks whose last run failed and still counts. */
  failed: number;
  running: number;
};

const [all, setAll] = createStore<Record<string, Checks>>({});

/** What is known of a task's checks. `undefined` until it has been asked for. */
export function checksOf(taskId: string): Checks | undefined {
  return all[taskId];
}

export async function loadChecks(taskId: string): Promise<void> {
  const state = await core.request<Checks>('checks.state', { taskId });
  setAll(taskId, reconcile(state));
  // What the failed checks name as wrong goes to the Problems tab, each check its own share.
  for (const check of state.checks) {
    const found = check.state === 'failed' && !check.stale ? (check.problems ?? []) : [];
    setProblems(
      taskId,
      `check:${check.id}`,
      found.map((problem) => ({ ...problem, from: check.title })),
    );
  }
}

/** Keeps a task's checks current while its screen is shown. Returns what stops it. */
export function watchChecks(taskId: string): () => void {
  const load = () => void loadChecks(taskId).catch(() => {});
  load();
  return core.onEvent((event) => {
    // A change to the files makes a verdict old; a check that ended has a new one.
    if ((event.event === 'checks.changed' || event.event === 'review.changed') && event.data.taskId === taskId) load();
  });
}

export const runChecks = (taskId: string, id?: string) => core.request('checks.run', { taskId, id });
export const stopCheck = (taskId: string, id: string) => core.request('checks.stop', { taskId, id });
export const turnCheck = (taskId: string, id: string, on: boolean) => core.request('checks.turn', { taskId, id, on });
export const addCheck = (taskId: string, command: string, title = '') =>
  core.request('checks.add', { taskId, command, title });
export const removeCheck = (taskId: string, id: string) => core.request('checks.remove', { taskId, id });
/** Keeps a line about the site of the task as a check of “Done when”. Gives the line as the core wrote it. */
export const keepSiteLine = (taskId: string, ask: object) =>
  core.request<{ id: string; line: string; title: string }>('checks.addSite', { taskId, ...ask });
/** Turns a line about the site on or off for this task alone; `null` takes that word back. */
export const turnCheckHere = (taskId: string, id: string, on: boolean | null) =>
  core.request('checks.turnHere', { taskId, id, on: on ?? undefined });
export const addLine = (taskId: string, text: string) => core.request('checks.addLine', { taskId, text });
export const setLine = (taskId: string, id: string, done: boolean) =>
  core.request('checks.setLine', { taskId, id, done });
export const removeLine = (taskId: string, id: string) => core.request('checks.removeLine', { taskId, id });

/** How long a run took, in words: "41 ms", "1.2 s", "2 min". */
export function took(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What a run of tests left out or could not run, as parts of a line: "3 skipped", "1 error". */
function asides(tests: TestCounts): string[] {
  return [
    tests.skipped > 0 ? `${tests.skipped} skipped` : '',
    tests.errors > 0 ? plural(tests.errors, 'error', 'errors') : '',
  ].filter(Boolean);
}

/** The counts of the last run of a check, when they say something about how it stands now. */
const countsOf = (check: Check) => (check.stale || check.site ? undefined : check.tests);

/** One line on how a check stands. Short, for its row: what was skipped is said at the head of its page. */
export function checkNote(check: Check): string {
  const tests = countsOf(check);
  if (tests && check.state === 'passed' && tests.passed > 0) return `${tests.passed} passed in ${took(check.ms ?? 0)}`;
  if (tests && check.state === 'failed') {
    const ran = tests.failed + tests.passed;
    if (tests.failed > 0) return `${tests.failed} of ${ran} failed · ${took(check.ms ?? 0)}`;
    // It failed, but not by a test: an error, a threshold, a run with nothing in it.
    return [failedNote(check), ran > 0 ? `${ran} passed` : 'no test ran', ...asides(tests)].join(' · ');
  }
  return plainNote(check);
}

/**
 * The words beside the name of a check at the head of its page: "failed · 2 of 148" for a run of
 * tests that failed, as the runner counted, with what it skipped; else what its row says.
 */
export function headNote(check: Check): string {
  const tests = countsOf(check);
  if (tests && check.state === 'failed' && tests.failed > 0) {
    return [`failed · ${tests.failed} of ${tests.failed + tests.passed}`, ...asides(tests)].join(' · ');
  }
  if (tests && check.state === 'passed' && tests.passed > 0) return [checkNote(check), ...asides(tests)].join(' · ');
  return checkNote(check);
}

/** How a command that failed failed, without counts of tests: the problems it names, else its code. */
function failedNote(check: Check): string {
  const count = check.problems?.length ?? 0;
  return count > 0 ? `failed, ${plural(count, 'problem', 'problems')}` : `failed with code ${check.exitCode}`;
}

/** One line on how a check stands, without what a runner of tests counted. */
function plainNote(check: Check): string {
  if (!check.on && check.state === 'none') return offNote(check);
  // A line about the site is no command that passes with a code: it holds or it does not.
  if (check.site && check.state === 'passed') {
    return check.stale ? 'held before the last change' : `holds, looked in ${took(check.ms ?? 0)}`;
  }
  if (check.site && check.state === 'failed') {
    return check.stale ? 'did not hold before the last change' : 'does not hold';
  }
  switch (check.state) {
    case 'running':
      return 'running';
    case 'passed':
      return check.stale ? 'passed before the last change' : `passed in ${took(check.ms ?? 0)}`;
    case 'failed':
      return check.stale ? 'failed before the last change' : failedNote(check);
    case 'none':
      return 'not run yet';
  }
}

/** Why a check that is off is off. A line about the site may be off for this task alone. */
export function offNote(check: Check): string {
  const site = check.site;
  if (!site) return 'off for this project';
  if (site.here === false) return 'off for this task';
  if (!site.project) return 'off for this project';
  if (!site.applies) return 'off: this task changes no file of the frontend';
  return 'off for this project';
}

/** Who gets a line about the site, in a sentence for the page of the check. */
export function siteScope(check: Check): string | null {
  const site = check.site;
  if (!site) return null;
  if (site.own) return 'This task brought the line with it, in its first message. It is checked in this task only.';
  // What was said for this task alone stands over what the task changed.
  const here = site.here === null ? '' : ` It was turned ${site.here ? 'on' : 'off'} for this task.`;
  if (site.everyTask) return `Every task of this project gets this line.${here}`;
  const rule = 'A task of this project gets this line when it changes the frontend.';
  if (site.files === null) {
    return `${rule} What this task changed cannot be told without git, so it gets the line.${here}`;
  }
  if (site.files.length === 0) return `${rule} This task has changed no file a page is made of.${here}`;
  return `${rule} This task changed ${site.files.join(', ')}.${here}`;
}

/** A file a file of tests covers that the task changed, as the core reads imports (`map.tested`). */
export type Tested = {
  path: string;
  /** Where to open it: the first definition the task changed in it, else its first changed line. */
  line: number;
  /** The definitions in it the task changed. */
  names: string[];
  /** The task made the file. */
  new: boolean;
  /** 1: the file of tests imports it; 2: through a file it imports. */
  steps: number;
  /** How many lines the task added to it and took out, as git counts them. `null` for a new file, and without git. */
  added: number | null;
  removed: number | null;
};

/** What the task did to a file a test covers: "new", "+9 −1", "+22", or "changed" when git cannot count it. */
export function changedWords(file: Pick<Tested, 'new' | 'added' | 'removed'>): string {
  if (file.new) return 'new';
  const parts = [file.added ? `+${file.added}` : '', file.removed ? `−${file.removed}` : ''].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : 'changed';
}

/** The files a file of tests covers that the task changed. */
export async function testedBy(taskId: string, path: string): Promise<Tested[]> {
  return (await core.request<{ files: Tested[] }>('map.tested', { taskId, path })).files;
}

/** How a line of "Done when" stands, for the strip at the top and the mark beside it. */
export type Standing = 'done' | 'bad' | 'busy' | 'you' | 'open';

/** How a check that counts stands. A verdict from before the last change is no verdict. */
export function standingOf(check: Check): Standing {
  if (check.state === 'running') return 'busy';
  if (check.stale || check.state === 'none') return 'open';
  return check.state === 'passed' ? 'done' : 'bad';
}

/** Each line that counts toward "Done when", as it stands: the checks that are on, then the lines to confirm. */
export function standings(known: Checks): Standing[] {
  return [
    ...known.checks.filter((check) => check.on).map(standingOf),
    ...known.lines.map((line): Standing => (line.done ? 'done' : 'you')),
  ];
}

/**
 * The sentence at the top of the Checks view: how many lines are done, and what stands in the
 * way. "2 failed: Lint is clean, Unit tests pass", "1 waits for your OK", "3 not run yet".
 */
export function standingWords(known: Checks): { done: string; failed: string | null; rest: string | null } {
  const counted = known.checks.filter((check) => check.on);
  const failed = counted.filter((check) => standingOf(check) === 'bad').map((check) => check.title);
  const running = counted.filter((check) => check.state === 'running').length;
  const waiting = known.lines.filter((line) => !line.done).length;
  const old = counted.filter((check) => check.stale && check.state !== 'running').length;
  const notRun = counted.filter((check) => check.state === 'none').length;
  const rest = [
    running > 0 && `${running} running`,
    waiting > 0 && `${waiting} ${waiting === 1 ? 'waits' : 'wait'} for your OK`,
    old > 0 && `${old} from before the last change`,
    notRun > 0 && `${notRun} not run yet`,
  ].filter(Boolean);
  return {
    done: `${known.done} of ${known.total} done`,
    failed: failed.length > 0 ? `${failed.length} failed: ${failed.join(', ')}` : null,
    rest: rest.length > 0 ? rest.join(' · ') : null,
  };
}

/** When the newest run of a task's checks started. `null` when none was run. */
export function lastRunAt(known: Checks): number | null {
  const times = known.checks.map((check) => check.at ?? 0).filter((at) => at > 0);
  return times.length > 0 ? Math.max(...times) : null;
}

/** "package.json, Cargo.toml": the files the project's own checks were found in. */
export function foundIn(checks: Check[]): string {
  return [...new Set(checks.map((check) => check.from))].join(', ');
}
