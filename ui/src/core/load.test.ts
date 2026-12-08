import { describe, expect, it } from 'vitest';
import {
  anyOver,
  batteryNote,
  chipLabel,
  chipText,
  choiceOf,
  fullest,
  heldHow,
  heldOf,
  heldWord,
  lasting,
  memoryText,
  processorText,
  readLimit,
  standing,
  type Load,
  type MemoryPool,
} from './load';

const quiet: Load = {
  limit: 70,
  available: true,
  note: null,
  window: 30,
  busy: 45,
  tasks: [{ taskId: 'a', title: 'Take the limit from config', share: 20 }],
  other: 25,
  over: false,
  overFor: null,
  holdingNew: false,
  waiting: [],
  held: [],
  asked: [],
  stuck: null,
  memory: { limit: null, over: false, pools: [] },
  driving: null,
  battery: { on: null, lowers: false, by: 20, set: 70 },
  important: [],
};

const held = {
  taskId: 'a',
  title: 'Take the limit from config',
  slowed: true,
  held: false,
  since: 1,
  share: 35,
  why: 'the processor was above 70% for 40 s (82%), and this task took 35%',
  of: 'processor' as const,
};
const busy: Load = { ...quiet, busy: 82, over: true, overFor: 40, holdingNew: true, held: [held], asked: ['a'] };

describe('the load in the header', () => {
  it('is the load and the limit, and nothing until both are known', () => {
    expect(chipText(quiet)).toBe('45% / 70%');
    expect(chipText(busy)).toBe('82% / 70%');
    expect(chipText(null)).toBeNull();
    expect(chipText({ ...quiet, limit: null })).toBeNull();
    expect(chipText({ ...quiet, busy: null })).toBeNull();
  });

  it('says how many tasks are held back, and all of it in a sentence', () => {
    expect(heldWord(quiet)).toBeNull();
    expect(heldWord(busy)).toBe('1 held');
    expect(chipLabel(quiet)).toBe('Processor: 45% busy, your limit is 70%.');
    expect(chipLabel(busy)).toBe(
      'Processor: 82% busy, your limit is 70%. Over the limit. 1 task held back by the editor.',
    );
    expect(chipLabel({ ...busy, held: [held, { ...held, taskId: 'b' }] })).toContain('2 tasks held back');
  });

  it('says where things stand', () => {
    expect(standing(quiet)).toBe('Under your limit.');
    expect(standing(busy)).toMatch(/^Over your limit for 40 s\. A short burst is no reason to act/);
    expect(standing({ ...busy, overFor: 0 })).toMatch(/^Over your limit\. /);
    expect(standing({ ...busy, over: false, overFor: null })).toBe(
      'Back under your limit. What was held back is let go one task at a time.',
    );
    expect(standing({ ...quiet, limit: 100, busy: 99 })).toBe(
      'A limit of 100% limits nothing: the load is only shown.',
    );
    expect(standing({ ...quiet, busy: null })).toBe('');
  });

  it('says what is done to a task that is held back, and finds it by its task', () => {
    expect(heldHow({ slowed: true, held: false })).toBe('Slowed down');
    expect(heldHow({ slowed: false, held: true })).toBe('Its next turn waits');
    expect(heldHow({ slowed: true, held: true })).toBe('Slowed down, and its next turn waits');
    expect(heldOf(busy, 'a')).toBe(held);
    expect(heldOf(busy, 'b')).toBeUndefined();
    expect(heldOf(null, 'a')).toBeUndefined();
  });

  it('reads a length of time as seconds, then as minutes', () => {
    expect(lasting(40)).toBe('40 s');
    expect(lasting(119)).toBe('119 s');
    expect(lasting(600)).toBe('10 min');
  });
});

