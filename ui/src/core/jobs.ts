/**
 * The Jobs view of the Preview: what the core says about the background jobs
 * of a project, and the words made of it. Nothing here asks the core.
 */

export type JobKind = 'celery' | 'dramatiq' | 'django' | 'artisan' | 'sidekiq' | 'activejob' | 'script';

export type Job = {
  /** Its kind and its name, such as `celery:shop.tasks.send_receipt`. */
  id: string;
  kind: JobKind;
  name: string;
  file: string;
  line: number;
  /** What it takes, as written: `order_id`, `force=False`. */
  takes: string[];
  /** Whether the task touched its file. */
  changed: boolean;
  folder: string;
};

export type JobsState = {
  jobs: Job[];
  celeryApp: string | null;
  /** The command line of each kind as it is unless the project says otherwise. */
  templates: Record<string, string>;
  /** The project's own command line of each kind. Empty when it has none. */
  settings: Record<string, string>;
  /** The same two for a job of a queue that is run here, past its queue. Only queues have them. */
  hereTemplates?: Record<string, string>;
  hereSettings?: Record<string, string>;
};

/** How a run of a job stands: the last one started one way. */
export type JobRun = {
  running: boolean;
  termId: number | null;
  /** The code it ended with. `null` while it runs, and when it never ran. */
  exit: number | null;
  /** The end of what it printed. */
  output: string | null;
  /** When it was started, in milliseconds, as the core saw it. */
  startedAt?: number | null;
  /** How long it ran, once it has ended by itself. */
  tookMs?: number | null;
  /** The command line it was started with. */
  command?: string | null;
  /** Whether it was run here, past the queue, rather than through it (or as the command it is). */
  here?: boolean;
  /** Set here, not by the core: the user stopped it, and this is what it had printed until then. */
  stopped?: boolean;
};

/**
 * The runs of every job of a task that runs or ran, by its id, the newest first: the last one
 * through the queue and the last one here, past it, each kept apart from the other.
 */
export type JobRuns = { runs: Record<string, JobRun[]> };

/** The arguments a job was last started with, and which way. */
export type JobUse = { args: string; kwargs: string; here: boolean };

/** What the jobs of each kind are called together, over their part of the list. */
export const kindsWord: Record<JobKind, string> = {
  celery: 'Celery tasks',
  dramatiq: 'Dramatiq actors',
  django: 'Django commands',
  artisan: 'Laravel commands',
  sidekiq: 'Sidekiq workers',
  activejob: 'Active Jobs',
  script: 'Package scripts',
};

export const kindWord: Record<JobKind, string> = {
  celery: 'Celery task',
  dramatiq: 'Dramatiq actor',
  django: 'Django command',
  artisan: 'Laravel command',
  sidekiq: 'Sidekiq worker',
  activejob: 'Active Job',
  script: 'Package script',
};

/** Whether a job is put on a queue, with JSON for its arguments, and not run as a command. */
export function isQueued(kind: JobKind): boolean {
  return kind === 'celery' || kind === 'dramatiq' || kind === 'sidekiq' || kind === 'activejob';
}

/** Whether a queued job takes arguments by name too. Ruby's take a list only. */
export function takesNamed(kind: JobKind): boolean {
  return kind === 'celery' || kind === 'dramatiq';
}

/** What to show in the empty box for arguments: the names the job takes, in the shape they are typed in. */
export function argsHint(job: Pick<Job, 'kind' | 'takes'>): string {
  if (!isQueued(job.kind))
    return job.takes.length > 0 ? job.takes.join(' ') : 'what comes after the command, as you would type it';
  const needed = job.takes.filter((one) => !one.includes('=') && !one.startsWith('*'));
  return `[${needed.join(', ')}]`;
}

