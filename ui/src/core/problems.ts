import { createStore, reconcile } from 'solid-js/store';

/** One thing that is wrong in a file of a task, with where it is. */
export type Problem = {
  /** The file, as a path from the task's folder. */
  path: string;
  /** Counted from 1. */
  line: number;
  column?: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
  /** Who says so, in a word or two: "TypeScript", "Unit tests". */
  from: string;
};

/**
 * The problems of each task, kept by whoever found them. Several sources
 * report into one list: a check that was run, a language server. Each source
 * replaces only what it said itself.
 */
const [problems, setStore] = createStore<Record<string, Record<string, Problem[]>>>({});

/** Says what `source` knows of a task's problems now. An empty list takes its problems away. */
export function setProblems(taskId: string, source: string, list: Problem[]) {
  if (!problems[taskId]) setStore(taskId, {});
  setStore(taskId, source, reconcile(list));
}

/** Every problem of a task: errors first, then by file and line. */
export function problemsOf(taskId: string): Problem[] {
  const order = { error: 0, warning: 1, info: 2 } as const;
  return Object.values(problems[taskId] ?? {})
    .flat()
    .sort(
      (a, b) =>
        order[a.severity] - order[b.severity] ||
        a.path.localeCompare(b.path) ||
        a.line - b.line ||
        (a.column ?? 0) - (b.column ?? 0),
    );
}

/** How many errors and warnings a task has, for the number on the tab. */
export function problemCount(taskId: string): number {
  return problemsOf(taskId).filter((problem) => problem.severity !== 'info').length;
}

/** How many errors a task has: the number on the tab is red when there is one. */
export function errorCount(taskId: string): number {
  return problemsOf(taskId).filter((problem) => problem.severity === 'error').length;
}

/** The problems of one file, as the Problems tab groups them. */
export type FileProblems = { path: string; problems: Problem[] };

/**
 * The problems by file, in the order of the list: a file with an error before one with only
 * warnings, as the list sorts them.
 */
export function byFile(list: Problem[]): FileProblems[] {
  const files = new Map<string, Problem[]>();
  for (const problem of list) files.set(problem.path, [...(files.get(problem.path) ?? []), problem]);
  return [...files].map(([path, problems]) => ({
    path,
    problems: [...problems].sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0)),
  }));
}

/** Where a problem is in its file, as the list says it: "49:56", or "42" without a column. */
export function placeOf(problem: Problem): string {
  return problem.column ? `${problem.line}:${problem.column}` : String(problem.line);
}

/** "4 problems", "3 errors", "1 warning". */
export function many(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`;
}

/** The message that asks the task's agent to fix what is wrong in one file. */
export function fixFilePrompt(path: string, problems: Problem[]): string {
  const lines = problems.map(
    (problem) =>
      `- ${placeOf(problem)} ${problem.severity}: ${problem.message.replace(/\s*\n\s*/g, ' ')} (${problem.from})`,
  );
  const these = problems.length === 1 ? 'this problem' : 'these problems';
  return `The editor shows ${these} in ${path}:\n\n${lines.join('\n')}\n\nFix ${problems.length === 1 ? 'it' : 'them'}, then say what you changed.`;
}
