import { describe, expect, it } from 'vitest';
import {
  alsoSetUp,
  continueWords,
  didWords,
  hasCard,
  idleWords,
  isNear,
  isRefused,
  nearWords,
  racesWords,
  refusedWords,
  resetShort,
  resetWords,
  ruleOf,
  ruleValue,
  ruleWords,
  stoppedWords,
  taskStatus,
  waitingWords,
  windowName,
  windowsOf,
  type Listed,
  type Window,
} from './agentCards';
import type { RuleDid } from './store';

/** Thursday, 18 December 2026, 14:00 on this computer's clock. */
const NOW = new Date(2026, 11, 18, 14, 0).getTime();
const at = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime();
const window = (part: Partial<Window>): Window => ({
  key: 'five_hour',
  used: null,
  resetsAt: null,
  status: 'allowed',
  ...part,
});

describe('the limits an agent tells', () => {
  it('reads one window, or several, as the agent gave them', () => {
    const one = { at: 1, info: { rateLimitType: 'five_hour', utilization: 0.62, resetsAt: 1700, status: 'allowed' } };
    expect(windowsOf(one)).toEqual([{ key: 'five_hour', used: 62, resetsAt: 1_700_000, status: 'allowed' }]);
    const many = {
      at: 1,
      info: {
        unifiedWindows: {
          five_hour: { utilization: 0.18, resetsAt: 10 },
          seven_day_opus: { utilization: 0.84, status: 'allowed_warning' },
        },
      },
    };
    expect(windowsOf(many).map((one) => [one.key, one.used, one.status])).toEqual([
      ['five_hour', 18, null],
      ['seven_day_opus', 84, 'allowed_warning'],
    ]);
    // An agent that tells nothing has no windows.
    expect(windowsOf(null)).toEqual([]);
    expect(windowsOf({ at: 1, info: {} })).toEqual([]);
    expect(['five_hour', 'seven_day', 'seven_day_opus', 'overage'].map(windowName)).toEqual([
      '5-hour window',
      'This week',
      'This week, opus',
      'overage',
    ]);
  });

  it('stops the agent while a window refuses and has not started again', () => {
    expect(isRefused(window({ status: 'rejected', resetsAt: at(18, 18, 40) }), NOW)).toBe(true);
    expect(isRefused(window({ status: 'rejected' }), NOW)).toBe(true);
    // Once it started again what was said of it is over.
    expect(isRefused(window({ status: 'rejected', resetsAt: at(18, 9) }), NOW)).toBe(false);
    expect(isRefused(window({ status: 'allowed_warning' }), NOW)).toBe(false);
    expect(isRefused(window({ status: null, used: 100 }), NOW)).toBe(false);
  });

  it('is near a window the agent warned about, or that is mostly used', () => {
    expect(isNear(window({ status: 'allowed_warning', used: 60 }), NOW)).toBe(true);
    expect(isNear(window({ used: 84 }), NOW)).toBe(true);
    expect(isNear(window({ used: 41 }), NOW)).toBe(false);
    expect(isNear(window({ used: 95, resetsAt: at(18, 9) }), NOW)).toBe(false);
    expect(isNear(window({ status: 'rejected', used: 100 }), NOW)).toBe(false);
  });

  it('says when a window starts again, short on a card and whole in a sentence', () => {
    expect(resetShort(at(18, 18, 40), NOW)).toBe('18:40');
    expect(resetShort(at(21, 9), NOW)).toBe('Mon 09:00');
    expect(resetShort(at(30, 9), NOW)).toBe('30 Dec 09:00');
    expect(resetWords(at(18, 18, 40), NOW)).toBe('at 18:40');
    expect(resetWords(at(19, 9), NOW)).toBe('tomorrow at 09:00');
    expect(resetWords(at(21, 9), NOW)).toBe('on Monday at 09:00');
    expect(resetWords(at(30, 9), NOW)).toBe('on 30 December at 09:00');
  });

  it('puts a window near its limit, or one that refused, in words', () => {
    const opus = window({ key: 'seven_day_opus', used: 84, status: 'allowed_warning', resetsAt: at(21, 9) });
    expect(nearWords('Claude', opus, NOW)).toEqual({
      said: "Claude has used 84% of this week's Opus limit.",
      when: 'It resets on Monday at 09:00.',
    });
    expect(nearWords('Claude', window({ status: 'allowed_warning' }), NOW)).toEqual({
      said: 'Claude is close to its 5-hour limit.',
      when: '',
    });
    expect(refusedWords('Codex', window({ status: 'rejected', resetsAt: at(18, 19, 5) }), NOW)).toEqual({
      said: 'Codex hit its 5-hour limit.',
      when: 'It resets at 19:05.',
    });
  });
});

