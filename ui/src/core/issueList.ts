import { createSignal } from 'solid-js';

/**
 * A list of issues as a person looks through it: only the ones that hold the
 * words typed into the search, in the order picked. The same for the issues of
 * a tracker and for the errors of Sentry: each says what is read in it.
 */

/** How a list is ordered. */
export type IssueSort = 'tracker' | 'newest' | 'oldest' | 'name' | 'key' | 'state' | 'priority';

/** The orders there are, each with the words it is picked by. The first is how the tracker lists them. */
export const ISSUE_SORTS: readonly (readonly [IssueSort, string])[] = [
  ['tracker', 'As the tracker lists them'],
  ['newest', 'Changed last, first'],
  ['oldest', 'Changed longest ago, first'],
  ['name', 'By name'],
  ['key', 'By key'],
  ['state', 'By state'],
  ['priority', 'By priority'],
];

/** What of an issue is searched and ordered by. */
export type Read = {
  key: string;
  title: string;
  /** How it stands, as its row says it: "In Progress", "open", or the level of an error. */
  state: string;
  /** When it last changed. */
  changedAt: number;
  /** Whatever else its row shows and can be searched for: labels, who has it. */
  more?: readonly (string | null)[];
  /** What kind of state it is, where the tracker says: the order of the work goes by it. */
  stateType?: string;
  /** The project it belongs to, where the tracker has projects. */
  project?: string | null;
  /** How urgent it is, as Linear numbers it: 1 urgent … 4 low, 0 (or nothing) none set. */
  priority?: number;
  /** The tracker's word for the priority, such as "High". */
  priorityLabel?: string;
};

/** Where a priority stands: urgent first, low last, and an issue with none set after all. */
export function priorityRank(read: Pick<Read, 'priority'>): number {
  const priority = read.priority ?? 0;
  return priority >= 1 && priority <= 4 ? priority : 5;
}

/**
 * Where a kind of state stands in the order of the work: what is being done first, then what is
 * next, then what nobody has looked at, then what waits, and last what is over: done, given up,
 * or a copy of another issue. A team calls its states what it likes, and the alphabet puts
 * "Backlog" before "In Progress"; Linear says of each what kind it is. A kind that is not known
 * here comes after all of these.
 */
const STATE_ORDER = ['started', 'unstarted', 'triage', 'backlog', 'completed', 'canceled', 'duplicate'];

function stateRank(read: Pick<Read, 'stateType'>): number {
  const at = STATE_ORDER.indexOf(read.stateType ?? '');
  return at === -1 ? STATE_ORDER.length : at;
}

/** The states a list has issues in, each with how many, in the order of the work and then by name. */
export function statesOf(reads: readonly Read[]): { state: string; count: number }[] {
  const found = new Map<string, { state: string; count: number; rank: number }>();
  for (const read of reads) {
    const one = found.get(read.state) ?? { state: read.state, count: 0, rank: stateRank(read) };
    one.count += 1;
    found.set(read.state, one);
  }
  return [...found.values()]
    .sort((a, b) => a.rank - b.rank || byText(a.state, b.state))
    .map(({ state, count }) => ({ state, count }));
}

// ----- cycles -----

/** A cycle an issue is planned for: when it begins and ends, in milliseconds. */
export type Cycle = { number: number; name: string; startsAt: number; endsAt: number };

/** Which issues are on show by their cycle: all of them, the ones of the cycle that is going, of the one after it, or of none. */
export type CycleFilter = 'all' | 'current' | 'next' | 'none';

export const CYCLE_FILTERS: readonly (readonly [CycleFilter, string])[] = [
  ['all', 'Every cycle'],
  ['current', 'This cycle'],
  ['next', 'Next cycle'],
  ['none', 'In no cycle'],
];

/** Where a cycle stands at a moment: over, going, the next to begin, or further off. */
export function cycleWhen(cycle: Cycle, now: number, all: readonly Cycle[]): 'past' | 'current' | 'next' | 'later' {
  if (cycle.endsAt <= now) return 'past';
  if (cycle.startsAt <= now) return 'current';
  // The next one is the first to begin after now, of each team alike: teams share a calendar or do not.
  const soonest = Math.min(...all.filter((one) => one.startsAt > now).map((one) => one.startsAt));
  return cycle.startsAt === soonest ? 'next' : 'later';
}

/** Whether an issue is on show under a filter of cycles. */
export function inCycle(cycle: Cycle | null | undefined, filter: CycleFilter, now: number, all: readonly Cycle[]) {
  if (filter === 'all') return true;
  if (filter === 'none') return !cycle;
  return Boolean(cycle) && cycleWhen(cycle!, now, all) === filter;
}

/** A cycle as a row says it: its name, or "Cycle 42", and "now" for the one that is going. */
export function cycleWords(cycle: Cycle, now: number): string {
  const name = cycle.name.trim() || `Cycle ${cycle.number}`;
  return cycle.startsAt <= now && now < cycle.endsAt ? `${name}, now` : name;
}

