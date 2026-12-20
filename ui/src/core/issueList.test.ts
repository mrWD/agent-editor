import { describe, expect, it } from 'vitest';
import {
  countWords,
  cycleWhen,
  cycleWords,
  groupOf,
  holds,
  inCycle,
  inGroups,
  ISSUE_SORTS,
  looked,
  readGroup,
  readSort,
  statesOf,
  wordsOf,
  type Cycle,
  type Read,
} from './issueList';

type Row = { key: string; title: string; state: string; at: number; labels: string[]; who: string | null };

const rows: Row[] = [
  {
    key: 'APP-12',
    title: 'Login allows unlimited attempts',
    state: 'In Progress',
    at: 300,
    labels: ['auth'],
    who: 'Ann',
  },
  { key: 'APP-9', title: 'orders need pagination', state: 'Backlog', at: 100, labels: [], who: null },
  { key: 'APP-101', title: 'Billing page is slow', state: 'Backlog', at: 200, labels: ['perf', 'billing'], who: 'Cy' },
];
const read = (row: Row): Read => ({
  key: row.key,
  title: row.title,
  state: row.state,
  changedAt: row.at,
  more: [...row.labels, row.who],
});
const keys = (list: Row[]) => list.map((row) => row.key);

describe('a list of issues that is searched', () => {
  it('finds by the name, the key, the state, a label and who has it, whatever the case', () => {
    expect(keys(looked(rows, 'PAGINATION', 'tracker', read))).toEqual(['APP-9']);
    expect(keys(looked(rows, 'app-12', 'tracker', read))).toEqual(['APP-12']);
    expect(keys(looked(rows, 'backlog', 'tracker', read))).toEqual(['APP-9', 'APP-101']);
    expect(keys(looked(rows, 'perf', 'tracker', read))).toEqual(['APP-101']);
    expect(keys(looked(rows, 'ann', 'tracker', read))).toEqual(['APP-12']);
  });

  it('wants every word of the search, anywhere in the issue', () => {
    expect(wordsOf('  Billing   BACKLOG ')).toEqual(['billing', 'backlog']);
    expect(keys(looked(rows, 'billing backlog', 'tracker', read))).toEqual(['APP-101']);
    expect(keys(looked(rows, 'billing progress', 'tracker', read))).toEqual([]);
    expect(holds(read(rows[0]), [])).toBe(true);
  });

  it('leaves the list as it is for an empty search, and never changes what it was given', () => {
    const before = [...rows];
    expect(looked(rows, '   ', 'tracker', read)).toEqual(rows);
    looked(rows, '', 'name', read);
    expect(rows).toEqual(before);
    // The things in the list are the very things that were given.
    expect(looked(rows, 'login', 'key', read)[0]).toBe(rows[0]);
  });
});

describe('a list of issues that is ordered', () => {
  it('orders by when an issue changed, either way', () => {
    expect(keys(looked(rows, '', 'newest', read))).toEqual(['APP-12', 'APP-101', 'APP-9']);
    expect(keys(looked(rows, '', 'oldest', read))).toEqual(['APP-9', 'APP-101', 'APP-12']);
  });

  it('orders by name without minding capitals, and by key with its number read as a number', () => {
    expect(keys(looked(rows, '', 'name', read))).toEqual(['APP-101', 'APP-12', 'APP-9']);
    expect(keys(looked(rows, '', 'key', read))).toEqual(['APP-9', 'APP-12', 'APP-101']);
  });

  it('orders by state and keeps the tracker’s order among the ones that stand the same', () => {
    expect(keys(looked(rows, '', 'state', read))).toEqual(['APP-9', 'APP-101', 'APP-12']);
  });

  it('orders what a search left', () => {
    expect(keys(looked(rows, 'backlog', 'newest', read))).toEqual(['APP-101', 'APP-9']);
  });

  it('reads a kept order only when it is one there is', () => {
    expect(ISSUE_SORTS.map(([sort]) => sort)).toEqual([
      'tracker',
      'newest',
      'oldest',
      'name',
      'key',
      'state',
      'priority',
    ]);
    expect(readSort('name')).toBe('name');
    expect(readSort('sideways')).toBe('tracker');
    expect(readSort(null)).toBe('tracker');
  });
});

describe('how many of a list are on show', () => {
  it('says the whole count without a search and "of" with one', () => {
    expect(countWords(12, 12, '')).toBe('12 open');
    expect(countWords(3, 12, 'login')).toBe('3 of 12 open');
    expect(countWords(0, 5, 'x', 'unresolved')).toBe('0 of 5 unresolved');
    expect(countWords(5, 5, '   ', 'unresolved')).toBe('5 unresolved');
    // A state or a cycle that is picked narrows the list as a search does.
    expect(countWords(4, 12, '', 'open', true)).toBe('4 of 12 open');
  });
});