describe('the tasks an agent stopped at its limit', () => {
  it('asks what to do with them, in words that count them', () => {
    expect(stoppedWords('Claude', [{ title: 'Orders export' }], at(18, 18, 40), NOW)).toEqual({
      said: 'Claude hit its limit and stopped “Orders export”.',
      when: 'It resets at 18:40.',
    });
    expect(stoppedWords('Claude', [{ title: 'A' }, { title: 'B' }], null, NOW)).toEqual({
      said: 'Claude hit its limit; 2 tasks stopped.',
      when: 'It did not say when the limit resets.',
    });
    expect([1, 2, 3].map((count) => continueWords(count, 'Codex'))).toEqual([
      'Continue it with Codex',
      'Continue both with Codex',
      'Continue all 3 with Codex',
    ]);
  });
});

describe('the rule for when an agent hits its limit', () => {
  it('is picked in one box, and read back from it', () => {
    expect(ruleValue(undefined)).toBe('ask');
    expect(ruleValue({ then: 'ask', to: null })).toBe('ask');
    expect(ruleValue({ then: 'wait', to: null })).toBe('wait');
    expect(ruleValue({ then: 'switch', to: 'codex' })).toBe('switch:codex');
    expect(ruleOf('switch:codex')).toEqual({ then: 'switch', to: 'codex' });
    expect(ruleOf('wait')).toEqual({ then: 'wait', to: null });
    expect(ruleOf('ask')).toEqual({ then: 'ask', to: null });
  });

  it('says what it does, and what it did', () => {
    expect(ruleWords(undefined, null)).toBe('You are asked on top of this screen.');
    expect(ruleWords({ then: 'switch', to: 'codex' }, 'Codex')).toBe(
      'Its task goes to Codex at once, and Codex goes on with it.',
    );
    expect(ruleWords({ then: 'wait', to: null }, null)).toBe(
      'Its task waits for the limit to reset, then goes on with it by itself.',
    );
    const did = (part: Partial<RuleDid>): RuleDid => ({
      at: NOW,
      taskId: 't1',
      title: 'Rate limiter',
      act: 'handed',
      to: null,
      toName: null,
      resetsAt: null,
      why: null,
      ...part,
    });
    expect(didWords(did({ to: 'codex', toName: 'Codex' }), NOW)).toBe('Handed “Rate limiter” to Codex');
    expect(didWords(did({ act: 'waits', resetsAt: at(18, 18, 40) }), NOW)).toBe(
      'Put “Rate limiter” off until the reset at 18:40',
    );
    expect(didWords(did({ act: 'went_on' }), NOW)).toBe('Went on with “Rate limiter” after the reset');
    expect(didWords(did({ act: 'failed', to: 'codex', toName: 'Codex', why: 'Codex hit its limit too' }), NOW)).toBe(
      'Could not hand “Rate limiter” to Codex: Codex hit its limit too',
    );
    expect(didWords(did({ act: 'failed', why: 'Claude did not say when its limit resets' }), NOW)).toBe(
      'Could not go on with “Rate limiter” by itself: Claude did not say when its limit resets',
    );
  });

  it('says on top which tasks wait for the reset, and when they go on', () => {
    const one = [{ title: 'Rate limiter', resetsAt: at(18, 18, 40) }];
    expect(waitingWords('Claude', one, NOW)).toEqual({
      said: 'Claude hit its limit; “Rate limiter” waits for the reset.',
      when: 'It goes on by itself at 18:40.',
    });
    const two = [...one, { title: 'Update Node', resetsAt: at(18, 18, 40) + 20_000 }];
    expect(waitingWords('Claude', two, NOW).when).toBe('They go on by themselves at 18:40.');
    const apart = [...one, { title: 'Update Node', resetsAt: at(19, 9) }];
    expect(waitingWords('Claude', apart, NOW)).toEqual({
      said: 'Claude hit its limit; 2 tasks wait for the reset.',
      when: 'They go on by themselves from 18:40.',
    });
  });

  it('marks a task that waits for the reset on its card', () => {
    const facts = { asks: false, checksFailed: false, jobsWait: false, stopped: true, waiting: true };
    expect(taskStatus('turn', facts)).toEqual({ words: 'Waits for the reset', tone: 'accent', mark: 'stop' });
    expect(idleWords([{ title: 'One', status: taskStatus('turn', facts) }])).toEqual({
      said: 'Nothing. Its limit stopped a task.',
      when: 'One waits for the limit to reset.',
    });
  });
});

