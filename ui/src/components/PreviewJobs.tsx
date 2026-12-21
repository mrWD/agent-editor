import { sizeOf } from '../core/sizes';
import { Grip } from './Grip';
import { createEffect, createMemo, createSignal, For, Index, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { copyText } from '../core/clipboard';
import { core } from '../core/client';
import {
  argsHint,
  argsProblem,
  brokerOf,
  byKind,
  choiceTitle,
  choiceWords,
  HERE_WORDS,
  isQueued,
  kindsWord,
  kindWord,
  matchingJobs,
  mergeRuns,
  needsArgs,
  printedLines,
  queueTrouble,
  rowWords,
  runForAgent,
  runWords,
  sameWay,
  takesNamed,
  takesWords,
  tookWords,
  useWords,
  workerOf,
  workerWords,
  type Job,
  type JobRun,
  type JobRuns,
  type JobsState,
  type JobUse,
} from '../core/jobs';
import { createKept } from '../core/kept';
import { addShown } from '../core/previewState';
import { runStart, type RunService } from '../core/store';
import { openInEditor } from '../core/work';
import { SETTLE } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Draft = { args: string; kwargs: string };

/** "14:05:02": a moment of today, on the clock. */
const clock = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
/** "14:05": the same, to the minute. */
const minute = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * The Preview of the work a project does away from any request: its queued
 * tasks and its commands, in a list by kind, each with a button that runs it
 * again as it ran last. One on show is started with the arguments it takes,
 * through its queue or here, past it, and what it prints is shown as it comes.
 * The last run through the queue and the last run here are both kept, and
 * the console switches between them.
 * `services` is what the task runs, to say whether a worker and a broker are
 * there to take a queued job, and to start them.
 */
export function JobsView(props: { taskId: string; services: RunService[] }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [found, setFound] = createKept<JobsState | null>(`task:${taskId}:jobs.state`, null);
  const [picked, setPicked] = createKept<string>(`task:${taskId}:jobs.picked`, '');
  const [drafts, setDrafts] = createKept<Record<string, Draft>>(`task:${taskId}:jobs.drafts`, {});
  /**
   * The runs of each job, the newest first: the last one through the queue and the last one here,
   * each with the command it was started with. The core keeps them; a reload asks it again.
   */
  const [runs, setRuns] = createKept<Record<string, JobRun[]>>(`task:${taskId}:jobs.runs`, {});
  /** Which way's run each job shows in its console, here or through the queue, when it has both. */
  const [chosen, setChosen] = createKept<Record<string, boolean>>(`task:${taskId}:jobs.chosen`, {});
  /** The arguments each job was last started with, and which way: what the button of its row runs again. */
  const [used, setUsed] = createKept<Record<string, JobUse>>(`task:${taskId}:jobs.used`, {});
  /** The line of the kind on show for a run past the queue, as it is being typed. */
  const [hereLine, setHereLine] = createSignal('');
  const [filter, setFilter] = createSignal('');
  const [problem, setProblem] = createSignal<string | null>(null);
  /** The job being started, while the core is asked to. */
  const [busy, setBusy] = createSignal<string | null>(null);
  const [setting, setSetting] = createSignal(false);
  const [line, setLine] = createSignal('');
  const [handed, setHanded] = createSignal<string | null>(null);
  /** The job whose row asked for its arguments: its form says so until something is run. */
  const [wanting, setWanting] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  const [starting, setStarting] = createSignal(false);
  let argsField: HTMLInputElement | undefined;

  // One reading at a time; one asked for meanwhile follows it.
  let reading = false;
  let again = false;
  const load = async () => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      setFound(await core.request<JobsState>('jobs.get', { taskId }));
      setProblem(null);
    } catch (error) {
      setProblem(said(error));
    } finally {
      reading = false;
      if (again) {
        again = false;
        void load();
      }
    }
  };

  const jobs = () => found()?.jobs ?? [];
  const byId = createMemo(() => new Map(jobs().map((job) => [job.id, job])));
  /** The parts of the list, each with its rows by name: a row stays the same row when the list is read again. */
  const parts = createMemo(() =>
    byKind(matchingJobs(jobs(), filter())).map((part) => ({ kind: part.kind, ids: part.jobs.map((one) => one.id) })),
  );
  /** The job on show: the one picked, else the first, so the view never opens on nothing. */
  const job = (): Job | null => byId().get(picked()) ?? jobs()[0] ?? null;
  // The first job is picked for good once it is shown: the list is put in another order when the
  // task touches a job, and what is being filled in must not change under the user's hands.
  createEffect(() => {
    const first = jobs()[0];
    if (!byId().has(picked()) && first) setPicked(first.id);
  });
  const draft = (): Draft => (job() ? drafts()[job()!.id] : undefined) ?? { args: '', kwargs: '' };
  const change = (next: Partial<Draft>) => {
    const one = job();
    if (!one) return;
    const whole = { ...draft(), ...next };
    setDrafts((before) => ({ ...before, [one.id]: whole }));
  };
  /** The newest run of a job: the one that runs, if one does. */
  const latest = (id: string): JobRun | null => runs()[id]?.[0] ?? null;
  /** The run of the job on show that its console shows: the way picked, else the newest. */
  const run = (): JobRun | null => {
    const one = job();
    if (!one) return null;
    const all = runs()[one.id] ?? [];
    const way = chosen()[one.id];
    return (way === undefined ? undefined : all.find((each) => sameWay(each, { here: way }))) ?? all[0] ?? null;
  };
  const worker = () => workerOf(props.services);
  const broker = () => brokerOf(props.services);
  const hasQueue = () => jobs().some((one) => isQueued(one.kind));

  /** Asks how the runs of a job stand, and keeps asking while one runs. One timer for each job. */
  const watching = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * The runs the user stopped, each as it stood at that moment. Of a run that was stopped the core
   * keeps nothing, and it may take a moment to die: what it had printed stays on show from here.
   */
  const stopping = new Map<string, JobRun>();
  const watch = async (id: string) => {
    clearTimeout(watching.get(id));
    try {
      const all = await core.request<JobRuns>('jobs.runs', { taskId, id });
      let told = all.runs[id] ?? [];
      const stopped = stopping.get(id);
      if (stopped) {
        const still = told.find((one) => one.running && sameWay(one, stopped));
        if (still) stopping.set(id, still);
        else {
          stopping.delete(id);
          // It may have ended by itself in the same moment: then how it ended is what there is to say.
          const ended = told.some((one) => sameWay(one, stopped) && one.startedAt === stopped.startedAt);
          if (!ended) told = [...told, { ...stopped, running: false, termId: null, exit: null, stopped: true }];
        }
      }
      // One that was stopped keeps what it had printed.
      setRuns((before) => ({ ...before, [id]: mergeRuns(told, before[id] ?? []) }));
      if (told.some((one) => one.running))
        watching.set(
          id,
          setTimeout(() => void watch(id), stopping.has(id) ? 200 : 700),
        );
    } catch {
      // The task may be gone; the next look says so.
    }
  };

  /** How every job stands, asked once: what ran before this view was opened, and what still runs. */
  const lookAtAll = async () => {
    try {
      const all = await core.request<JobRuns>('jobs.runs', { taskId });
      setRuns((before) => {
        // A run the user stopped is known here alone; the rest is as the core says.
        const next: Record<string, JobRun[]> = {};
        for (const id of new Set([...Object.keys(before), ...Object.keys(all.runs)])) {
          const merged = mergeRuns(all.runs[id] ?? [], before[id] ?? []);
          if (merged.length > 0) next[id] = merged;
        }
        return next;
      });
      for (const [id, told] of Object.entries(all.runs)) if (told.some((one) => one.running)) void watch(id);
    } catch {
      // The task may be gone; the next look says so.
    }
  };

  onMount(() => {
    void load();
    void lookAtAll();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      // A job is written in a file of the task.
      if (['files.changed', 'review.changed', 'git.changed'].includes(event.event)) {
        clearTimeout(soon);
        soon = setTimeout(() => void load(), SETTLE);
      }
    });
    onCleanup(() => {
      stop();
      clearTimeout(soon);
      for (const timer of watching.values()) clearTimeout(timer);
    });
  });
  // Another job on show: how its last run stands is asked.
  createEffect(
    on(
      () => job()?.id,
      (id) => {
        setHanded(null);
        setSetting(false);
        setCopied(false);
        if (id) void watch(id);
      },
    ),
  );

  const refusal = () => (job() ? argsProblem(job()!.kind, draft().args, draft().kwargs) : null);

  /** Starts a job with these arguments, through its queue or here, and shows its run. */
  const start = async (one: Job, given: Draft, here: boolean) => {
    if (busy() || argsProblem(one.kind, given.args, given.kwargs)) return;
    setBusy(one.id);
    setProblem(null);
    setHanded(null);
    setWanting(null);
    stopping.delete(one.id);
    try {
      await core.request('jobs.run', { taskId, id: one.id, ...given, here });
      // The new run is the one on show; the last run of the other way stays a press away.
      setChosen((before) => ({ ...before, [one.id]: here }));
      setUsed((before) => ({ ...before, [one.id]: { ...given, here } }));
      await watch(one.id);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };
  /** The job on show, with what its form holds. */
  const startShown = (here = false) => {
    const one = job();
    if (one && !refusal()) void start(one, draft(), here);
  };
  /**
   * The button of a row: the job is shown and run again as it ran last. One that takes something it
   * was never given is not run blind: its form is shown, for what it takes.
   */
  const runRow = (one: Job) => {
    setPicked(one.id);
    const last = used()[one.id];
    if (!last && needsArgs(one)) {
      setWanting(one.id);
      setTimeout(() => argsField?.focus(), 0);
      return;
    }
    void start(one, last ?? { args: '', kwargs: '' }, last?.here ?? false);
  };

  const stop = async (one: Job) => {
    const before = latest(one.id);
    if (before?.running) stopping.set(one.id, before);
    try {
      await core.request('jobs.stop', { taskId, id: one.id });
      await watch(one.id);
    } catch (error) {
      setProblem(said(error));
    }
  };

  /** Starts what the queue needs and is not running, in Run. */
  const startQueue = async () => {
    const stopped = [worker(), broker()].filter(
      (service): service is RunService => service !== null && service.state !== 'running',
    );
    setStarting(true);
    setProblem(null);
    try {
      for (const service of stopped) await runStart(taskId, service.name);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setStarting(false);
    }
  };

  const openSettings = () => {
    setLine(found()?.settings[job()?.kind ?? ''] ?? '');
    setHereLine(found()?.hereSettings?.[job()?.kind ?? ''] ?? '');
    setSetting(true);
  };
  const saveSettings = async () => {
    const one = job();
    if (!one) return;
    setProblem(null);
    try {
      await core.request('jobs.set', { taskId, kind: one.kind, template: line() });
      if (isQueued(one.kind)) {
        await core.request('jobs.set', { taskId, kind: one.kind, template: hereLine(), here: true });
      }
      setSetting(false);
      await load();
    } catch (error) {
      setProblem(said(error));
    }
  };

  const openJob = (one: Job) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, one.file, one.line), 0);
  };

  const Row = (row: { id: string }) => {
    const one = () => byId().get(row.id);
    return (
      <Show when={one()}>
        {(shown) => {
          const ran = () => latest(row.id);
          const words = () => rowWords(ran());
          return (
            <li class="jobs-row" aria-current={job()?.id === row.id ? 'true' : undefined}>
              <button
                type="button"
                class="jobs-pick"
                aria-current={job()?.id === row.id ? 'true' : undefined}
                onClick={() => setPicked(row.id)}
              >
                <span class="jobs-name">
                  <span class="mono">
                    <Breakable text={shown().name} />
                  </span>
                  <Show when={shown().changed}>
                    <span class="tag accent">changed</span>
                  </Show>
                </span>
                <span class="jobs-sub">
                  <Show when={takesWords(shown())}>
                    {(takes) => <span class="mono jobs-takes-short">{takes()}</span>}
                  </Show>
                  <span class="jobs-state">
                    <span class="jobs-dot" data-tone={words().tone} aria-hidden="true" />
                    {words().text}
                  </span>
                </span>
              </button>
              <Show
                when={ran()?.running}
                fallback={
                  <button
                    type="button"
                    class="btn tiny jobs-go"
                    aria-label={`${busy() === row.id ? 'Starting' : 'Run'} ${shown().name}`}
                    title={useWords(shown(), used()[row.id] ?? null)}
                    disabled={busy() !== null}
                    onClick={() => runRow(shown())}
                  >
                    {busy() === row.id ? 'Starting' : 'Run'}
                  </button>
                }
              >
                <button
                  type="button"
                  class="btn tiny jobs-go"
                  aria-label={`Stop ${shown().name}`}
                  onClick={() => void stop(shown())}
                >
                  Stop
                </button>
              </Show>
            </li>
          );
        }}
      </Show>
    );
  };

  /** The services a job sent to the queue needs: its worker and its broker, as far as the task runs them. */
  const Queue = () => {
    const needed = () => [worker(), broker()].filter((service): service is RunService => service !== null);
    const stopped = () => needed().filter((service) => service.state !== 'running');
    return (
      <section class="jobs-queue" aria-label="The queue">
        <h3 class="jobs-kicker">The queue</h3>
        <Show
          when={needed().length > 0}
          fallback={
            <p class="fine">
              Nothing this task runs looks like a worker or a broker. Run here, past the queue, needs neither.
            </p>
          }
        >
          <ul class="jobs-services">
            <For each={needed()}>
              {(service) => (
                <li>
                  <span class="jobs-dot" data-tone={service.state === 'running' ? 'good' : 'bad'} aria-hidden="true" />
                  <span class="mono">{service.name}</span>
                  <span class="fine" data-tone={service.state === 'running' ? undefined : 'bad'}>
                    {service.state === 'running' ? 'running' : 'not running'}
                  </span>
                </li>
              )}
            </For>
          </ul>
          <p class="fine">
            {worker() && broker()
              ? 'A job sent to the queue needs both.'
              : worker()
                ? 'A job sent to the queue waits for the worker.'
                : 'A job sent to the queue needs a worker too, and none is among what this task runs.'}
          </p>
          <Show when={stopped().length > 0}>
            <button
              type="button"
              class="btn tiny"
              disabled={starting()}
              title="Starts them in Run, the way the Run tab does"
              onClick={() => void startQueue()}
            >
              {starting()
                ? 'Starting'
                : `Start ${stopped()
                    .map((service) => service.name)
                    .join(' and ')}`}
            </button>
          </Show>
        </Show>
      </section>
    );
  };

  /** What the job printed, line by line, the warnings and the errors marked. */
  const Printed = (shown: { output: string }) => {
    const read = createMemo(() => printedLines(shown.output));
    return (
      <pre class="api-body mono jobs-printed" tabindex="0" aria-label="What the job printed">
        <For each={read().lines}>
          {(one, at) => (
            <span class="jobs-line" data-mark={one.mark ?? undefined}>
              {one.text}
              {at() < read().lines.length - 1 ? '\n' : ''}
            </span>
          )}
        </For>
      </pre>
    );
  };

  /**
   * The console of the job on show: how the run on show went, the line it was started with, what it
   * printed; with a switch between its last run through the queue and its last run here.
   */
  const Console = (shown: { job: Job; run: JobRun; runs: JobRun[] }) => {
    const read = createMemo(() => printedLines(shown.run.output ?? ''));
    const lines = () => (shown.run.output ? read().lines.length : 0);
    const times = () => {
      const at = shown.run.startedAt;
      if (typeof at !== 'number') return '';
      if (shown.run.running) return `started ${clock(at)}`;
      const took = shown.run.tookMs;
      return typeof took === 'number' ? `${clock(at)} to ${clock(at + took)}` : `started ${clock(at)}`;
    };
    return (
      <section class="api-answer jobs-run" aria-label="The run">
        <div class="api-answer-head jobs-run-head">
          <span
            class="jobs-mark"
            data-tone={runWords(shown.run)?.tone ?? 'plain'}
            data-running={shown.run.running ? 'true' : undefined}
            aria-hidden="true"
          />
          <Show when={runWords(shown.run)}>
            {(words) => (
              <span class="tag" data-tone={words().tone === 'bad' ? 'failed' : words().tone}>
                {words().text}
              </span>
            )}
          </Show>
          <Show when={!shown.run.running && !shown.run.stopped && typeof shown.run.tookMs === 'number'}>
            <span class="jobs-took">in {tookWords(shown.run.tookMs!)}</span>
          </Show>
          <Show when={read().warnings > 0}>
            <span class="jobs-count" data-mark="warn">
              {read().warnings} {read().warnings === 1 ? 'warning' : 'warnings'}
            </span>
          </Show>
          <Show when={read().errors > 0}>
            <span class="jobs-count" data-mark="bad">
              {read().errors} {read().errors === 1 ? 'error' : 'errors'}
            </span>
          </Show>
          <Show when={shown.run.here}>
            <span class="tag">run here, past the queue</span>
          </Show>
          <span class="grow" />
          {/* Kept together: when the head is too narrow for one line, they go to the next, on the right. */}
          <div class="jobs-run-acts">
            <Show when={handed()}>
              <span class="fine">It goes along with your next message.</span>
            </Show>
            <Show when={shown.runs.length > 1}>
              <div class="jobs-runs" role="group" aria-label="Runs of this job">
                <Index each={shown.runs}>
                  {(one) => {
                    const words = () => choiceWords(one());
                    const at = () => (typeof one().startedAt === 'number' ? minute(one().startedAt!) : '');
                    return (
                      <button
                        type="button"
                        class="seg jobs-runs-one"
                        aria-pressed={sameWay(one(), shown.run)}
                        aria-label={`${at()} ${words().way}, ${words().outcome}`.trim()}
                        title={choiceTitle(one(), clock)}
                        onClick={() => {
                          setChosen((before) => ({ ...before, [shown.job.id]: one().here ?? false }));
                          setHanded(null);
                          setCopied(false);
                        }}
                      >
                        <span class="mono">{at()}</span> {words().way}
                        <span
                          class="jobs-runs-mark"
                          data-tone={words().tone}
                          data-running={one().running ? 'true' : undefined}
                          aria-hidden="true"
                        />
                      </button>
                    );
                  }}
                </Index>
              </div>
            </Show>
            <button
              type="button"
              class="btn small primary"
              onClick={() => {
                const made = runForAgent(
                  shown.job,
                  shown.run.command ?? shown.job.name,
                  shown.run,
                  shown.run.here === true,
                );
                addShown(taskId, made.title, made.text);
                setHanded(made.title);
              }}
            >
              Show it to the agent
            </button>
          </div>
        </div>
        <Show when={shown.run.command}>
          {(command) => (
            <p class="mono api-url jobs-command" title={command()}>
              $ {command()}
            </p>
          )}
        </Show>
        <Show
          when={shown.run.output}
          fallback={<p class="soft jobs-nothing">It has printed nothing{shown.run.running ? ' yet' : ''}.</p>}
        >
          {(output) => <Printed output={output()} />}
        </Show>
        <div class="jobs-run-foot fine">
          <Show when={!shown.run.running && shown.run.exit !== null}>
            <span class="mono jobs-fact">exit {shown.run.exit}</span>
          </Show>
          <Show when={times()}>
            <span class="jobs-fact">{times()}</span>
          </Show>
          <Show when={lines() > 0}>
            <span class="jobs-fact">
              {lines()} {lines() === 1 ? 'line' : 'lines'}
              {shown.run.running ? ' so far' : ''}
            </span>
          </Show>
          <span class="grow" />
          <Show when={copied()}>
            <span role="status">Copied</span>
          </Show>
          <Show when={shown.run.output}>
            <button
              type="button"
              class="btn tiny ghost"
              title="Copies what it printed"
              onClick={() => {
                void copyText(shown.run.output ?? '').then(
                  () => setCopied(true),
                  (error: unknown) => setProblem(said(error)),
                );
              }}
            >
              Copy
            </button>
          </Show>
        </div>
      </section>
    );
  };

  return (
    <div class="api jobs">
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={found()} fallback={<p class="bottom-note">Looking for the jobs of this project</p>}>
        <Show
          when={jobs().length > 0}
          fallback={
            <div class="center-note">
              <h2>No background jobs were found</h2>
              <p>
                Tasks of Celery and Dramatiq, commands of Django and Laravel, workers of Sidekiq, Active Job classes and
                package scripts named like jobs are looked for in the files of the project.
              </p>
            </div>
          }
        >
          <div class="api-split">
            <nav
              class="api-list jobs-list"
              aria-label="The jobs of the project"
              style={{ flex: `0 0 ${sizeOf('list')}px` }}
            >
              <Show when={jobs().length > 6}>
                <label class="sr-only" for={`jobs-filter-${taskId}`}>
                  Find a job
                </label>
                <input
                  id={`jobs-filter-${taskId}`}
                  class="field"
                  type="search"
                  placeholder="Find"
                  value={filter()}
                  onInput={(event) => setFilter(event.currentTarget.value)}
                />
              </Show>
              <div class="jobs-parts">
                <For each={parts()}>
                  {(part) => (
                    <>
                      <h2 class="jobs-kicker">
                        {kindsWord[part.kind]} <span class="count">{part.ids.length}</span>
                      </h2>
                      <ul aria-label={kindsWord[part.kind]}>
                        <For each={part.ids}>{(id) => <Row id={id} />}</For>
                      </ul>
                    </>
                  )}
                </For>
              </div>
              <Show when={hasQueue()}>
                <Queue />
              </Show>
            </nav>
            <Grip name="list" edge="right" label="Drag to make the list of jobs wider or narrower" />
            <Show when={job()}>
              {(one) => (
                <section class="api-one jobs-one" aria-label="Job">
                  <div class="jobs-head">
                    <h2 class="api-title">
                      <span class="mono">
                        <Breakable text={one().name} />
                      </span>
                      <span class="tag">{kindWord[one().kind]}</span>
                      <Show when={one().changed}>
                        <span class="tag accent">changed by this task</span>
                      </Show>
                    </h2>
                    <button
                      type="button"
                      class="btn small ghost"
                      aria-expanded={setting()}
                      onClick={() => (setting() ? setSetting(false) : openSettings())}
                    >
                      How it is started
                    </button>
                    <button
                      type="button"
                      class="btn small ghost"
                      title={`Opens ${one().file} at line ${one().line} in the code`}
                      onClick={() => openJob(one())}
                    >
                      Open in the editor
                    </button>
                  </div>
                  <p class="soft jobs-where">
                    <span class="mono">
                      {one().file}:{one().line}
                    </span>
                    <Show when={one().takes.length > 0}>
                      <span aria-hidden="true">·</span>
                      <span class="jobs-takes">
                        <span class="fine">Takes</span>
                        <For each={one().takes}>{(name) => <code class="mono api-name">{name}</code>}</For>
                      </span>
                    </Show>
                  </p>

                  <Show when={setting()}>
                    <form
                      class="jobs-setup"
                      aria-label="How jobs of this kind are started"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void saveSettings();
                      }}
                    >
                      <label for={`jobs-line-${taskId}`}>
                        The command line of every {kindWord[one().kind].toLowerCase()}
                      </label>
                      <input
                        id={`jobs-line-${taskId}`}
                        class="field mono"
                        spellcheck={false}
                        placeholder={found()?.templates[one().kind] ?? ''}
                        value={line()}
                        onInput={(event) => setLine(event.currentTarget.value)}
                      />
                      <p class="fine">
                        {isQueued(one().kind)
                          ? 'It stands for the name of the job as {name} and for its arguments as {args} and {kwargs}, in quotes already.'
                          : 'It stands for the name of the job as {name} and for the rest of the command line as {tail}.'}{' '}
                        Leave it empty to use the line shown. Kept for the project.
                      </p>
                      <Show when={isQueued(one().kind)}>
                        <label for={`jobs-here-${taskId}`}>The command line that runs one here, past the queue</label>
                        <input
                          id={`jobs-here-${taskId}`}
                          class="field mono"
                          spellcheck={false}
                          placeholder={found()?.hereTemplates?.[one().kind] ?? ''}
                          value={hereLine()}
                          onInput={(event) => setHereLine(event.currentTarget.value)}
                        />
                        <p class="fine">
                          The same words stand for the same things; the arguments also reach it as AE_ARGS and AE_KWARGS
                          in its environment.
                        </p>
                      </Show>
                      <span class="api-setup-end">
                        <button type="submit" class="btn small">
                          Save
                        </button>
                        <button type="button" class="btn small ghost" onClick={() => setSetting(false)}>
                          Cancel
                        </button>
                      </span>
                    </form>
                  </Show>

                  <div class="jobs-fields">
                    <div class="jobs-field">
                      <label class="api-label" for={`jobs-args-${taskId}`}>
                        {isQueued(one().kind) ? 'Arguments, a JSON list' : 'The rest of the command line'}
                      </label>
                      <input
                        ref={argsField}
                        id={`jobs-args-${taskId}`}
                        class="field mono"
                        spellcheck={false}
                        placeholder={argsHint(one())}
                        value={draft().args}
                        onInput={(event) => change({ args: event.currentTarget.value })}
                        onKeyDown={(event) => event.key === 'Enter' && startShown()}
                      />
                    </div>
                    <Show when={takesNamed(one().kind)}>
                      <div class="jobs-field jobs-named">
                        <label class="api-label" for={`jobs-kwargs-${taskId}`}>
                          Named arguments, a JSON object
                        </label>
                        <input
                          id={`jobs-kwargs-${taskId}`}
                          class="field mono"
                          spellcheck={false}
                          placeholder="{}"
                          value={draft().kwargs}
                          onInput={(event) => change({ kwargs: event.currentTarget.value })}
                          onKeyDown={(event) => event.key === 'Enter' && startShown()}
                        />
                      </div>
                    </Show>
                  </div>
                  <Show when={wanting() === one().id}>
                    <p class="fine jobs-wanting" role="status">
                      It takes {argsHint(one())}: fill them in, then run it.
                    </p>
                  </Show>
                  <Show when={refusal()}>
                    <p class="fine">{refusal()}.</p>
                  </Show>

                  <Show
                    when={!latest(one().id)?.running}
                    fallback={
                      <div class="api-send">
                        <button type="button" class="btn" onClick={() => void stop(one())}>
                          Stop
                        </button>
                        <span class="fine">It is running{latest(one().id)?.here ? ' here, past the queue' : ''}.</span>
                      </div>
                    }
                  >
                    <Show
                      when={isQueued(one().kind)}
                      fallback={
                        <div class="api-send">
                          <button
                            type="button"
                            class="btn"
                            disabled={busy() !== null || refusal() !== null}
                            onClick={() => startShown()}
                          >
                            {busy() === one().id ? 'Starting' : 'Run'}
                          </button>
                          <span class="fine">It runs in a terminal of this task, in its folder.</span>
                        </div>
                      }
                    >
                      <div class="jobs-ways">
                        <div class="jobs-way">
                          <button
                            type="button"
                            class="btn"
                            title="Sends it to the queue, for a worker of the project to do"
                            disabled={busy() !== null || refusal() !== null}
                            onClick={() => startShown()}
                          >
                            <PlayIcon />
                            {busy() === one().id ? 'Starting' : 'Run through the queue'}
                          </button>
                          <p class="fine">
                            <Show when={queueTrouble(broker())}>
                              {(trouble) => (
                                <>
                                  <span class="jobs-dot" data-tone="bad" aria-hidden="true" /> {trouble()}{' '}
                                </>
                              )}
                            </Show>
                            {workerWords(worker())}
                          </p>
                        </div>
                        <div class="jobs-way">
                          <button
                            type="button"
                            class="btn"
                            title="Calls the job itself in this terminal: no worker, no queue"
                            disabled={busy() !== null || refusal() !== null}
                            onClick={() => startShown(true)}
                          >
                            <PlayIcon />
                            Run here, past the queue
                          </button>
                          <p class="fine">{HERE_WORDS}</p>
                        </div>
                      </div>
                    </Show>
                  </Show>

                  <Show when={run() && (run()!.running || run()!.exit !== null || run()!.stopped)}>
                    <Console job={one()} run={run()!} runs={runs()[one().id] ?? []} />
                  </Show>
                </section>
              )}
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}

/** A name that may break after its dots and colons, where a reader would break it, and nowhere else. */
function Breakable(props: { text: string }): JSX.Element {
  return (
    <For each={props.text.split(/(?<=[.:])/)}>
      {(part, at) => (
        <>
          {at() > 0 ? <wbr /> : null}
          {part}
        </>
      )}
    </For>
  );
}

function PlayIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5 3.5v9l7-4.5z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
    </svg>
  );
}
