import { createEffect, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import {
  actOnPipeline,
  CI_WORDS,
  getPipeline,
  jobAct,
  jobLog,
  manualWords,
  needsNobody,
  quietWords,
  shares,
  stagesOf,
  stillGoing,
  summary,
  WANTS_A_LOOK,
  type CiAct,
  type CiInfo,
  type CiPipeline,
  type CiJob,
  type CiRun,
} from '../core/ci';
import { core } from '../core/client';
import { recallCopy, rememberCopy } from '../core/kept';
import type { Task } from '../core/store';

/** How often a pipeline that is still going is looked at again, while its card is on screen. */
const LOOK_EVERY = 15_000;
/** After a push the host needs a moment to make a pipeline: for this long it is looked for more often. */
const AFTER_A_PUSH = 90_000;
const LOOK_AFTER_A_PUSH = 5_000;
/** A button that was pressed once waits this long for its second press, then forgets the first. */
const ARMED_FOR = 4_000;

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

const drawn = {
  width: '12',
  height: '12',
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.6',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
} as const;

/** What a press on a job does, as a sign: start it, stop it, or run it again. The words are the button's name. */
function ActIcon(props: { what: CiAct }): JSX.Element {
  return (
    <svg {...drawn}>
      <Show when={props.what === 'playJob'}>
        <path d="M5 3.5v9l7.5-4.5z" />
      </Show>
      <Show when={props.what === 'cancelJob'}>
        <rect x="4" y="4" width="8" height="8" rx="1" />
      </Show>
      <Show when={props.what === 'retryJob'}>
        <path d="M13 8a5 5 0 1 1-1.5-3.6" />
        <path d="M13 2.5v3h-3" />
      </Show>
    </svg>
  );
}

export function Chevron(props: { down: boolean; up?: boolean }): JSX.Element {
  return (
    <svg {...drawn}>
      <path d={props.up ? 'M4 10l4-4 4 4' : props.down ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4'} />
    </svg>
  );
}

/** The logs of the first few failed jobs are read by themselves; the others when they are asked for. */
const LOGS_AT_ONCE = 3;

/** The end of what a failed job printed, read from its host. */
function JobLog(props: { taskId: string; job: CiJob; host: string; atOnce: boolean }): JSX.Element {
  const [log, setLog] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [reading, setReading] = createSignal(false);
  let box: HTMLPreElement | undefined;
  const read = async () => {
    setReading(true);
    setProblem(null);
    try {
      setLog(await jobLog(props.taskId, props.job.id));
      // What went wrong is said last.
      if (box) box.scrollTop = box.scrollHeight;
    } catch (error) {
      setProblem(said(error));
    } finally {
      setReading(false);
    }
  };
  onMount(() => {
    if (props.atOnce) void read();
  });
  return (
    <Show
      when={log() !== null}
      fallback={
        <Show when={!reading()} fallback={<p class="fine">Reading its log</p>}>
          <Show when={problem()}>
            <p class="fine">Its log could not be read: {problem()}</p>
          </Show>
          <Show when={!props.atOnce || problem()}>
            <button type="button" class="btn tiny ghost pipe-read" onClick={() => void read()}>
              {problem() ? 'Try again' : 'Show the log'}
            </button>
          </Show>
        </Show>
      }
    >
      <Show when={log()} fallback={<p class="fine">It printed nothing. {props.host} may say more.</p>}>
        <pre
          class="pipe-log mono"
          ref={box}
          tabindex="0"
          role="region"
          aria-label={`The end of the log of ${props.job.name}`}
        >
          {log()}
        </pre>
      </Show>
    </Show>
  );
}

/** How a pipeline stands, in a few words: for a line at the head of the view. */
export type PipelineBrief = { state: CiPipeline['state']; words: string };

/** The name of the group of jobs that wait for a person: on GitHub they wait for an approval, which may not be the user's. */
const groupName = (state: CiPipeline['state'], words: string, host: string | undefined) =>
  state === 'manual' && host === 'GitHub' ? 'Waits for approval' : words;

/**
 * The pipeline of the task's branch, under its merge request: where it
 * stands, job by job, and what a person does to it without opening the host:
 * run a failed job again, start one that waits, stop or run the whole thing
 * again, start a new one. What wants a look comes first, by how it stands:
 * what failed, what is going, what waits for a person. The jobs that went
 * well are one line, and opened they are told stage by stage.
 */
export function PipelineCard(props: {
  task: Task;
  /** Changes whenever the branch gets a commit or is pushed: the host may start a pipeline for it then. */
  pushes: string;
  /**
   * Told how the pipeline stands in a few words, or `null` when there is none to speak of. The card
   * is at the foot of a long column; the view says this at its head, where it is seen without scrolling.
   */
  onBrief?: (brief: PipelineBrief | null) => void;
  /** It is a tab of the panel of a request: no frame of its own, and each failed job with the end of its log. */
  inPanel?: boolean;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task, so the id never changes under it
  const taskId = props.task.info.id;
  // Kept in a store and brought in line run by run and job by job: a row stays the same row while
  // its state changes, so the keyboard keeps its place and a first press is not forgotten each time
  // the pipeline is read again. The card opens on what it showed last time.
  const kept = `task:${taskId}:pipeline`;
  const [held, setHeld] = createStore<{ info: CiInfo | null }>({ info: recallCopy<CiInfo>(kept) });
  const info = () => held.info;
  const setInfo = (next: CiInfo) => setHeld('info', reconcile(rememberCopy(kept, next), { key: 'id' }));
  /** True when the task has nowhere to run pipelines: no branch, or a remote on none of the hosts the editor knows. */
  const [nowhere, setNowhere] = createSignal(false);
  /** Why the pipeline could not be read. The next reading that works takes it away. */
  const [problem, setProblem] = createSignal<string | null>(null);
  /** Why the last thing that was asked for did not happen. It stays until it is dismissed or something else is asked. */
  const [refused, setRefused] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  /** The button that was pressed once and waits for its second press. */
  const [armed, setArmed] = createSignal<string | null>(null);
  /** The runs whose jobs that need nobody are listed too. */
  const [unfolded, setUnfolded] = createSignal<string[]>([]);
  let disarm: ReturnType<typeof setTimeout> | undefined;
  const arm = (key: string | null) => {
    clearTimeout(disarm);
    setArmed(key);
    // Not every browser gives a pressed button the keyboard, so leaving it is not always told: time is.
    if (key) disarm = setTimeout(() => setArmed(null), ARMED_FOR);
  };

  let asked = 0;
  const look = async () => {
    const mine = ++asked;
    try {
      const got = await getPipeline(taskId);
      if (mine !== asked) return;
      setInfo(got);
      setNowhere(false);
      setProblem(null);
    } catch (error) {
      if (mine !== asked) return;
      const why = said(error);
      // A folder without git, or a remote that is neither host: there is no pipeline to speak of, and no fault to report.
      // The same for a repository the host does not know (not pushed there yet, or not this account's
      // to see): the request card above says so already, and a second red line would say nothing new.
      // And for a tool that is not installed: the request card says so, with the button that installs it.
      // The same for a Bitbucket nobody connected: the request card has the form.
      const none = [
        'without git',
        'not on GitHub, GitLab or Bitbucket',
        'knows no repository',
        'command was not found',
        'Bitbucket is not connected',
      ];
      if (none.some((words) => why.includes(words))) setNowhere(true);
      else setProblem(why);
    }
  };

  createEffect(() => {
    const pipeline = nowhere() ? null : info()?.pipeline;
    props.onBrief?.(
      pipeline
        ? {
            state: pipeline.state,
            words: summary(
              pipeline.runs.flatMap((one) => one.jobs),
              info()?.host,
            ),
          }
        : null,
    );
  });
  onCleanup(() => props.onBrief?.(null));

  let lookedAt = Date.now();
  let pushedAt = 0;
  /** The host makes a pipeline a moment after it is pushed to: from now on it is looked for more often, for a while. */
  const expectOne = () => {
    pushedAt = Date.now();
    lookedAt = Date.now();
    void look();
  };
  // Not every change to the files (an agent at work makes many): only a commit or a push.
  createEffect(on(() => props.pushes, expectOne, { defer: true }));

  onMount(() => {
    void look();
    const again = setInterval(() => {
      if (document.hidden) return;
      const going = stillGoing(info()?.pipeline?.state);
      const justPushed = Date.now() - pushedAt < AFTER_A_PUSH;
      const due = Date.now() - lookedAt >= (justPushed && !going ? LOOK_AFTER_A_PUSH : LOOK_EVERY);
      if ((going || justPushed) && due) {
        lookedAt = Date.now();
        void look();
      }
    }, 1000);
    // A request that was opened or changed may get a pipeline of its own.
    const stop = core.onEvent((event) => {
      if (event.event === 'mr.changed' && event.data.taskId === taskId) expectOne();
      if (event.event === 'tools.changed') void look();
    });
    onCleanup(() => {
      clearInterval(again);
      clearTimeout(disarm);
      stop();
    });
  });

  /** Does one thing. With `twice`, the first press only arms the button. */
  const act = async (key: string, what: CiAct, id: string, name: string, twice: boolean) => {
    if (busy()) return;
    if (twice && armed() !== key) {
      arm(key);
      return;
    }
    arm(null);
    setBusy(key);
    setRefused(null);
    try {
      setInfo(await actOnPipeline(taskId, what, id, name));
      // The host shows the new state a moment later: one more look then.
      setTimeout(() => void look(), 2500);
    } catch (error) {
      setRefused(said(error));
    } finally {
      setBusy(null);
    }
  };

  const button = (
    key: string,
    label: string,
    what: CiAct,
    id: string,
    name: string,
    twice: boolean,
    title?: string,
  ) => (
    <button
      type="button"
      class="btn tiny"
      classList={{ armed: armed() === key }}
      disabled={busy() !== null}
      title={title}
      aria-label={`${armed() === key ? `Press again: ${label}` : label}: ${name}`}
      onClick={() => void act(key, what, id, name, twice)}
      onBlur={() => armed() === key && arm(null)}
    >
      {busy() === key ? 'Asking' : armed() === key ? `Press again: ${label}` : label}
    </button>
  );

  /** A job in one row: where it stands, its name, a word about it, and what can be done to it. */
  const jobRow = (job: CiJob, note: string) => {
    const can = () => jobAct(job, info()!.can);
    return (
      <li class="pipe-job">
        <span class={`pipe-dot ${job.state}`} aria-hidden="true" />
        <span class="pipe-what">
          <Show when={job.url} fallback={<span class="pipe-name">{job.name}</span>}>
            <a class="pipe-name" href={job.url} target="_blank" rel="noreferrer">
              {job.name}
            </a>
          </Show>
          <Show when={note}>
            {' '}
            <span class="fine">{note}</span>
          </Show>
        </span>
        <Show when={can()}>
          {(todo) => {
            const key = `job:${job.id}`;
            const label = () => (armed() === key ? `Press again: ${todo().label}` : todo().label);
            return (
              <button
                type="button"
                class="btn tiny pipe-act"
                classList={{ armed: armed() === key, wide: armed() === key || busy() === key }}
                disabled={busy() !== null}
                title={label()}
                aria-label={`${label()}: ${job.name}`}
                onClick={() => void act(key, todo().what, job.id, job.name, todo().twice)}
                onBlur={() => armed() === key && arm(null)}
              >
                <Show when={busy() !== key} fallback="Asking">
                  <Show when={armed() !== key} fallback="Press again">
                    <ActIcon what={todo().what} />
                  </Show>
                </Show>
              </button>
            );
          }}
        </Show>
      </li>
    );
  };

  /** A failed job where there is room for it: what it is, the end of its log, and the press that runs it again. */
  const failedJob = (job: CiJob, atOnce: boolean, note: string) => {
    const can = () => jobAct(job, info()!.can);
    const key = `job:${job.id}`;
    return (
      <li class="pipe-failed">
        <div class="pipe-failed-head">
          <span class="gate-mark failed" aria-hidden="true">
            ✕
          </span>
          <span class="pipe-name strong">{job.name}</span>
          <span class="fine grow">{note}</span>
          <Show when={job.url}>
            <a
              class="btn tiny ghost"
              href={job.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Log on ${info()!.host}: ${job.name}`}
            >
              Log on {info()!.host}
              <svg {...drawn}>
                <path d="M6 3H3v10h10v-3M9 3h4v4M13 3L7 9" />
              </svg>
            </a>
          </Show>
        </div>
        <Show when={info()!.can.readLog}>
          <JobLog taskId={taskId} job={job} host={info()!.host} atOnce={atOnce} />
        </Show>
        <Show when={can()}>
          {(todo) => (
            <button
              type="button"
              class="btn tiny pipe-again"
              disabled={busy() !== null}
              onClick={() => void act(key, todo().what, job.id, job.name, todo().twice)}
            >
              <ActIcon what={todo().what} />
              {busy() === key ? 'Asking' : `Run ${job.name} again`}
            </button>
          )}
        </Show>
      </li>
    );
  };

  /** GitLab's one run is the pipeline itself: in the panel its number stands at the head, and is not said twice. */
  const alone = () => {
    const runs = info()?.pipeline?.runs ?? [];
    return props.inPanel && runs.length === 1 && /^Pipeline #/.test(runs[0]!.name) ? runs[0]! : null;
  };

  const run = (one: CiRun) => {
    const broken = () => one.jobs.some((job) => job.state === 'failed' || job.state === 'canceled');
    const open = () => unfolded().includes(one.id);
    const quiet = () => one.jobs.filter(needsNobody);
    /** What a job that wants a look says of itself: its stage, and that its failure fails nothing. */
    const about = (job: CiJob) =>
      [job.stage, job.allowedToFail && job.state === 'failed' ? 'may fail' : ''].filter(Boolean).join(' · ');
    return (
      <div class="pipe-run" role="group" aria-label={one.name}>
        <div class="pipe-run-head">
          <Show when={!alone()}>
            <span class={`pipe-dot ${one.state}`} aria-hidden="true" />
            <Show when={one.url} fallback={<span class="pipe-name strong grow">{one.name}</span>}>
              <a class="pipe-name strong grow" href={one.url} target="_blank" rel="noreferrer">
                {one.name}
              </a>
            </Show>
          </Show>
          <Show when={broken() && info()!.can.retryFailed}>
            {button(`failed:${one.id}`, 'Run failed again', 'retryFailed', one.id, one.name, false)}
          </Show>
          <Show when={!stillGoing(one.state) && info()!.can.retryRun && !info()!.can.runNew}>
            {button(`all:${one.id}`, 'Run all again', 'retryRun', one.id, one.name, true)}
          </Show>
          <Show when={stillGoing(one.state) && info()!.can.cancelRun}>
            {button(`stop:${one.id}`, 'Stop', 'cancelRun', one.id, one.name, true)}
          </Show>
        </div>
        {/* How the jobs stand, as shares of one bar: what failed first, what went well after. */}
        <div
          class="pipe-bar"
          role="img"
          aria-label={summary(one.jobs, info()?.host)}
          title={summary(one.jobs, info()?.host)}
        >
          <For each={shares(one.jobs)}>
            {(share) => <span class={`pipe-share ${share.state}`} style={{ 'flex-grow': share.count }} />}
          </For>
        </div>
        {/* What wants a look comes first, by how it stands and not by stage: the stage is said on the row. */}
        <For each={WANTS_A_LOOK}>
          {([state, words]) => {
            const jobs = () => one.jobs.filter((job) => job.state === state);
            return (
              <Show when={jobs().length > 0}>
                <div class="pipe-group" role="group" aria-label={groupName(state, words, info()?.host)}>
                  <span class="pipe-group-name">
                    {groupName(state, words, info()?.host)} · {jobs().length}
                  </span>
                  <ul class="pipe-jobs">
                    <For each={jobs()}>
                      {(job) =>
                        props.inPanel && state === 'failed'
                          ? failedJob(
                              job,
                              jobs().indexOf(job) < LOGS_AT_ONCE,
                              [job.stage && `stage ${job.stage}`, job.allowedToFail && 'may fail']
                                .filter(Boolean)
                                .join(' · '),
                            )
                          : jobRow(job, about(job))
                      }
                    </For>
                  </ul>
                </div>
              </Show>
            );
          }}
        </For>
        {/* What needs nobody is one line; opened, it is told stage by stage. */}
        <Show when={quiet().length > 0}>
          <div class="pipe-group quiet">
            <button
              type="button"
              class="pipe-fold"
              aria-expanded={open()}
              onClick={() => setUnfolded((now) => (open() ? now.filter((id) => id !== one.id) : [...now, one.id]))}
            >
              <Show when={props.inPanel} fallback={<span class="pipe-dot passed" aria-hidden="true" />}>
                <span class="gate-mark good" aria-hidden="true">
                  ✓
                </span>
              </Show>
              <span class="grow">{quietWords(one.jobs, props.inPanel ? ' · ' : ', ')}</span>
              <Chevron down={open()} />
            </button>
            <Show when={open()}>
              <For each={stagesOf(quiet())}>
                {(stage) => (
                  <div class="pipe-stage" role="group" aria-label={stage || 'Jobs'}>
                    <Show when={stage}>
                      <span class="pipe-stage-name">{stage}</span>
                    </Show>
                    <ul class="pipe-jobs">
                      <For each={quiet().filter((job) => job.stage === stage)}>
                        {(job) => jobRow(job, job.state === 'skipped' ? CI_WORDS.skipped : '')}
                      </For>
                    </ul>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </Show>
      </div>
    );
  };

  return (
    <Show when={!nowhere()}>
      <section class="git-mr-card pipeline" classList={{ 'in-panel': props.inPanel }} aria-label="Pipeline">
        <div class="git-head">
          <h2 class="pane-title">Pipeline</h2>
          <Show when={alone()}>
            {(one) => (
              <a class="pipe-number mono" href={one().url} target="_blank" rel="noreferrer">
                #{one().id}
              </a>
            )}
          </Show>
          <span class="grow fine">
            <Show when={info()} fallback={problem() ? '' : 'Asking'}>
              {(known) => (
                <Show when={known().pipeline} fallback="none yet">
                  {(pipeline) => (
                    <>
                      {pipeline().state === 'manual' ? manualWords(known().host) : CI_WORDS[pipeline().state]} · commit{' '}
                      <span class="mono">{pipeline().commit}</span>
                    </>
                  )}
                </Show>
              )}
            </Show>
          </span>
          <button type="button" class="btn tiny ghost" disabled={busy() !== null} onClick={() => void look()}>
            <Show when={props.inPanel}>
              <ActIcon what="retryJob" />
            </Show>
            Look again
          </button>
        </div>
        <Show when={refused() ?? problem()}>
          {(why) => (
            <p class="banner danger flush" role="alert">
              <span class="grow">{why()}</span>
              <button
                type="button"
                class="btn tiny"
                onClick={() => {
                  setRefused(null);
                  setProblem(null);
                }}
              >
                Dismiss
              </button>
            </p>
          )}
        </Show>
        <Show when={info()}>
          {(known) => (
            <>
              <Show
                when={known().pipeline}
                fallback={
                  <p class="fine">
                    Nothing has run for <span class="mono">{known().branch}</span> on {known().host} yet. A pipeline
                    starts when the branch is pushed, if the project has one.
                  </p>
                }
              >
                {(pipeline) => <For each={pipeline().runs}>{run}</For>}
              </Show>
              <Show when={known().can.runNew}>
                <div class="actions">
                  {button(
                    'new',
                    'Run a new pipeline',
                    'runNew',
                    '',
                    known().branch,
                    true,
                    'Starts a pipeline for the newest commit of the branch',
                  )}
                </div>
              </Show>
            </>
          )}
        </Show>
      </section>
    </Show>
  );
}
