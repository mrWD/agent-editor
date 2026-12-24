/**
 * The words of the story of an issue at the right of Home and Issues: what was asked, what was
 * done so far, and where its request stands, in one panel. Nothing here asks the core.
 */

import type { Checks } from './checks';
import { listed, type Standing, type Waiting } from './details';
import type { Stage } from './stages';

/** What the panel of a story is called for whoever cannot see it: "Issue #12 and its pull request #128". */
export function storyName(issueKey: string | null, request: string | null): string {
  if (issueKey && request) return `Issue ${issueKey} and its ${request}`;
  if (issueKey) return `Issue ${issueKey}`;
  return request ? request.charAt(0).toUpperCase() + request.slice(1) : 'Preview';
}

/** A path split for a narrow line: the folder, which gives way first, and the name, which is read whole. */
export function splitPath(path: string): { folder: string; name: string } {
  const at = path.lastIndexOf('/');
  return at === -1 ? { folder: '', name: path } : { folder: path.slice(0, at + 1), name: path.slice(at + 1) };
}

export type Changed = { files: number; added: number; removed: number };

/** What a branch changes, added up: how many files, how many lines came and went. */
export function changedSum(files: readonly { added: number; removed: number }[]): Changed {
  return files.reduce<Changed>(
    (sum, file) => ({ files: sum.files + 1, added: sum.added + file.added, removed: sum.removed + file.removed }),
    { files: 0, added: 0, removed: 0 },
  );
}

/** How many lines of "Done when" that came with the issue the task has confirmed. `null` while it has none of them. */
export function doneWhenOf(known: Pick<Checks, 'lines'> | undefined): { done: number; total: number } | null {
  const lines = (known?.lines ?? []).filter((line) => line.from === 'issue');
  if (lines.length === 0) return null;
  return { done: lines.filter((line) => line.done).length, total: lines.length };
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The task's own checks, those that are on, in a few words: what failed, what still runs, or how
 * many pass. A verdict from before the last change is no verdict. `null` when none is on.
 */
export function checksHereWords(known: Pick<Checks, 'checks'> | undefined): string | null {
  const on = (known?.checks ?? []).filter((check) => check.on);
  if (on.length === 0) return null;
  const failed = on.filter((check) => check.state === 'failed' && !check.stale);
  if (failed.length > 0) {
    return `${count(failed.length, 'check fails', 'checks fail')} here: ${failed.map((check) => check.title).join(', ')}`;
  }
  const running = on.filter((check) => check.state === 'running').length;
  if (running > 0) return `${count(running, 'check runs', 'checks run')} here`;
  const passed = on.filter((check) => check.state === 'passed' && !check.stale).length;
  if (passed === on.length) return on.length === 1 ? 'its check passes here' : `all ${on.length} checks pass here`;
  return `${passed} of ${count(on.length, 'check passes', 'checks pass')} here`;
}

/**
 * What the box of a request that can merge says of it: who approved it, how many checks passed,
 * that nothing conflicts. Only what the host said is said; with nothing said, nothing stands in
 * the way.
 */
export function readyWords(
  approvedBy: readonly string[],
  checks: { state: 'none' | 'pending' | 'waiting' | 'passed' | 'failed'; passed: number },
  mergeable: boolean | null,
): string {
  const parts = [
    approvedBy.length > 0 ? `approved by ${listed([...approvedBy])}` : '',
    checks.state === 'passed' && checks.passed > 0 ? `${count(checks.passed, 'check', 'checks')} passed` : '',
    mergeable === true ? 'nothing conflicts' : '',
  ].filter(Boolean);
  if (parts.length === 0) return 'Nothing stands in the way.';
  const said = listed(parts);
  return `${said.charAt(0).toUpperCase()}${said.slice(1)}.`;
}

/**
 * What the box at the head of a story says while a task works on the issue and has no request:
 * where the task stands, as Home's card says it. `said` is what the agent asked or said last.
 */
export function taskNow(stage: Stage, agent: string, said: string): Standing {
  switch (stage) {
    case 'needs':
      return { tone: 'bad', chip: 'Needs you', title: `${agent} asks before it acts`, hint: said };
    case 'running':
      return { tone: 'wait', chip: 'Working', title: `${agent} is working`, hint: said };
    case 'hand':
      return { tone: 'wait', chip: 'By hand', title: 'You work on it by hand', hint: said };
    case 'turn':
      return { tone: 'bad', chip: 'Your turn', title: `${agent} ended its turn`, hint: said };
    case 'checks':
      return { tone: 'wait', chip: 'Waiting', title: 'Waits for the checks', hint: said };
    case 'ready':
      return { tone: 'ready', chip: 'Ready', title: 'Ready to merge', hint: said };
    case 'merged':
      return { tone: 'ready', chip: 'Merged', title: 'Merged', hint: said };
  }
}

/**
 * What the box at the head of a story says of an issue nobody works on yet. `moves`: starting a
 * task moves the issue on in its tracker, as Linear's issues are moved to In progress.
 */
export function freeNow(state: string, key: string, moves: boolean): Standing {
  return {
    tone: 'wait',
    chip: state || 'Open',
    title: 'No task yet',
    hint: `A task works on it on a branch of its own.${moves ? ` Starting it moves ${key} to In progress.` : ''}`,
  };
}

/**
 * What waits first on a task's request, in the order of the words at the head of its panel (see
 * `standingOf`): a draft, what failed here, a conflict, what failed on the host, the changes
 * reviewers asked for, jobs held for a person, then what is still on its way. The box at the head
 * of the story offers the press for it.
 */
export type Next =
  | 'merged'
  | 'closed'
  | 'draft'
  | 'failedHere'
  | 'conflicts'
  | 'checksFailed'
  | 'changes'
  | 'jobs'
  | 'jobsElsewhere'
  | 'manualUnread'
  | 'pending'
  | 'runningHere'
  | 'workingOut'
  | 'ready';

export function nextStep(
  request: {
    state: 'open' | 'merged' | 'closed';
    draft: boolean;
    mergeable: boolean | null;
    checks: { state: 'none' | 'pending' | 'waiting' | 'passed' | 'failed' };
    review: 'approved' | 'changes_requested' | 'review_required' | 'none';
  },
  here: { failed?: number; running?: number } | null | undefined,
  ready: boolean,
  waiting: Pick<Waiting, 'holds' | 'act'> | null,
): Next {
  if (request.state === 'merged') return 'merged';
  if (request.state === 'closed') return 'closed';
  if (request.draft) return 'draft';
  if ((here?.failed ?? 0) > 0) return 'failedHere';
  if (request.mergeable === false) return 'conflicts';
  if (request.checks.state === 'failed') return 'checksFailed';
  if (request.review === 'changes_requested') return 'changes';
  if (waiting?.holds) return waiting.act ? 'jobs' : 'jobsElsewhere';
  if (request.checks.state === 'waiting') return 'manualUnread';
  if (request.checks.state === 'pending') return 'pending';
  if ((here?.running ?? 0) > 0) return 'runningHere';
  return ready ? 'ready' : 'workingOut';
}
