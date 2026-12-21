import { describe, expect, it } from 'vitest';
import {
  argsHint,
  argsProblem,
  brokerOf,
  byKind,
  choiceTitle,
  choiceWords,
  HERE_WORDS,
  matchingJobs,
  mergeRuns,
  needsArgs,
  newestFirst,
  printedLines,
  queueTrouble,
  rowWords,
  runForAgent,
  runWords,
  sameWay,
  takesWords,
  tookWords,
  useWords,
  workerOf,
  workerWords,
  type Job,
  type JobRun,
} from './jobs';

const job = (over: Partial<Job> = {}): Job => ({
  id: 'celery:shop.tasks.send_receipt',
  kind: 'celery',
  name: 'shop.tasks.send_receipt',
  file: 'shop/tasks.py',
  line: 6,
  takes: ['order_id', 'copy_to=None', '**options'],
  changed: false,
  folder: '',
  ...over,
});

const run = (over: Partial<JobRun> = {}): JobRun => ({
  running: false,
  termId: null,
  exit: 0,
  output: 'sent\n',
  ...over,
});

describe('the arguments of a job', () => {
  it('are hinted at in the shape they are typed in', () => {
    expect(argsHint(job())).toBe('[order_id]');
    expect(argsHint(job({ takes: [] }))).toBe('[]');
    expect(argsHint(job({ kind: 'django', takes: ['--older-than', '--dry-run'] }))).toBe('--older-than --dry-run');
    expect(argsHint(job({ kind: 'script', takes: [] }))).toContain('as you would type it');
  });

  it('are checked before they are sent to a queue', () => {
    expect(argsProblem('celery', '', '')).toBeNull();
    expect(argsProblem('celery', '[42, "tea"]', '{"force": true}')).toBeNull();
    expect(argsProblem('celery', '[42', '')).toBe('The arguments are not JSON yet');
    expect(argsProblem('celery', '42', '')).toBe('The arguments are a JSON list, such as [42, "tea"]');
    expect(argsProblem('celery', '', '[1]')).toBe('The named arguments are a JSON object, such as {"force": true}');
    // A command takes whatever is typed.
    expect(argsProblem('django', '--older-than [', '')).toBeNull();
  });
});

describe('a run of a job', () => {
  it('is said in a few words', () => {
    expect(runWords(null)).toBeNull();
    expect(runWords(run({ exit: null, output: null }))).toBeNull();
    expect(runWords(run({ running: true, exit: null }))).toEqual({ text: 'Running', tone: 'plain' });
    expect(runWords(run())).toEqual({ text: 'Ended well', tone: 'good' });
    expect(runWords(run({ exit: 4 }))).toEqual({ text: 'Ended with code 4', tone: 'bad' });
    expect(runWords(run({ exit: null, stopped: true }))).toEqual({ text: 'Stopped', tone: 'plain' });
    expect(runForAgent(job(), 'x', run({ exit: null, stopped: true })).text).toMatch(/It was stopped by hand\.$/);
  });

  it('goes to the agent with what was started and what it printed', () => {
    expect(
      runForAgent(job(), 'celery call shop.tasks.send_receipt', run({ exit: 1, output: 'Traceback\nKeyError\n' })),
    ).toEqual({
      title: 'shop.tasks.send_receipt failed',
      text: [
        'Celery task shop.tasks.send_receipt (shop/tasks.py:6)',
        '$ celery call shop.tasks.send_receipt',
        '',
        'Traceback\nKeyError',
        '',
        'It ended with code 1.',
      ].join('\n'),
    });
    expect(runForAgent(job(), 'x', run({ output: '' })).text).toContain('(it printed nothing)');
    expect(runForAgent(job(), 'x', run()).title).toBe('shop.tasks.send_receipt ran');
    // A run past the queue says so: it is not the job as the queue would have done it.
    expect(
      runForAgent(job(), 'python -c …', run({ output: 'sent' }), true)
        .text.split('\n')
        .slice(0, 3),
    ).toEqual([
      'Celery task shop.tasks.send_receipt (shop/tasks.py:6)',
      'Run here, past its queue: the job itself was called, with no worker.',
      '$ python -c …',
    ]);
    expect(HERE_WORDS).toContain('retries and delays, does not happen');
  });
});