/** Why what was typed cannot be sent to a queue, or `null`. The core says the same; this says it sooner. */
export function argsProblem(kind: JobKind, args: string, kwargs: string): string | null {
  if (!isQueued(kind)) return null;
  const parse = (text: string, what: string, fits: (value: unknown) => boolean, shape: string) => {
    if (text.trim() === '') return null;
    try {
      return fits(JSON.parse(text)) ? null : `${what} are ${shape}`;
    } catch {
      return `${what} are not JSON yet`;
    }
  };
  return (
    parse(args, 'The arguments', Array.isArray, 'a JSON list, such as [42, "tea"]') ??
    parse(
      kwargs,
      'The named arguments',
      (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
      'a JSON object, such as {"force": true}',
    )
  );
}

/** How a run stands, in a few words, and whether that is good. */
export function runWords(run: JobRun | null): { text: string; tone: 'good' | 'bad' | 'plain' } | null {
  if (!run) return null;
  if (run.running) return { text: 'Running', tone: 'plain' };
  if (run.stopped) return { text: 'Stopped', tone: 'plain' };
  if (run.exit === null) return null;
  return run.exit === 0 ? { text: 'Ended well', tone: 'good' } : { text: `Ended with code ${run.exit}`, tone: 'bad' };
}

/** Whether two runs were started the same way: both through the queue, or both here, past it. */
export function sameWay(one: Pick<JobRun, 'here'>, other: Pick<JobRun, 'here'>): boolean {
  return (one.here ?? false) === (other.here ?? false);
}

/** Runs, the newest first: one that runs now is newer than any that ended, as one runs at a time. */
export function newestFirst(runs: JobRun[]): JobRun[] {
  return [...runs].sort((a, b) => Number(b.running) - Number(a.running) || (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

/**
 * The runs of a job as the core tells them, with the ones the user stopped that it no longer knows
 * of: of a run stopped by hand the core keeps nothing. One of each way, the newest; on a tie, the
 * core's.
 */
export function mergeRuns(told: JobRun[], before: JobRun[]): JobRun[] {
  const all = newestFirst([...told, ...before.filter((one) => one.stopped)]);
  return all.filter((one, at) => all.findIndex((other) => sameWay(other, one)) === at);
}

/**
 * A run in the switch between the runs of a job: the way it went, "here" or "queue", how it stands
 * in a few words for a screen reader, and the mark it shows.
 */
export function choiceWords(run: JobRun): { way: 'here' | 'queue'; outcome: string; tone: 'good' | 'bad' | 'plain' } {
  const words = runWords(run);
  return {
    way: run.here ? 'here' : 'queue',
    outcome: words ? words.text.toLowerCase() : 'not ended',
    tone: run.running ? 'plain' : (words?.tone ?? 'plain'),
  };
}

/**
 * What a run in the switch says when the pointer rests on it: the way, when it was started, how it
 * ended and how long it took. `clock` says a moment on the clock.
 */
export function choiceTitle(run: JobRun, clock: (at: number) => string): string {
  const way = run.here ? 'Run here, past the queue' : 'Run through the queue';
  const at = typeof run.startedAt === 'number' ? `, started ${clock(run.startedAt)}` : '';
  const words = runWords(run);
  const took = !run.running && !run.stopped && typeof run.tookMs === 'number' ? ` in ${tookWords(run.tookMs)}` : '';
  return `${way}${at}${words ? `: ${words.text.toLowerCase()}${took}` : ''}`;
}

/** A service of the task that does the queued jobs, by what it is called or what it runs. */
export function workerOf<T extends { name: string; runs: string; state: string }>(services: T[]): T | null {
  const does = (service: T) => /celery|worker|sidekiq|dramatiq|queue|\brq\b/i.test(`${service.name} ${service.runs}`);
  const workers = services.filter(does);
  return workers.find((service) => service.state === 'running') ?? workers[0] ?? null;
}

/** What to say about who will do a queued job. */
export function workerWords(worker: { name: string; state: string } | null): string {
  if (!worker)
    return 'No worker is among what this task runs. A job put on a queue waits until a worker of the project takes it.';
  // A service called "worker" is not named twice: "The worker worker".
  const who = /^workers?$/i.test(worker.name.trim()) ? 'The worker' : `The worker ${worker.name}`;
  if (worker.state === 'running') return `${who} is running: what the job prints there is in Run.`;
  return `${who} is not running. Start it in Run, or the job waits on the queue.`;
}

/**
 * Whether a job cannot be started without something it takes: a parameter of a function with no
 * default, an argument of a Laravel command without one. Options of a command, and a list of the rest
 * (`*args`, `&block`), may always be left out.
 */
export function needsArgs(job: Pick<Job, 'kind' | 'takes'>): boolean {
  if (job.kind === 'script') return false;
  return job.takes.some((one) => {
    const name = one.trim();
    if (name === '' || name.includes('=') || /^[*&-]/.test(name)) return false;
    // `{user?}` and `{user=me}` of Laravel may be left out; Django's are given as written, `--days` or `days`.
    return !name.endsWith('?');
  });
}

/** The jobs in parts of one kind each, in the order their first job stands in the list. */
export function byKind(jobs: Job[]): { kind: JobKind; jobs: Job[] }[] {
  const parts: { kind: JobKind; jobs: Job[] }[] = [];
  for (const one of jobs) {
    const part = parts.find((each) => each.kind === one.kind);
    if (part) part.jobs.push(one);
    else parts.push({ kind: one.kind, jobs: [one] });
  }
  return parts;
}

/** What a job takes, short, under its name in the list: `(order_id, copy_to=None)`, `--days`, `package.json`. */
export function takesWords(job: Pick<Job, 'kind' | 'takes' | 'file'>): string {
  if (isQueued(job.kind)) return `(${job.takes.join(', ')})`;
  if (job.takes.length > 0) return job.takes.join(' ');
  return job.kind === 'script' ? job.file : '';
}

/** "820 ms", "6.4 s", "2 min 5 s". */
export function tookWords(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.floor((ms % 60_000) / 1000)} s`;
}

/** How the last run of a job stands, short, for its row in the list. */
export function rowWords(run: JobRun | null | undefined): { text: string; tone: 'good' | 'bad' | 'plain' | 'none' } {
  const words = runWords(run ?? null);
  if (!run || !words) return { text: 'Not run yet', tone: 'none' };
  const took = !run.running && !run.stopped && typeof run.tookMs === 'number' ? ` · ${tookWords(run.tookMs)}` : '';
  return { text: `${words.text}${took}`, tone: words.tone };
}

/** One line of what a job printed, with what it says marked: a warning, an error, or nothing. */
export type PrintedLine = { text: string; mark: 'warn' | 'bad' | null };

const WARNS = /\bWARN(ING)?\b/;
const ERRORS = /\b(ERROR|CRITICAL|FATAL)\b|^Traceback \(most recent call last\)/;

/** What a job printed, line by line, with the lines that say WARNING or ERROR marked, and how many of each. */
export function printedLines(output: string): { lines: PrintedLine[]; warnings: number; errors: number } {
  const lines = output.split('\n').map((text): PrintedLine => {
    const plain = text.replace(/\r$/, '');
    return { text: plain, mark: ERRORS.test(plain) ? 'bad' : WARNS.test(plain) ? 'warn' : null };
  });
  return {
    lines,
    warnings: lines.filter((line) => line.mark === 'warn').length,
    errors: lines.filter((line) => line.mark === 'bad').length,
  };
}

/** A service of the task that carries the queue: a broker such as Redis or RabbitMQ. */
export function brokerOf<T extends { name: string; runs: string; state: string }>(services: T[]): T | null {
  const carries = (service: T) =>
    /redis|valkey|rabbit|amqp|kafka|nats|activemq/i.test(`${service.name} ${service.runs}`);
  const brokers = services.filter(carries);
  return brokers.find((service) => service.state === 'running') ?? brokers[0] ?? null;
}

/** What stands in the way of a job sent to the queue now, in a sentence, or `null` when nothing known does. */
export function queueTrouble(broker: { name: string; state: string } | null): string | null {
  if (broker && broker.state !== 'running') return `${broker.name} is not running, so the job cannot be sent.`;
  return null;
}

/** The arguments in a few words, for the title of a button that runs a job again with them. */
export function useWords(job: Pick<Job, 'kind' | 'takes'>, use: JobUse | null): string {
  if (!use) return needsArgs(job) ? 'It takes arguments: its form opens to fill them in' : 'Runs it with no arguments';
  const given = [use.args.trim(), use.kwargs.trim() === '{}' ? '' : use.kwargs.trim()].filter(Boolean).join(' ');
  const how = isQueued(job.kind) ? (use.here ? ', here, past the queue' : ', through the queue') : '';
  return `Runs it again as last time: ${given || 'no arguments'}${how}`;
}

/** The jobs that match what was typed into the filter. */
export function matchingJobs(jobs: Job[], filter: string): Job[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return jobs;
  return jobs.filter((job) =>
    words.every((word) => `${job.name} ${kindWord[job.kind]} ${job.file}`.toLowerCase().includes(word)),
  );
}

/** A run as text for the agent: what was started, how it ended, what it printed. */
/**
 * What running a job here, past its queue, means: said beside the button, so nobody takes a run
 * that went well here for a job that went well on the queue.
 */
export const HERE_WORDS =
  'Run here calls the job itself in this terminal, past its queue: no worker and no broker are needed, and what it prints is below. What the queue would do for it, such as retries and delays, does not happen.';

export function runForAgent(job: Job, command: string, run: JobRun, here = false): { title: string; text: string } {
  const ended = run.running
    ? 'It is still running.'
    : run.stopped
      ? 'It was stopped by hand.'
      : run.exit === null
        ? ''
        : run.exit === 0
          ? 'It ended well.'
          : `It ended with code ${run.exit}.`;
  const title = `${job.name} ${run.running ? 'is running' : run.stopped ? 'was stopped' : run.exit === 0 ? 'ran' : 'failed'}`;
  return {
    title,
    text: [
      `${kindWord[job.kind]} ${job.name} (${job.file}:${job.line})`,
      ...(here ? ['Run here, past its queue: the job itself was called, with no worker.'] : []),
      `$ ${command}`,
      '',
      run.output?.trim() || '(it printed nothing)',
      '',
      ended,
    ]
      .join('\n')
      .trimEnd(),
  };
}
