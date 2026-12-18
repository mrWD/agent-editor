/**
 * The files of a task that are not committed, as the "Not committed" part of the Changes view
 * shows them: grouped by who changed them, as the marks of who wrote each line say, and how much
 * of each file, folder or group goes into the next commit.
 */

/**
 * Who changed a file, by the lines that are marked since the last review: the task's agent, the
 * user, both of them, or nobody marked (lines that were kept after a review, a file that is not
 * text, a file that was there before git was started).
 */
export type ChangedBy = 'agent' | 'both' | 'you' | 'unmarked';

/** The order the groups are shown in. */
export const CHANGED_BY: readonly ChangedBy[] = ['agent', 'both', 'you', 'unmarked'];

export function changedBy(review: { agentLines: number; yourLines: number } | undefined): ChangedBy {
  const agent = (review?.agentLines ?? 0) > 0;
  const you = (review?.yourLines ?? 0) > 0;
  if (agent && you) return 'both';
  if (agent) return 'agent';
  return you ? 'you' : 'unmarked';
}

/** The groups that hold a file, in the order they are shown. */
export function groupsOf(paths: readonly string[], who: (path: string) => ChangedBy): ChangedBy[] {
  const present = new Set(paths.map(who));
  return CHANGED_BY.filter((group) => present.has(group));
}

/** How much of a file goes into the commit: all of it, some of its changes, or none. */
export type Ticked = 'all' | 'some' | 'none';

/** How much of several files goes into the commit, as one box for all of them says it. */
export function tickedOf(each: readonly Ticked[]): Ticked {
  if (each.length > 0 && each.every((one) => one === 'all')) return 'all';
  return each.every((one) => one === 'none') ? 'none' : 'some';
}

/** How many of the files go into the commit, in words. A file with only some of its changes ticked goes in. */
export function intoTheCommit(ticked: number, count: number): string {
  if (count === 1) return ticked === 1 ? 'It goes into the commit' : 'It stays out of the commit';
  if (ticked === count) return `All ${count} go into the commit`;
  if (ticked === 0) return `None of the ${count} go into the commit`;
  return `${ticked} of ${count} go into the commit`;
}