describe('the worker and the list', () => {
  const service = (name: string, runs: string, state: string) => ({ name, runs, state });

  it('finds the service that does the queued jobs, a running one before a stopped one', () => {
    const all = [
      service('web', 'vite', 'running'),
      service('worker', 'node worker.js', 'stopped'),
      service('tasks', 'celery -A shop worker', 'running'),
    ];
    expect(workerOf(all)?.name).toBe('tasks');
    expect(workerOf(all.slice(0, 2))?.name).toBe('worker');
    expect(workerOf([all[0]!])).toBeNull();
  });

  it('says who will do a queued job', () => {
    expect(workerWords(null)).toMatch(/^No worker is among what this task runs/);
    expect(workerWords({ name: 'worker', state: 'running' })).toBe(
      'The worker is running: what the job prints there is in Run.',
    );
    expect(workerWords({ name: 'worker', state: 'exited' })).toMatch(/is not running\. Start it in Run/);
    expect(workerWords({ name: 'celery', state: 'exited' })).toMatch(/^The worker celery is not running\./);
  });

  it('finds jobs by every word typed', () => {
    const all = [
      job(),
      job({
        id: 'django:expire_carts',
        kind: 'django',
        name: 'expire_carts',
        file: 'shop/management/commands/expire_carts.py',
      }),
    ];
    expect(matchingJobs(all, '')).toHaveLength(2);
    expect(matchingJobs(all, 'django expire').map((one) => one.name)).toEqual(['expire_carts']);
    expect(matchingJobs(all, 'celery receipt').map((one) => one.name)).toEqual(['shop.tasks.send_receipt']);
  });
});

describe('the list of jobs', () => {
  it('is in parts of one kind each, in the order their first job stands', () => {
    const jobs = [
      job({ id: 'script:seed', kind: 'script', name: 'seed' }),
      job(),
      job({ id: 'script:job:prices', kind: 'script', name: 'job:prices' }),
    ];
    expect(byKind(jobs).map((part) => [part.kind, part.jobs.map((one) => one.name)])).toEqual([
      ['script', ['seed', 'job:prices']],
      ['celery', ['shop.tasks.send_receipt']],
    ]);
    expect(byKind([])).toEqual([]);
  });

  it('says under each name what it takes, short', () => {
    expect(takesWords(job())).toBe('(order_id, copy_to=None, **options)');
    expect(takesWords(job({ takes: [] }))).toBe('()');
    expect(takesWords(job({ kind: 'django', takes: ['--since', '--dry-run'] }))).toBe('--since --dry-run');
    expect(takesWords(job({ kind: 'script', takes: [], file: 'package.json' }))).toBe('package.json');
    expect(takesWords(job({ kind: 'django', takes: [] }))).toBe('');
  });

  it('says how the last run of each went, with how long it took', () => {
    expect(rowWords(null)).toEqual({ text: 'Not run yet', tone: 'none' });
    expect(rowWords(run({ exit: null, output: null }))).toEqual({ text: 'Not run yet', tone: 'none' });
    expect(rowWords(run({ tookMs: 48_200 }))).toEqual({ text: 'Ended well · 48.2 s', tone: 'good' });
    expect(rowWords(run({ exit: 3, tookMs: 120 }))).toEqual({ text: 'Ended with code 3 · 120 ms', tone: 'bad' });
    expect(rowWords(run({ running: true, exit: null, startedAt: 1 }))).toEqual({ text: 'Running', tone: 'plain' });
    expect(rowWords(run({ stopped: true, exit: null, tookMs: 5 }))).toEqual({ text: 'Stopped', tone: 'plain' });
    expect(tookWords(125_000)).toBe('2 min 5 s');
  });
});

