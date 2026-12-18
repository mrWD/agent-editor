/**
 * What the request card says first, in one sentence: whether the request can merge, and if not,
 * the one thing that stands in the way before all others, with what clears it when that can be
 * done from here.
 */

export type Verdict = {
  /** `ready`: nothing stands in the way. `wait`: something is still on its way. `bad`: someone must act. */
  tone: 'ready' | 'wait' | 'bad';
  title: string;
  hint: string;
  /** What clears it from the card: take the request out of draft, or go to the checks of this computer. */
  fix?: 'ready' | 'checks';
};

type Request = {
  draft: boolean;
  mergeable: boolean | null;
  checks: {
    state: 'none' | 'pending' | 'waiting' | 'passed' | 'failed';
    passed: number;
    failed: number;
    pending: number;
  };
  review: 'approved' | 'changes_requested' | 'review_required' | 'none';
};

/** How the checks of this computer stand, as the Checks view counts them. */
type Here = { failed?: number; running?: number } | null | undefined;

const some = (count: number, one: string, many: string) => (count === 1 ? `1 ${one}` : `${count} ${many}`);

/**
 * The verdict on an open request. `ready` is the core's word for it (open, not a draft, no conflict,
 * checks green, no changes asked for); `host` names the code host, `target` the branch it goes into.
 */
export function verdictOf(request: Request, here: Here, ready: boolean, host: string, target: string): Verdict {
  const failedHere = here?.failed ?? 0;
  const runningHere = here?.running ?? 0;
  const { checks } = request;
  if (request.draft) {
    return {
      tone: 'bad',
      title: 'Can’t merge yet: it is a draft',
      hint: 'Mark it as ready and reviewers are told it waits for them.',
      fix: 'ready',
    };
  }
  if (failedHere > 0) {
    return {
      tone: 'bad',
      title: `Can’t merge yet: ${some(failedHere, 'check', 'checks')} failed here`,
      hint: 'The Checks view says what failed. Fix it, or turn that check off there.',
      fix: 'checks',
    };
  }
  if (request.mergeable === false) {
    return {
      tone: 'bad',
      title: `Can’t merge yet: it conflicts with ${target}`,
      hint: `Update the branch from ${target}, then push.`,
    };
  }
  if (checks.state === 'failed') {
    return {
      tone: 'bad',
      title: `Can’t merge yet: ${some(checks.failed, 'check', 'checks')} failed on ${host}`,
      hint: 'The pipeline below says which. A failed job runs again with one press.',
    };
  }
  if (request.review === 'changes_requested') {
    return {
      tone: 'bad',
      title: 'Can’t merge yet: changes were asked for',
      hint: 'The review comments say what. The agent can address them.',
    };
  }
  if (checks.state === 'waiting') {
    return {
      tone: 'bad',
      title: `Can’t merge yet: a manual job waits on ${host}`,
      hint: 'The pipeline below goes on once it is started.',
    };
  }
  if (checks.state === 'pending') {
    return {
      tone: 'wait',
      title: `Waiting for the checks on ${host}`,
      hint: `${some(checks.pending, 'is', 'are')} still running. Merge by itself takes over from here.`,
    };
  }
  if (runningHere > 0) {
    return {
      tone: 'wait',
      title: 'Waiting for the checks here',
      hint: `${some(runningHere, 'check is', 'checks are')} still running on this computer.`,
    };
  }
  if (!ready) {
    return {
      tone: 'wait',
      title: `Waiting for ${host}`,
      hint: 'It is still working out whether the request can merge.',
    };
  }
  if (request.review === 'review_required') {
    return {
      tone: 'ready',
      title: 'Ready to merge',
      hint: `${host} still asks for a review: it may refuse the merge without one.`,
    };
  }
  return { tone: 'ready', title: 'Ready to merge', hint: 'Nothing stands in the way.' };
}

/** The words for what happens at the merge, as the footer of the card says them in one line. */
export function mergeWords(options: { squash: boolean; deleteBranch: boolean; archive: boolean }): string {
  return [
    options.squash ? 'Squash' : 'Merge commit',
    options.deleteBranch ? 'delete branch' : 'keep branch',
    options.archive ? 'archive task' : 'keep task',
  ].join(' · ');
}