describe('memory in the header', () => {
  const computer: MemoryPool = { of: 'memory', used: 62, over: false, tasks: [], other: 62 };
  const docker: MemoryPool = {
    of: 'docker',
    used: 91,
    over: true,
    tasks: [{ taskId: 'a', title: 'Take the limit from config', share: 25 }],
    other: 66,
  };
  const full: Load = { ...quiet, memory: { limit: 80, over: true, pools: [computer, docker] }, driving: 'docker' };

  it('stands beside the processor, by its fullest pool', () => {
    expect(fullest(full)).toBe(docker);
    expect(fullest(quiet)).toBeNull();
    expect(fullest({ ...full, memory: { limit: 80, over: false, pools: [] } })).toBeNull();
    expect(memoryText(full)).toBe('mem 91% / 80%');
    expect(chipText(full)).toBe('45% / 70% · mem 91% / 80%');
    expect(processorText(full)).toBe('45% / 70%');
  });

  it('is shown alone where the processor has no limit', () => {
    const alone: Load = { ...full, limit: null, busy: null, tasks: [], other: null };
    expect(chipText(alone)).toBe('mem 91% / 80%');
    expect(chipLabel(alone)).toBe('Memory: 91% taken, your limit is 80%. Over the limit.');
    expect(standing(alone)).toMatch(/^Over your limit\. /);
    expect(standing({ ...alone, memory: { limit: 100, over: false, pools: [computer] } })).toBe(
      'A limit of 100% limits nothing: the load is only shown.',
    );
  });

  it('counts as over the limit as much as the processor does', () => {
    expect(anyOver(quiet)).toBe(false);
    expect(anyOver(full)).toBe(true);
    expect(chipLabel(full)).toBe(
      'Processor: 45% busy, your limit is 70%. Memory: 91% taken, your limit is 80%. Over the limit.',
    );
    // A limit of 100 on the processor beside a real one on memory: the real one counts.
    expect(standing({ ...full, limit: 100, memory: { limit: 80, over: false, pools: [computer] } })).toBe(
      'Under your limit.',
    );
  });
});

describe('the battery', () => {
  it('is spoken of only while it lowers the limit', () => {
    expect(batteryNote(quiet)).toBeNull();
    const lowered: Load = { ...quiet, limit: 50, battery: { on: true, lowers: true, by: 20, set: 70 } };
    expect(batteryNote(lowered)).toBe('On battery: your limit of 70% is 50% for now.');
    expect(chipText(lowered)).toBe('45% / 50%');
    // On the battery without the wish for a lower limit, plugged in, and a limit that limits nothing.
    expect(batteryNote({ ...quiet, battery: { on: true, lowers: false, by: 20, set: 70 } })).toBeNull();
    expect(batteryNote({ ...lowered, limit: 70, battery: { on: false, lowers: true, by: 20, set: 70 } })).toBeNull();
    expect(batteryNote({ ...quiet, limit: 100, battery: { on: true, lowers: true, by: 20, set: 100 } })).toBeNull();
  });
});

describe('the limit in Settings', () => {
  it('is one of the offered numbers, a number of the user’s own, or none', () => {
    expect(choiceOf(null)).toBe('off');
    expect(choiceOf(50)).toBe('50');
    expect(choiceOf(70)).toBe('70');
    expect(choiceOf(90)).toBe('90');
    expect(choiceOf(80)).toBe('own');
    expect(choiceOf(100)).toBe('own');
  });

  it('takes a whole number in the range and says what is wrong with anything else', () => {
    expect(readLimit('80', 10)).toBe(80);
    expect(readLimit(' 65 % ', 10)).toBe(65);
    expect(readLimit('100', 10)).toBe(100);
    expect(readLimit('10', 10)).toBe(10);
    expect(readLimit('9', 10)).toBe('A limit is between 10 and 100 percent.');
    expect(readLimit('101', 10)).toBe('A limit is between 10 and 100 percent.');
    expect(readLimit('', 10)).toBe('A limit is a whole number of percent.');
    expect(readLimit('70.5', 10)).toBe('A limit is a whole number of percent.');
    expect(readLimit('lots', 10)).toBe('A limit is a whole number of percent.');
  });
});