describe('the runs of a job through the queue and here', () => {
  const queue = run({ here: false, exit: 3, startedAt: 1_000, tookMs: 120, output: 'queue [1]' });
  const here = run({ here: true, exit: 0, startedAt: 2_000, tookMs: 48_200, output: 'here [2]' });

  it('are told apart by the way they went, and the newest comes first', () => {
    expect(sameWay(queue, run())).toBe(true);
    expect(sameWay(queue, here)).toBe(false);
    expect(newestFirst([queue, here])).toEqual([here, queue]);
    // One that runs is the newest, whatever its clock says.
    const going = run({ here: false, running: true, exit: null, startedAt: 500 });
    expect(newestFirst([here, going])).toEqual([going, here]);
  });

  it('keep, of a run stopped by hand, what it had printed, until the core knows a newer one of its way', () => {
    const stopped = run({ here: true, exit: null, stopped: true, startedAt: 3_000, output: 'started' });
    // The core keeps nothing of it: it stays, beside the run of the other way.
    expect(mergeRuns([queue], [stopped, here])).toEqual([stopped, queue]);
    // A newer run of its way takes its place; one of the other way does not.
    const again = run({ here: true, running: true, exit: null, startedAt: 4_000 });
    expect(mergeRuns([again, queue], [stopped])).toEqual([again, queue]);
    // Runs that are not stopped are the core's to tell: one it no longer tells of is gone.
    expect(mergeRuns([queue], [here])).toEqual([queue]);
    // On a tie, the core's: it ended by itself in the same moment.
    const ended = run({ here: true, exit: 0, startedAt: 3_000 });
    expect(mergeRuns([ended], [stopped])).toEqual([ended]);
  });

  it('say in the switch when each started, which way, and how it ended', () => {
    expect(choiceWords(here)).toEqual({ way: 'here', outcome: 'ended well', tone: 'good' });
    expect(choiceWords(queue)).toEqual({ way: 'queue', outcome: 'ended with code 3', tone: 'bad' });
    expect(choiceWords(run({ running: true, exit: null }))).toEqual({
      way: 'queue',
      outcome: 'running',
      tone: 'plain',
    });
    expect(choiceWords(run({ here: true, stopped: true, exit: null }))).toMatchObject({ outcome: 'stopped' });
    const clock = (at: number) => `t${at}`;
    expect(choiceTitle(here, clock)).toBe('Run here, past the queue, started t2000: ended well in 48.2 s');
    expect(choiceTitle(queue, clock)).toBe('Run through the queue, started t1000: ended with code 3 in 120 ms');
    expect(choiceTitle(run({ running: true, exit: null, startedAt: 5 }), clock)).toBe(
      'Run through the queue, started t5: running',
    );
  });
});

describe('a job started from its row', () => {
  it('needs its form first when it takes something without a default', () => {
    expect(needsArgs(job())).toBe(true);
    expect(needsArgs(job({ takes: ['copy_to=None', '*args', '**options'] }))).toBe(false);
    expect(needsArgs(job({ takes: [] }))).toBe(false);
    expect(needsArgs(job({ kind: 'django', takes: ['--older-than', '--dry-run'] }))).toBe(false);
    expect(needsArgs(job({ kind: 'django', takes: ['days'] }))).toBe(true);
    expect(needsArgs(job({ kind: 'artisan', takes: ['user', '--force'] }))).toBe(true);
    expect(needsArgs(job({ kind: 'artisan', takes: ['user?', '--force'] }))).toBe(false);
    expect(needsArgs(job({ kind: 'sidekiq', takes: ['copy_to=nil', '&block'] }))).toBe(false);
    expect(needsArgs(job({ kind: 'script', takes: ['anything'] }))).toBe(false);
  });

  it('runs again as it ran last time, and says so on its button', () => {
    expect(useWords(job(), null)).toBe('It takes arguments: its form opens to fill them in');
    expect(useWords(job({ takes: [] }), null)).toBe('Runs it with no arguments');
    expect(useWords(job(), { args: '[42]', kwargs: '{}', here: false })).toBe(
      'Runs it again as last time: [42], through the queue',
    );
    expect(useWords(job(), { args: '[42]', kwargs: '{"copy_to": "a@b.c"}', here: true })).toBe(
      'Runs it again as last time: [42] {"copy_to": "a@b.c"}, here, past the queue',
    );
    expect(useWords(job({ kind: 'script', takes: [] }), { args: '', kwargs: '', here: false })).toBe(
      'Runs it again as last time: no arguments',
    );
  });
});

describe('what a job printed', () => {
  it('is read line by line, with its warnings and errors marked and counted', () => {
    const read = printedLines(
      '14:05:02  INFO  start\r\n14:05:49  WARN  3 orders have no items\nWARNING: old\nERROR boom\nTraceback (most recent call last):\nwarned in lower case\nno ERRORS here',
    );
    expect(read.lines.map((line) => line.mark)).toEqual([null, 'warn', 'warn', 'bad', 'bad', null, null]);
    expect(read.lines[0].text).toBe('14:05:02  INFO  start');
    expect([read.warnings, read.errors]).toEqual([2, 2]);
  });
});

describe('the queue', () => {
  const service = (name: string, state: string, runs = '') => ({ name, state, runs });

  it('finds the broker among what the task runs, a running one first', () => {
    expect(brokerOf([service('db', 'running'), service('cache', 'stopped', 'redis-server')])?.name).toBe('cache');
    expect(brokerOf([service('rabbitmq', 'stopped'), service('redis', 'running')])?.name).toBe('redis');
    expect(brokerOf([service('db', 'running'), service('web', 'running', 'npm run dev')])).toBeNull();
  });

  it('says what stops a job from being sent', () => {
    expect(queueTrouble(service('redis', 'stopped'))).toBe('redis is not running, so the job cannot be sent.');
    expect(queueTrouble(service('redis', 'running'))).toBeNull();
    expect(queueTrouble(null)).toBeNull();
  });
});