describe('the states of a list, in the order of the work', () => {
  const read = (key: string, state: string, stateType?: string): Read => ({
    key,
    title: key,
    state,
    changedAt: 0,
    stateType,
  });
  const linear = [
    read('APP-1', 'Backlog', 'backlog'),
    read('APP-2', 'Todo', 'unstarted'),
    read('APP-3', 'In Progress', 'started'),
    read('APP-4', 'Triage', 'triage'),
    read('APP-5', 'Ready for Review', 'started'),
    read('APP-6', 'Todo', 'unstarted'),
  ];

  it('puts what is being done first, then what is next, then what nobody looked at, then what waits', () => {
    expect(statesOf(linear)).toEqual([
      { state: 'In Progress', count: 1 },
      { state: 'Ready for Review', count: 1 },
      { state: 'Todo', count: 2 },
      { state: 'Triage', count: 1 },
      { state: 'Backlog', count: 1 },
    ]);
    // The same order for the list itself, and the tracker's own among the ones of one state.
    expect(looked(linear, '', 'state', (one) => one).map((one) => one.key)).toEqual([
      'APP-3',
      'APP-5',
      'APP-2',
      'APP-6',
      'APP-4',
      'APP-1',
    ]);
  });

  it('goes by the name where a tracker says nothing of the kind', () => {
    expect(statesOf([read('#2', 'open'), read('#1', 'closed'), read('#3', 'open')])).toEqual([
      { state: 'closed', count: 1 },
      { state: 'open', count: 2 },
    ]);
  });

  it('puts what is over after what waits: done, given up, a copy of another issue, and a kind nobody knows last', () => {
    const over = [
      read('APP-1', 'Something new', 'a-kind-of-tomorrow'),
      read('APP-2', 'Duplicate', 'duplicate'),
      read('APP-3', 'Canceled', 'canceled'),
      read('APP-4', 'Done', 'completed'),
      read('APP-5', 'Backlog', 'backlog'),
    ];
    expect(statesOf(over).map((one) => one.state)).toEqual([
      'Backlog',
      'Done',
      'Canceled',
      'Duplicate',
      'Something new',
    ]);
  });
});

describe('the cycle an issue is planned for', () => {
  const day = 24 * 60 * 60 * 1000;
  const now = 100 * day;
  const cycle = (number: number, from: number, name = ''): Cycle => ({
    number,
    name,
    startsAt: now + from * day,
    endsAt: now + (from + 14) * day,
  });
  const [past, current, next, later] = [cycle(40, -20), cycle(41, -3), cycle(42, 11), cycle(43, 25, 'Launch')];
  const all = [past, current, next, later];

  it('is over, going, the next to begin, or further off', () => {
    expect(all.map((one) => cycleWhen(one, now, all))).toEqual(['past', 'current', 'next', 'later']);
  });

  it('is what the issues on show are picked by', () => {
    expect(inCycle(current, 'current', now, all)).toBe(true);
    expect(inCycle(next, 'current', now, all)).toBe(false);
    expect(inCycle(next, 'next', now, all)).toBe(true);
    // An issue in no cycle is on show with all of them and under "In no cycle" alone.
    expect(inCycle(null, 'all', now, all)).toBe(true);
    expect(inCycle(undefined, 'current', now, all)).toBe(false);
    expect(inCycle(null, 'none', now, all)).toBe(true);
    expect(inCycle(current, 'none', now, all)).toBe(false);
  });

  it('is said by its name, or its number, and "now" for the one that is going', () => {
    expect(cycleWords(current, now)).toBe('Cycle 41, now');
    expect(cycleWords(next, now)).toBe('Cycle 42');
    expect(cycleWords(later, now)).toBe('Launch');
  });
});

describe('a list of issues by priority and in groups (#120)', () => {
  type Item = Read & { id: string };
  const item = (id: string, more: Partial<Read>): Item => ({
    id,
    key: id,
    title: id,
    state: 'Todo',
    changedAt: 0,
    ...more,
  });
  const list: Item[] = [
    item('none', { project: 'Appose Agent' }),
    item('low', { priority: 4, priorityLabel: 'Low', project: null, state: 'Backlog', stateType: 'backlog' }),
    item('urgent', {
      priority: 1,
      priorityLabel: 'Urgent',
      project: 'Billing',
      stateType: 'started',
      state: 'In Progress',
    }),
    item('high', { priority: 2, priorityLabel: 'High', project: 'Appose Agent' }),
  ];
  const ids = (items: Item[]) => items.map((one) => one.id);
  const same = (one: Item) => one;

  it('orders by priority: urgent first, and the issues with none set last', () => {
    expect(ids(looked(list, '', 'priority', same))).toEqual(['urgent', 'high', 'low', 'none']);
  });

  it('puts the issues in groups by project, by name, with the ones of no project last', () => {
    expect(ids(inGroups(list, 'project', same))).toEqual(['none', 'high', 'urgent', 'low']);
    expect(groupOf(list[1]!, 'project').name).toBe('No project');
  });

  it('puts the issues in groups by priority, each group named as the tracker names it', () => {
    expect(ids(inGroups(list, 'priority', same))).toEqual(['urgent', 'high', 'low', 'none']);
    expect(list.map((one) => groupOf(one, 'priority').name)).toEqual(['No priority', 'Low', 'Urgent', 'High']);
  });

  it('keeps the order picked inside a group, and the list as it is without groups', () => {
    const byName = looked(list, '', 'name', same);
    expect(ids(inGroups(byName, 'project', same))).toEqual(['high', 'none', 'urgent', 'low']);
    expect(ids(inGroups(list, 'none', same))).toEqual(ids(list));
    // By state in the order of the work: started, then backlog, then states of no known kind.
    expect(ids(inGroups(list, 'state', same))).toEqual(['urgent', 'low', 'none', 'high']);
  });

  it('reads a kept grouping, and anything else as none', () => {
    expect(readGroup('project')).toBe('project');
    expect(readGroup('colour')).toBe('none');
    expect(readGroup(null)).toBe('none');
  });
});
