import { createStore, reconcile } from 'solid-js/store';
import { core } from './client';
import { took } from './checks';
import { setProblems, type Problem } from './problems';
import { saveAll } from './work';

/**
 * The tests of a task, run from the code: which tests a file holds, how each went the last time
 * it was run, and the run that is under way. The core finds, runs and reads them (see
 * `crates/core/src/testrun.rs`); here is what the editor, the panel under it, the Problems tab
 * and the tree of files show of it.
 */

/** A test of a file, or a group of them, as the core found it in the text. */
export type FoundTest = {
  /** The whole name: the groups it is in and its own. */
  name: string;
  /** Its own name. */
  title: string;
  /** The line it starts on, counted from 1. */
  line: number;
  endLine: number;
  /** A group of tests: a class, a `describe`, a `mod`. */
  group: boolean;
  depth: number;
};

/** The tests of one file, and the program that would run them. No runner: nothing to run. */
export type FileTests = { runner: string | null; separator?: string; tests: FoundTest[] };

/** How a test went the last time it was run. */
export type Verdict = {
  path: string;
  /** The whole name of the test. Empty: the file itself, which did not load. */
  name: string;
  title: string;
  /** The program that ran it: "pytest", "vitest". */
  runner: string;
  state: 'passed' | 'failed' | 'skipped';
  /** The files changed after the run: the verdict is from before the change. */
  stale: boolean;
  message: string;
  /** What the runner printed about it. */
  detail: string;
  /** Where a press goes: the line it failed at, else the line of the test. */
  line: number;
  failedAt: number | null;
  testLine: number | null;
  ms: number | null;
  at: number;
};

export type Wanted = { path: string; name: string | null; group: boolean };

/** A run of tests: the one under way, or the last one. */
export type TestRun = {
  state: 'running' | 'ended' | 'stopped';
  at: number;
  /** Every test of the project was asked for. */
  all: boolean;
  wanted: Wanted[];
  commands: string[];
  exitCode: number | null;
  ms: number | null;
  /** What kept the run from telling how the tests went. */
  problem: string | null;
  /** The end of what the runner printed. */
  tail: string;
};

export type Tests = {
  /** The tests that were run, the failed ones first. */
  tests: Verdict[];
  failed: number;
  run: TestRun | null;
  /** The runners found in the project. */
  runners: string[];
};

/** What to run: a test or a group of a file, a file, the failed ones, or with nothing everything. */
export type What = { path?: string; name?: string; group?: boolean; failed?: boolean };

const [all, setAll] = createStore<Record<string, Tests>>({});
const [found, setFound] = createStore<Record<string, Record<string, FileTests | undefined>>>({});

/** What is known of a task's tests. `undefined` until it has been asked for. */
export function testsOf(taskId: string): Tests | undefined {
  return all[taskId];
}

/** The runners whose failed tests were ever put among a task's problems, so they can be taken away again. */
const told = new Map<string, Set<string>>();

/** A failed test as the Problems tab lists it. */
export function problemOf(test: Verdict): Problem {
  const what = test.name === '' ? 'The file did not load' : test.name;
  const said = test.message === '' ? 'the test failed' : test.message;
  return {
    path: test.path,
    line: test.line,
    severity: 'error',
    message: `${what}: ${said}${test.stale ? ' (before the last change)' : ''}`,
    from: test.runner,
  };
}

export async function loadTests(taskId: string): Promise<void> {
  const state = await core.request<Tests>('tests.state', { taskId });
  setAll(taskId, reconcile(state));
  // The failed tests are problems too, each runner's as a share of its own. A failure from before
  // the last change stays one until the test passes: it is the last that is known of it.
  const byRunner = new Map<string, Problem[]>();
  for (const runner of told.get(taskId) ?? []) byRunner.set(runner, []);
  for (const test of state.tests) {
    if (test.state !== 'failed') continue;
    byRunner.set(test.runner, [...(byRunner.get(test.runner) ?? []), problemOf(test)]);
  }
  told.set(taskId, new Set(byRunner.keys()));
  for (const [runner, list] of byRunner) setProblems(taskId, `tests:${runner}`, list);
}

/** Keeps a task's tests current while its screen is shown. Returns what stops it. */
export function watchTests(taskId: string): () => void {
  const load = () => void loadTests(taskId).catch(() => {});
  load();
  return core.onEvent((event) => {
    // A change to the files makes a verdict old; a run that started or ended has news.
    if ((event.event === 'tests.changed' || event.event === 'review.changed') && event.data.taskId === taskId) load();
  });
}

/**
 * Starts a run. What was typed and not saved is saved first: the runner reads the files, not the
 * editor, and a verdict about a text nobody sees would mislead.
 */
