import { describe, expect, it } from 'vitest';
import {
  AUTOMATION_RUNS_KEPT,
  changed,
  draftOf,
  listWords,
  nextWords,
  readsWords,
  runsWords,
  savedOf,
  thenWords,
  whenWords,
} from './automations';
import type { Automation, AutomationRun } from './store';

const DAY = 86_400_000;
const names = { agent: (id: string) => (id === 'claude' ? 'Claude' : id), project: (id: string) => id };
const ago = (at: number) => `at ${at}`;

const rule = (fields: Partial<Automation>): Automation => ({
  id: 'own-1',
  name: 'Morning look',
  on: true,
  when: { kind: 'daily', at: '03:00' },
  then: { kind: 'startTask', agentId: 'claude', text: 'Look at the limiter' },
  projects: [],
  builtIn: false,
  lastRun: null,
  lastNote: null,
  runsThatDay: 0,
  runs: [],
  nextRun: null,
  ...fields,
});
const run = (at: number, outcome: AutomationRun['outcome'] = 'done'): AutomationRun => ({
  at,
  outcome,
  note: '',
  tasks: [],
  byHand: false,
});

describe('the words of an automation', () => {
  it('say what sets it off and what it does', () => {
    expect(whenWords({ kind: 'weekdays', at: '09:00' })).toBe('Every weekday at 09:00');
    expect(whenWords({ kind: 'issueLabeled', label: 'agent' })).toBe('When a new issue has the label agent');
    const label = { kind: 'issueLabeled', label: 'agent' } as const;
    expect(thenWords(label, { kind: 'startTask', agentId: 'claude', text: '' }, names.agent)).toBe(
      'start a task on it with Claude',
    );
    expect(thenWords({ kind: 'merged' }, { kind: 'cleanUp' }, names.agent)).toBe(
      'archive the task and delete its working copy and branch',
    );
  });

  it('read the form as one sentence', () => {
    const draft = draftOf(null, 'claude');
    expect(readsWords({ ...draft, trigger: 'weekdays', at: '09:00' }, names)).toBe(
      'Every weekday at 09:00, Claude starts a task in each project.',
    );
    expect(readsWords({ ...draft, projects: ['frontend', 'backend', 'docs'] }, names)).toBe(
      'Every day at 03:00, Claude starts a task in each of frontend, backend and docs.',
    );
    expect(readsWords({ ...draft, trigger: 'issueLabeled', label: ' agent ', projects: ['frontend'] }, names)).toBe(
      'When a new issue in frontend has the label agent, Claude starts a task on it.',
    );
    expect(readsWords({ ...draft, trigger: 'requestOpened', which: 'e2e' }, names)).toBe(
      'When a merge request opens, the end-to-end tests of its task start.',
    );
    // A built-in one reads as what it does, which no form holds.
    expect(readsWords({ ...draft, trigger: 'merged' }, names, { kind: 'cleanUp' })).toBe(
      'When a merge request is merged, its task is archived and its working copy and branch deleted, unless files there are not committed.',
    );
    expect(listWords(['a'])).toBe('a');
    expect(listWords(['a', 'b'])).toBe('a and b');
  });

  it('send what was typed, and tell a changed form from the rule it was filled from', () => {
    const saved = rule({ when: { kind: 'issueLabeled', label: 'bug' }, projects: ['b', 'a'] });
    const draft = draftOf(saved, 'other');
    expect(draft.agentId).toBe('claude');
    expect(changed(draft, saved, 'other')).toBe(false);
    expect(changed({ ...draft, projects: ['a', 'b'] }, saved, 'other')).toBe(false);
    expect(changed({ ...draft, label: 'agent' }, saved, 'other')).toBe(true);
    // A request that opens runs checks: what to tell an agent is not sent.
    expect(savedOf({ ...draft, name: ' E2E ', trigger: 'requestOpened', which: 'e2e' })).toEqual({
      name: 'E2E',
      when: { kind: 'requestOpened' },
      then: { kind: 'runChecks', which: 'e2e' },
      projects: ['a', 'b'],
    });
  });

  it('say what it did lately, and never more than the core kept', () => {
    const now = 100 * DAY;
    expect(runsWords(rule({}), now, ago)).toBe('never ran');
    const week = [run(now - DAY), run(now - 2 * DAY, 'heldBack'), run(now - 3 * DAY, 'failed'), run(now - 9 * DAY)];
    expect(runsWords(rule({ runs: week }), now, ago)).toBe('3 runs in 7 days, 1 held back, 1 failed');
    expect(runsWords(rule({ runs: [run(now - 9 * DAY)] }), now, ago)).toBe(`last ran at ${now - 9 * DAY}`);
    // Written down before runs were kept: only the last one is known.
    expect(runsWords(rule({ lastRun: 5 }), now, ago)).toBe('last ran at 5');
    const busy = Array.from({ length: AUTOMATION_RUNS_KEPT }, (_, n) => run(now - n * 1000));
    expect(runsWords(rule({ runs: busy }), now, ago)).toBe('200 or more runs in 7 days');
  });

  it('say when it runs next on this clock', () => {
    const now = new Date(2026, 11, 18, 10, 0).getTime();
    expect(nextWords(now, now)).toBe('due now');
    expect(nextWords(new Date(2026, 11, 18, 23, 5).getTime(), now)).toBe('today at 23:05');
    expect(nextWords(new Date(2026, 11, 19, 3, 0).getTime(), now)).toBe('tomorrow at 03:00');
    expect(nextWords(new Date(2026, 11, 21, 9, 0).getTime(), now)).toBe('Monday at 09:00');
    expect(nextWords(new Date(2026, 11, 28, 9, 0).getTime(), now)).toBe('28 Dec at 09:00');
  });
});