describe('what a card says of its agent', () => {
  const none = { asks: false, checksFailed: false, jobsWait: false, stopped: false };

  it('gives each task how it stands, a task the limit stopped first', () => {
    expect(taskStatus('running', none).words).toBe('Working');
    expect(taskStatus('needs', { ...none, asks: true }).words).toBe('Asks you');
    expect(taskStatus('needs', { ...none, checksFailed: true })).toEqual({
      words: 'Checks failed',
      tone: 'red',
      mark: 'cross',
    });
    expect(taskStatus('turn', none).words).toBe('Your turn');
    expect(taskStatus('checks', none).words).toBe('Checks running');
    expect(taskStatus('turn', { ...none, stopped: true })).toEqual({
      words: 'Stopped at its limit',
      tone: 'red',
      mark: 'stop',
    });
  });

  it('says what an agent at work on nothing has waiting', () => {
    const turn = taskStatus('turn', none);
    const checks = taskStatus('checks', none);
    expect(idleWords([])).toEqual({ said: 'Nothing', when: '' });
    expect(
      idleWords([
        { title: 'Rate limiter for login', status: taskStatus('needs', { ...none, asks: true }) },
        { title: 'Update Node to 24', status: checks },
      ]),
    ).toEqual({
      said: 'Nothing. 2 tasks wait on others.',
      when: 'Rate limiter for login waits for your answer; Update Node to 24 waits for its checks.',
    });
    expect(
      idleWords([
        { title: 'One', status: taskStatus('turn', { ...none, stopped: true }) },
        { title: 'Two', status: turn },
        { title: 'Three', status: turn },
      ]),
    ).toEqual({
      said: 'Nothing. Its limit stopped a task.',
      when: 'One stopped at the limit; Two waits for your next message; and 1 more.',
    });
  });

  it('counts the races an agent won', () => {
    expect(racesWords(0, 0)).toBeNull();
    expect(racesWords(1, 1)).toBe('Won the one race it ran');
    expect(racesWords(1, 0)).toBe('Lost the one race it ran');
    expect(racesWords(3, 2)).toBe('Won 2 of 3 races');
  });

  it('gives a card to an agent with something to say, and names the others under the cards', () => {
    const agent = (part: Partial<Listed>): Listed => ({
      name: 'Claude',
      available: true,
      note: null,
      spendsTokens: true,
      tasks: 0,
      total: 0,
      ...part,
    });
    const practice = agent({ name: 'Practice agent', spendsTokens: false });
    const npx = 'Needs Node.js: the npx command was not found.';
    const list = [
      practice,
      agent({ name: 'Claude', available: false, note: npx }),
      agent({ name: 'Codex', available: false, note: npx }),
      agent({ name: 'Gemini', available: false, note: npx }),
      agent({ name: 'Mine' }),
    ];
    expect(list.map(hasCard)).toEqual([false, false, false, false, true]);
    // The practice agent with a task of its own has a card, and so has one that ran in a race.
    expect(hasCard({ ...practice, tasks: 1 })).toBe(true);
    expect(hasCard({ ...practice, racesRun: 1 })).toBe(true);
    expect(alsoSetUp(list)).toBe(
      `Also set up: Practice agent, which costs nothing; Claude, Codex and Gemini, which are not installed. ${npx}`,
    );
    // Each reason goes with the agents it is about.
    expect(
      alsoSetUp([
        agent({ name: 'Claude', available: false, note: npx }),
        agent({ name: 'Cursor', available: false, note: 'No cursor-agent on the PATH' }),
      ]),
    ).toBe(
      `Also set up: Claude, which is not installed; Cursor, which is not installed. Claude: ${npx} Cursor: No cursor-agent on the PATH.`,
    );
    expect(alsoSetUp([agent({})])).toBeNull();
  });
});