export async function runTests(taskId: string, what: What = {}): Promise<void> {
  await saveAll(taskId);
  await core.request('tests.run', { taskId, ...what });
}

export const stopTests = (taskId: string) => core.request('tests.stop', { taskId });

/** Whether a file may hold tests, by its name alone: what is worth asking the core about. */
export function mayHoldTests(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (name.endsWith('.py')) return /^test_.*\.py$|_test\.py$/.test(name);
  if (/\.[cm]?[jt]sx?$/.test(name)) return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || path.includes('__tests__/');
  if (name.endsWith('.go')) return name.endsWith('_test.go');
  return name.endsWith('.rs');
}

/** The tests the core found in a file, as last asked. */
export function foundIn(taskId: string, path: string): FileTests | undefined {
  return found[taskId]?.[path];
}

/** Which asking of each file is the newest: an answer that was overtaken is not taken. */
const asked = new Map<string, number>();

/** Asks the core which tests a file holds, with the text as the editor has it. */
export async function lookForTests(taskId: string, path: string, text: string): Promise<void> {
  if (!mayHoldTests(path)) return;
  const key = `${taskId}\n${path}`;
  const mine = (asked.get(key) ?? 0) + 1;
  asked.set(key, mine);
  const answer = await core.request<FileTests>('tests.find', { taskId, path, text }).catch(() => undefined);
  if (asked.get(key) !== mine) return;
  if (!found[taskId]) setFound(taskId, {});
  setFound(taskId, path, answer && answer.runner ? answer : undefined);
}

/** A file is no longer open: what was found in it is forgotten. */
export function forgetTests(taskId: string, path: string) {
  asked.delete(`${taskId}\n${path}`);
  if (found[taskId]?.[path]) setFound(taskId, path, undefined);
}

/** What stands between the name of a group and the name of a test in it, by the language of the file. */
export function separatorOf(path: string): string {
  if (/\.[cm]?[jt]sx?$/.test(path)) return ' > ';
  return path.endsWith('.go') ? '/' : '::';
}

/** How a test of a file stands, for the mark beside it. */
export type Standing = {
  state: 'none' | 'running' | 'passed' | 'failed' | 'skipped';
  stale: boolean;
  message: string;
};

/** Whether `name` is `group` or something inside it. */
function within(name: string, group: string, separator: string): boolean {
  return name === group || name.startsWith(group + separator);
}

/**
 * How one found test stands: running, when the run under way asked for it; else how it last
 * went. A group stands as the worst of what is in it.
 */
export function standing(tests: Tests | undefined, path: string, test: FoundTest, separator: string): Standing {
  const run = tests?.run;
  if (run?.state === 'running') {
    const asked =
      run.all ||
      run.wanted.some(
        (one) =>
          one.path === path &&
          (one.name === null ||
            within(test.name, one.name, separator) ||
            // A group is at work while one of its own tests is.
            (test.group && within(one.name, test.name, separator))),
      );
    if (asked) return { state: 'running', stale: false, message: '' };
  }
  const own = (tests?.tests ?? []).filter(
    (one) => one.path === path && (test.group ? within(one.name, test.name, separator) : one.name === test.name),
  );
  if (own.length === 0) return { state: 'none', stale: false, message: '' };
  const worst = own.find((one) => one.state === 'failed') ?? own.find((one) => one.state === 'passed') ?? own[0];
  return { state: worst.state, stale: own.some((one) => one.stale), message: test.group ? '' : worst.message };
}

/** What the mark of a test says, to who hovers over it and to a screen reader. */
export function markLabel(title: string, stands: Standing): string {
  const before = stands.stale ? ' before the last change' : '';
  switch (stands.state) {
    case 'none':
      return `Run ${title}`;
    case 'running':
      return `${title} is running`;
    case 'passed':
      return `${title} passed${before}: run it again`;
    case 'failed':
      return `${title} failed${before}: run it again`;
    case 'skipped':
      return `${title} was skipped${before}: run it again`;
  }
}

/** The files with a failing test, and the folders that hold them, for the tree of files. */
export type Failing = { files: Map<string, 'failed' | 'stale'>; folders: Map<string, 'failed' | 'stale'> };

export function failingIn(tests: Pick<Verdict, 'path' | 'state' | 'stale'>[]): Failing {
  const failing: Failing = { files: new Map(), folders: new Map() };
  // A failure that is known to stand goes before one from before the last change.
  const note = (map: Map<string, 'failed' | 'stale'>, key: string, mark: 'failed' | 'stale') => {
    if (map.get(key) !== 'failed') map.set(key, mark);
  };
  for (const test of tests) {
    if (test.state !== 'failed') continue;
    const mark = test.stale ? 'stale' : 'failed';
    note(failing.files, test.path, mark);
    const parts = test.path.split('/');
    for (let depth = 1; depth < parts.length; depth++) note(failing.folders, parts.slice(0, depth).join('/'), mark);
  }
  return failing;
}