/** The words of a search: what is typed, in small letters, cut at the spaces. */
export function wordsOf(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** Whether an issue holds every word of the search, in its key, its name, its state or the rest its row shows. */
export function holds(read: Read, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const text = [read.key, read.title, read.state, ...(read.more ?? [])].filter(Boolean).join('\n').toLowerCase();
  return words.every((word) => text.includes(word));
}

const byText = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/**
 * The issues that hold the search, in the order picked. The things in the list stay the very
 * things they were, so a row that is drawn stays drawn. Where two stand the same, the tracker's
 * order decides. "APP-9" comes before "APP-12": numbers in a key or a name are read as numbers.
 */
export function looked<T>(list: readonly T[], query: string, sort: IssueSort, read: (item: T) => Read): T[] {
  const words = wordsOf(query);
  const found = list.filter((item) => holds(read(item), words));
  if (sort === 'tracker') return found;
  const order: Record<Exclude<IssueSort, 'tracker'>, (a: Read, b: Read) => number> = {
    newest: (a, b) => b.changedAt - a.changedAt,
    oldest: (a, b) => a.changedAt - b.changedAt,
    name: (a, b) => byText(a.title, b.title),
    key: (a, b) => byText(a.key, b.key),
    // In the order of the work where the tracker says what kind a state is, then by its name.
    state: (a, b) => stateRank(a) - stateRank(b) || byText(a.state, b.state),
    priority: (a, b) => priorityRank(a) - priorityRank(b),
  };
  // Sorting keeps the order of what compares the same, in every engine the interface runs in.
  return found.sort((a, b) => order[sort](read(a), read(b)));
}

/**
 * "12 open", or "3 of 12 open" when a search or a filter leaves fewer on show: how many of a
 * list are on show. `narrowed` says that something besides the search narrows the list.
 */
export function countWords(shown: number, all: number, query: string, word = 'open', narrowed = false): string {
  return wordsOf(query).length === 0 && !narrowed ? `${all} ${word}` : `${shown} of ${all} ${word}`;
}

/** Where the order is kept: in this browser, as the theme is. */
export const ISSUE_SORT_KEY = 'ae.issues.sort';

/** What was kept, if it is one of the orders there are; else the tracker's. */
export function readSort(kept: string | null): IssueSort {
  return ISSUE_SORTS.find(([sort]) => sort === kept)?.[0] ?? 'tracker';
}

function stored(): IssueSort {
  try {
    return readSort(localStorage.getItem(ISSUE_SORT_KEY));
  } catch {
    // Storage may be refused; the lists are then in the tracker's order.
    return 'tracker';
  }
}

const [issueSort, setSort] = createSignal<IssueSort>(stored());

/** The order the lists of issues are in. */
export { issueSort };

export function setIssueSort(sort: IssueSort) {
  setSort(sort);
  try {
    if (sort === 'tracker') localStorage.removeItem(ISSUE_SORT_KEY);
    else localStorage.setItem(ISSUE_SORT_KEY, sort);
  } catch {
    // The choice then holds for this window only.
  }
}

/** What a list is put in groups by, each group under a head: nothing, the state, the project, the priority. */
export type IssueGroup = 'none' | 'state' | 'project' | 'priority';

export const ISSUE_GROUPS: readonly (readonly [IssueGroup, string])[] = [
  ['none', 'No groups'],
  ['state', 'By state'],
  ['project', 'By project'],
  ['priority', 'By priority'],
];

/** The group an issue is in, as its head says it, and where the group stands among the others. */
export function groupOf(read: Read, group: Exclude<IssueGroup, 'none'>): { name: string; rank: number | string } {
  if (group === 'state') return { name: read.state, rank: stateRank(read) };
  if (group === 'priority') {
    const rank = priorityRank(read);
    return { name: rank === 5 ? 'No priority' : read.priorityLabel || `Priority ${rank}`, rank };
  }
  // Projects by name, and the issues of no project after them.
  return read.project
    ? { name: read.project, rank: read.project.toLowerCase() }
    : { name: 'No project', rank: '\uffff' };
}

/**
 * A list put in groups: the groups in their order (the order of the work, urgent first, projects
 * by name), and inside a group the order the list was in. With no groups, the list as it is.
 */
export function inGroups<T>(list: readonly T[], group: IssueGroup, read: (item: T) => Read): T[] {
  if (group === 'none') return [...list];
  const rankOf = (item: T) => {
    const { name, rank } = groupOf(read(item), group);
    return [rank, name] as const;
  };
  const compare = (a: T, b: T) => {
    const [ra, na] = rankOf(a);
    const [rb, nb] = rankOf(b);
    if (ra !== rb) return typeof ra === 'number' && typeof rb === 'number' ? ra - rb : String(ra) < String(rb) ? -1 : 1;
    return byText(na, nb);
  };
  return [...list].sort(compare);
}

/** Where the grouping is kept: in this browser, as the order is. */
export const ISSUE_GROUP_KEY = 'ae.issues.group';

export function readGroup(kept: string | null): IssueGroup {
  return ISSUE_GROUPS.find(([group]) => group === kept)?.[0] ?? 'none';
}

function storedGroup(): IssueGroup {
  try {
    return readGroup(localStorage.getItem(ISSUE_GROUP_KEY));
  } catch {
    return 'none';
  }
}

const [issueGroup, setGroup] = createSignal<IssueGroup>(storedGroup());

/** What the lists of issues are put in groups by. */
export { issueGroup };

export function setIssueGroup(group: IssueGroup) {
  setGroup(group);
  try {
    if (group === 'none') localStorage.removeItem(ISSUE_GROUP_KEY);
    else localStorage.setItem(ISSUE_GROUP_KEY, group);
  } catch {
    // The choice then holds for this window only.
  }
}
