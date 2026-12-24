import { describe, expect, it } from 'vitest';
import type { Check, DoneLine } from './checks';
import {
  changedSum,
  checksHereWords,
  doneWhenOf,
  freeNow,
  nextStep,
  readyWords,
  splitPath,
  storyName,
  taskNow,
} from './story';

const check = (title: string, state: Check['state'], more: Partial<Check> = {}): Check => ({
  id: title,
  title,
  command: '',
  kind: 'custom',
  from: 'you',
  on: true,
  state,
  ...more,
});
const line = (done: boolean, from: DoneLine['from'] = 'issue'): DoneLine => ({
  id: String(Math.random()),
  text: '',
  done,
  from,
});

describe('the story of an issue at the right', () => {
  it('is called by its issue and its request, for whoever cannot see it', () => {
    expect(storyName('#12', 'pull request #128')).toBe('Issue #12 and its pull request #128');
    expect(storyName('APP-6231', null)).toBe('Issue APP-6231');
    expect(storyName(null, 'merge request !48')).toBe('Merge request !48');
  });

  it('splits a path so that its folder gives way first', () => {
    expect(splitPath('src/settings/security/Modal.tsx')).toEqual({
      folder: 'src/settings/security/',
      name: 'Modal.tsx',
    });
    expect(splitPath('README.md')).toEqual({ folder: '', name: 'README.md' });
  });

  it('adds up what a branch changes', () => {
    expect(changedSum([])).toEqual({ files: 0, added: 0, removed: 0 });
    expect(
      changedSum([
        { added: 120, removed: 0 },
        { added: 86, removed: 5 },
      ]),
    ).toEqual({ files: 2, added: 206, removed: 5 });
  });

  it('counts the lines of "Done when" that came with the issue, and only those', () => {
    expect(doneWhenOf(undefined)).toBeNull();
    expect(doneWhenOf({ lines: [line(true, 'you')] })).toBeNull();
    expect(doneWhenOf({ lines: [line(true), line(true), line(false), line(true, 'you')] })).toEqual({
      done: 2,
      total: 3,
    });
  });

  it("says the task's own checks in a few words: what failed, what runs, how many pass", () => {
    expect(checksHereWords(undefined)).toBeNull();
    expect(checksHereWords({ checks: [check('Lint', 'passed', { on: false })] })).toBeNull();
    expect(checksHereWords({ checks: [check('Lint is clean', 'passed'), check('Unit tests pass', 'failed')] })).toBe(
      '1 check fails here: Unit tests pass',
    );
    // A failure from before the last change is no verdict.
    expect(checksHereWords({ checks: [check('Unit tests pass', 'failed', { stale: true })] })).toBe(
      '0 of 1 check passes here',
    );
    expect(checksHereWords({ checks: [check('Lint is clean', 'passed'), check('Types', 'running')] })).toBe(
      '1 check runs here',
    );
    expect(checksHereWords({ checks: [check('Lint is clean', 'passed')] })).toBe('its check passes here');
    expect(checksHereWords({ checks: [check('A', 'passed'), check('B', 'passed'), check('C', 'passed')] })).toBe(
      'all 3 checks pass here',
    );
    expect(checksHereWords({ checks: [check('A', 'passed'), check('B', 'none')] })).toBe('1 of 2 checks pass here');
  });

  it('says what makes a request ready: who approved it, what passed, that nothing conflicts', () => {
    expect(readyWords(['jonas'], { state: 'passed', passed: 49 }, true)).toBe(
      'Approved by jonas, 49 checks passed and nothing conflicts.',
    );
    expect(readyWords([], { state: 'passed', passed: 1 }, true)).toBe('1 check passed and nothing conflicts.');
    expect(readyWords([], { state: 'none', passed: 0 }, null)).toBe('Nothing stands in the way.');
  });

  it('offers the press for what waits first on a request, in the order of the words at its head', () => {
    const open = {
      state: 'open' as const,
      draft: false,
      mergeable: true,
      checks: { state: 'passed' as const },
      review: 'none' as const,
    };
    expect(nextStep({ ...open, state: 'merged' }, null, true, null)).toBe('merged');
    expect(nextStep({ ...open, draft: true, mergeable: false }, { failed: 1 }, false, null)).toBe('draft');
    expect(nextStep({ ...open, mergeable: false }, { failed: 1 }, false, null)).toBe('failedHere');
    expect(nextStep({ ...open, mergeable: false, checks: { state: 'failed' } }, null, false, null)).toBe('conflicts');
    expect(nextStep({ ...open, checks: { state: 'failed' }, review: 'changes_requested' }, null, false, null)).toBe(
      'checksFailed',
    );
    expect(nextStep({ ...open, review: 'changes_requested' }, null, false, { holds: true, act: 'start' })).toBe(
      'changes',
    );
    expect(nextStep(open, null, false, { holds: true, act: 'start' })).toBe('jobs');
    expect(nextStep(open, null, false, { holds: true, act: null })).toBe('jobsElsewhere');
    expect(nextStep({ ...open, checks: { state: 'waiting' } }, null, false, null)).toBe('manualUnread');
    expect(nextStep({ ...open, checks: { state: 'pending' } }, null, false, null)).toBe('pending');
    expect(nextStep(open, { running: 2 }, false, null)).toBe('runningHere');
    expect(nextStep(open, null, false, null)).toBe('workingOut');
    expect(nextStep(open, null, true, null)).toBe('ready');
    // A manual job that may fail holds nothing back.
    expect(nextStep(open, null, true, { holds: false, act: 'start' })).toBe('ready');
  });

  it('says where a task without a request stands, as Home does', () => {
    expect(taskNow('turn', 'Claude', 'Done: the modal is in.')).toEqual({
      tone: 'bad',
      chip: 'Your turn',
      title: 'Claude ended its turn',
      hint: 'Done: the modal is in.',
    });
    expect(taskNow('needs', 'Codex', 'Run npm test?').title).toBe('Codex asks before it acts');
    expect(taskNow('running', 'Gemini', '').tone).toBe('wait');
  });

  it('says that nobody works on an issue yet, and what starting a task does to it', () => {
    expect(freeNow('Todo', 'APP-6231', true)).toEqual({
      tone: 'wait',
      chip: 'Todo',
      title: 'No task yet',
      hint: 'A task works on it on a branch of its own. Starting it moves APP-6231 to In progress.',
    });
    expect(freeNow('', '#14', false)).toEqual({
      tone: 'wait',
      chip: 'Open',
      title: 'No task yet',
      hint: 'A task works on it on a branch of its own.',
    });
  });
});