/** What the mark in the tree says of a file or a folder. */
export function failingWords(mark: 'failed' | 'stale', isDir: boolean): string {
  const where = isDir ? 'A test in this folder' : 'A test in this file';
  return mark === 'failed' ? `${where} is failing` : `${where} failed before the last change`;
}

/** One line on how the tests stand: "2 failed, 5 passed, 1 skipped". */
export function tally(tests: Pick<Verdict, 'state'>[]): string {
  const count = (state: Verdict['state']) => tests.filter((test) => test.state === state).length;
  const parts = [
    [count('failed'), 'failed'],
    [count('passed'), 'passed'],
    [count('skipped'), 'skipped'],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`)
    .join(', ');
}

/** One line on the run: under way, how it ended, or that it was stopped. */
export function runNote(run: TestRun | null): string {
  if (!run) return '';
  if (run.state === 'running') return 'Running';
  if (run.state === 'stopped') return 'The last run was stopped';
  return `The last run took ${took(run.ms ?? 0)}`;
}

/**
 * The first words of the Tests tab, and the sign beside them: "2 of 148 failed", "All 12 passed",
 * "Running". Empty when there is nothing to say yet.
 */
export function testsHeadline(state: Tests | undefined): { sign: Verdict['state'] | 'running' | null; words: string } {
  const run = state?.run ?? null;
  const tests = state?.tests ?? [];
  if (run?.state === 'running') return { sign: 'running', words: 'Running' };
  const failed = tests.filter((test) => test.state === 'failed').length;
  if (failed > 0) return { sign: 'failed', words: `${failed} of ${tests.length} failed` };
  if (tests.length > 0) {
    const passed = tests.filter((test) => test.state === 'passed').length;
    if (passed === tests.length) return { sign: 'passed', words: passed === 1 ? '1 passed' : `All ${passed} passed` };
    return { sign: passed > 0 ? 'passed' : 'skipped', words: tally(tests) };
  }
  if (run?.state === 'stopped') return { sign: null, words: 'The last run was stopped' };
  return { sign: null, words: '' };
}

/**
 * What stands after the first words: the runners, what else is known, and when the last run
 * ended and how long it took. `ago` is when it started, in words: "3 min ago".
 */
export function testsDetails(state: Tests | undefined, ago: string | null): string {
  const run = state?.run ?? null;
  const tests = state?.tests ?? [];
  const runners = [...new Set(tests.map((test) => test.runner))].join(' and ');
  const failed = tests.some((test) => test.state === 'failed');
  // With failures the headline names them; the rest is said here.
  const rest = failed ? tally(tests.filter((test) => test.state !== 'failed')) : '';
  const ran =
    run?.state === 'ended' && run.ms !== null
      ? `ran ${ago ?? 'just now'} in ${took(run.ms)}`
      : run?.state === 'stopped' && tests.length > 0
        ? 'the last run was stopped'
        : '';
  return [runners, rest, ran].filter((part) => part !== '').join(' · ');
}

/** How many lines of what the runner printed about one test go to the agent. */
const DETAIL_LINES = 30;
/** How many failed tests are named to the agent at most; the rest are counted. */
const MOST_NAMED = 10;

/** The message that asks the task's agent to make the failed tests pass. */
export function fixTestsPrompt(failed: Verdict[]): string {
  const named = failed.slice(0, MOST_NAMED);
  const lines = named.map((test) => {
    const what = test.name === '' ? 'The file did not load' : test.name;
    const said = test.message === '' ? 'it failed' : test.message;
    const before = test.stale ? ' (before the last change)' : '';
    return `- ${what} in ${test.path}:${test.line} (${test.runner}): ${said}${before}`;
  });
  if (failed.length > named.length) lines.push(`- and ${failed.length - named.length} more`);
  const printed = named
    .filter((test) => test.detail.trim() !== '')
    .map((test) => {
      const end = test.detail.trimEnd().split('\n').slice(-DETAIL_LINES).join('\n');
      return `What ${test.runner} printed about ${test.name === '' ? test.path : test.name}:\n\n\`\`\`\n${end}\n\`\`\``;
    });
  const these = failed.length === 1 ? 'This test fails' : 'These tests fail';
  return [
    `${these}:\n\n${lines.join('\n')}`,
    ...printed,
    'Find why and fix it, then run the tests again and say what you changed.',
  ].join('\n\n');
}
