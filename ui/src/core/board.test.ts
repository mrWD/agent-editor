import { describe, expect, it } from 'vitest';
import {
  BOARD_GAP,
  columnOf,
  foldedColumns,
  inColumn,
  LEAST_COLUMN,
  planStep,
  projectsWords,
  RAIL,
  startOfDay,
  startOfWeek,
} from './board';
import type { Stage } from './stages';

const four = [
  { id: 'needs', count: 2 },
  { id: 'working', count: 3 },
  { id: 'ready', count: 1 },
  { id: 'merged', count: 1 },
];
/** The width four columns need when `open` of them are open. */
const room = (open: number) => open * LEAST_COLUMN + (4 - open) * RAIL + 3 * BOARD_GAP;

describe('the columns of the board on Home', () => {
  it('puts every stage in one of four columns', () => {
    const stages: Stage[] = ['needs', 'turn', 'running', 'checks', 'hand', 'ready', 'merged'];
    expect(stages.map(columnOf)).toEqual(['needs', 'needs', 'working', 'working', 'working', 'ready', 'merged']);
  });

  it('lists a question before a turn, and an agent at work before checks and work by hand', () => {
    const tasks: { id: string; stage: Stage }[] = [
      { id: 'a', stage: 'turn' },
      { id: 'b', stage: 'hand' },
      { id: 'c', stage: 'needs' },
      { id: 'd', stage: 'checks' },
      { id: 'e', stage: 'running' },
      { id: 'f', stage: 'turn' },
    ];
    const of = (column: Parameters<typeof inColumn>[0]) =>
      inColumn(column, tasks, (task) => task.stage).map((task) => task.id);
    expect(of('needs')).toEqual(['c', 'a', 'f']);
    expect(of('working')).toEqual(['e', 'd', 'b']);
    expect(of('ready')).toEqual([]);
  });

  it('folds nothing while every column has its room', () => {
    expect(foldedColumns(room(4), four)).toEqual([]);
    expect(foldedColumns(2000, four)).toEqual([]);
  });

  it('folds the columns with the fewest tasks first, the one further right first of two alike', () => {
    expect(foldedColumns(room(4) - 1, four)).toEqual(['merged']);
    expect(foldedColumns(room(2), four)).toEqual(['ready', 'merged']);
    expect(foldedColumns(room(1), four)).toEqual(['needs', 'ready', 'merged']);
  });

  it('keeps a column the user unfolded open, and always one at least', () => {
    expect(foldedColumns(room(2), four, ['merged'])).toEqual(['needs', 'ready']);
    expect(foldedColumns(room(1), four, ['ready', 'merged'])).toEqual(['needs', 'working', 'merged']);
    expect(foldedColumns(10, four)).toEqual(['needs', 'ready', 'merged']);
  });
});

describe('how far an agent is along its plan', () => {
  it('says the step in progress, of how many, and what it is', () => {
    expect(
      planStep([
        { content: 'Read the cart', status: 'completed' },
        { content: ' Write a test that fails ', status: 'in_progress' },
        { content: 'Fix it', status: 'pending' },
        { content: 'Run the tests', status: 'pending' },
      ]),
    ).toEqual({ at: 2, of: 4, done: 1, now: 'Write a test that fails' });
  });

  it('takes the step after the last one done when none is in progress, and the last when all are done', () => {
    expect(
      planStep([
        { content: 'One', status: 'completed' },
        { content: 'Two', status: 'pending' },
      ]),
    ).toEqual({ at: 2, of: 2, done: 1, now: 'Two' });
    expect(planStep([{ content: 'One', status: 'completed' }])).toEqual({ at: 1, of: 1, done: 1, now: 'One' });
    expect(planStep([])).toBeNull();
    expect(planStep(null)).toBeNull();
  });
});

describe('the projects a count of tasks is in', () => {
  it('names one or two, and counts more', () => {
    expect(projectsWords(['shop'])).toBe('shop');
    expect(projectsWords(['frontend', 'backend'])).toBe('frontend and backend');
    expect(projectsWords(['a', 'b', 'c'])).toBe('3 projects');
    expect(projectsWords([])).toBe('no project');
  });
});

describe('what "today" and "this week" are', () => {
  it("starts a day at midnight and a week on its Monday, on this computer's clock", () => {
    // Thursday, 17 December 2026, a quarter past three in the afternoon.
    const thursday = new Date(2026, 11, 17, 15, 15).getTime();
    expect(startOfDay(thursday)).toBe(new Date(2026, 11, 17).getTime());
    expect(startOfWeek(thursday)).toBe(new Date(2026, 11, 14).getTime());
    // A Monday is the start of its own week, and a Sunday belongs to the week before.
    expect(startOfWeek(new Date(2026, 11, 14, 9).getTime())).toBe(new Date(2026, 11, 14).getTime());
    expect(startOfWeek(new Date(2026, 11, 20, 23).getTime())).toBe(new Date(2026, 11, 14).getTime());
  });
});
