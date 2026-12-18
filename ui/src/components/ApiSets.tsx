import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type Accessor,
  type JSX,
} from 'solid-js';
import {
  answersSummary,
  answersWord,
  budgetSet,
  budgetWords,
  differencePlace,
  differenceWords,
  doubtWords,
  errorsWords,
  leaveOutPath,
  msWords,
  parseIgnore,
  partCount,
  partsWords,
  queriesChange,
  rangeWords,
  requestChangesData,
  requestShown,
  rowShown,
  runForAgent,
  runSummary,
  runWords,
  screenRunWords,
  shownName,
  splitWords,
  spread,
  timeChange,
  timeParts,
  timesSummary,
  type ApiBreakdown,
  type ApiRun,
  type ApiRunRow,
  type ApiSet,
  type ApiSide,
  type ApiState,
} from '../core/api';
import { checksOf, runChecks, watchChecks, type Check } from '../core/checks';
import { core } from '../core/client';
import { createKept } from '../core/kept';
import { addShown } from '../core/previewState';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How many rounds a set can be sent in. One is enough to compare answers; times want more. */
const ROUNDS = [1, 3, 5, 10, 20];

// A run takes a while, and the view may be left and come back to meanwhile. So what is going,
// how far it is and how each set last went are held here, by task, and not by the view that
// asked: the view that is on screen when the run ends is the one that shows it.
const [goingOf, setGoingOf] = createSignal<Record<string, boolean>>({});
const [progressOf, setProgressOf] = createSignal<Record<string, { done: number; of: number } | null>>({});
const [runsOf, setRunsOf] = createSignal<Record<string, Record<string, ApiRun>>>({});

/** The time of one service for one request: the middle one, and from the fastest to the slowest under it. */
function Times(props: { side: ApiSide }): JSX.Element {
  const found = () => spread(props.side.times);
  return (
    <Show when={!props.side.problem} fallback={<span class="api-run-problem">{props.side.problem}</span>}>
      <Show when={found()} fallback={<span class="fine">not sent</span>}>
        {(times) => (
          <>
            <span class="mono">{msWords(times().median)}</span>
            <Show when={props.side.times.length > 1}>
              <span class="fine mono api-run-range">{rangeWords(times().min, times().max)}</span>
            </Show>
            <Show when={props.side.statuses.length > 1}>
              <span class="tag" data-tone="refused">
                statuses {props.side.statuses.join(', ')}
              </span>
            </Show>
            <Show when={props.side.split}>
              {(split) => <span class="fine api-run-range">{splitWords(split())}</span>}
            </Show>
          </>
        )}
      </Show>
    </Show>
  );
}

/** A run in four numbers: how many the task answered, the slowest, the times and the answers against the base. */
function RunTiles(props: { went: ApiRun }): JSX.Element {
  const summary = () => runSummary(props.went);
  return (
    <dl class="api-tiles" aria-label="The run in short">
      <div class="api-tile">
        <dt class="api-tile-label">Answered</dt>
        <dd class="api-tile-value" data-tone={summary().answered.ok === summary().answered.of ? 'good' : 'failed'}>
          {summary().answered.ok} of {summary().answered.of}
        </dd>
        <dd class="fine">{summary().answered.words}</dd>
      </div>
      <Show when={summary().slowest}>
        {(slowest) => (
          <div class="api-tile">
            <dt class="api-tile-label">{slowest().label}</dt>
            <dd class="api-tile-value mono">{msWords(slowest().ms)}</dd>
            <dd class="fine mono">{slowest().name}</dd>
          </div>
        )}
      </Show>
      <Show when={summary().against}>
        {(against) => (
          <div class="api-tile">
            <dt class="api-tile-label">Against the base</dt>
            <dd class="api-tile-value">{against().head}</dd>
            <dd class="fine">{against().rest}</dd>
          </div>
        )}
      </Show>
      <Show when={summary().answers}>
        {(answers) => (
          <div class="api-tile">
            <dt class="api-tile-label">Answers</dt>
            <dd class="api-tile-value" data-tone={answers().tone ?? undefined}>
              {answers().head}
            </dd>
            <dd class="fine mono">{answers().rest}</dd>
          </div>
        )}
      </Show>
    </dl>
  );
}

/**
 * Where the time of the slowest request of a run went in the task, as the service measured it in
 * the last round: only for a service that sends traces. Nothing is reckoned here.
 */
function SlowestSplit(props: { went: ApiRun }): JSX.Element {
  const slowest = () => {
    let found: { row: ApiRunRow; ms: number } | null = null;
    for (const row of props.went.rows) {
      const ms = spread(row.task.times)?.median;
      if (ms !== undefined && (!found || ms > found.ms)) found = { row, ms };
    }
    return found?.row.task.split ? found : null;
  };
  const parts = () => {
    const split = slowest()!.row.task.split!;
    const breakdown: ApiBreakdown = {
      ...split,
      name: '',
      byQuery: [],
      moreQueries: 0,
      byCall: [],
      moreCalls: 0,
      findings: [],
    };
    return timeParts(breakdown);
  };
  return (
    <Show when={slowest()}>
      {(found) => (
        <section class="api-trace" aria-label="Where the time went in the slowest">
          <p class="api-run-title">
            Where the time went in the slowest
            <span class="mono"> {shownName(rowShown(found().row))}</span>
            <span class="fine">
              {' '}
              {msWords(found().row.task.split!.total)} in the last round, as the service measured
            </span>
          </p>
          <div class="api-shares" role="img" aria-label={partsWords(parts())}>
            <For each={parts()}>
              {(part) => (
                <span class="api-share" data-part={part.key} style={{ 'flex-grow': Math.max(part.ms, 0.01) }} />
              )}
            </For>
          </div>
          <ul class="api-parts">
            <For each={parts()}>
              {(part) => (
                <li>
                  <span class="api-part-dot" data-part={part.key} />
                  <span>{part.label}</span>
                  <span class="mono">{msWords(part.ms)}</span>
                  <span class="fine">
                    {part.share} %{partCount(part) ? ` · ${partCount(part)}` : ''}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </section>
      )}
    </Show>
  );
}

/**
 * The sets of requests of a project: the requests of one screen, say, kept
 * together. A set is sent in rounds to the task's service alone, to see how
 * long each request takes, or to the service that runs the base as well, to
 * see what the task changed in the times and that it changed nothing in the
 * answers.
 */
export function ApiSets(props: {
  taskId: string;
  api: Accessor<ApiState | null>;
  /** Reads the API view again, after a set was changed. */
  reload: () => Promise<void>;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [picked, setPicked] = createKept<string>(`task:${taskId}:api.set`, '');
  const [rounds, setRounds] = createKept<number>(`task:${taskId}:api.rounds`, 5);
  const [changing, setChanging] = createKept<boolean>(`task:${taskId}:api.changing`, false);
  /** How each set last went, by its name. */
  const runs = () => runsOf()[taskId] ?? {};
  const setRuns = (next: (before: Record<string, ApiRun>) => Record<string, ApiRun>) =>
    setRunsOf((all) => ({ ...all, [taskId]: next(all[taskId] ?? {}) }));
  const going = () => goingOf()[taskId] ?? false;
  const setGoing = (now: boolean) => setGoingOf((all) => ({ ...all, [taskId]: now }));
  const progress = () => progressOf()[taskId] ?? null;
  const setProgress = (now: { done: number; of: number } | null) => setProgressOf((all) => ({ ...all, [taskId]: now }));
  const [problem, setProblem] = createSignal<string | null>(null);
  const [handed, setHanded] = createSignal(false);
  const [removing, setRemoving] = createSignal(false);
  /** What a budget asks of the set: kept while the view is open, as the last one was asked. */
  const [asks, setAsks] = createKept<{ answers: boolean; queries: boolean; slower: boolean; percent: number }>(
    `task:${taskId}:api.budget`,
    { answers: true, queries: false, slower: false, percent: 20 },
  );
  /** The line the budget was kept as, to say so. */
  const [budgeted, setBudgeted] = createSignal<string | null>(null);

  const sets = () => props.api()?.sets ?? [];
  const set = (): ApiSet | null => sets().find((one) => one.name === picked()) ?? sets()[0] ?? null;
  const run = (): ApiRun | null => (set() ? (runs()[set()!.name] ?? null) : null);
  const writes = createMemo(() => (set()?.requests ?? []).filter(requestChangesData).length);

  onMount(() => {
    const stop = core.onEvent((event) => {
      if (event.event !== 'api.progress' || event.data?.taskId !== taskId) return;
      setProgress({ done: Number(event.data.done), of: Number(event.data.of) });
    });
    // Whether the set on show is a check of "Done when", and how its last run went.
    const unwatch = watchChecks(taskId);
    onCleanup(() => {
      stop();
      unwatch();
    });
  });

  /** The check of "Done when" the set on show is kept by. `null` when it is kept by none. */
  const kept = (): Check | null =>
    checksOf(taskId)?.checks.find((one) => one.kind === 'requests' && budgetSet(one.command) === set()?.name) ?? null;
  const keptWords = (check: Check): string => {
    if (!check.on) return 'It is turned off.';
    const stale = check.stale ? ' The files changed since, so that says nothing of them now.' : '';
    if (check.state === 'running') return 'It is running now.';
    if (check.state === 'passed') return `It passed in the last run.${stale}`;
    if (check.state === 'failed') return `It failed in the last run.${stale}`;
    return 'It has not run yet.';
  };
  /** The field a difference is in is left out of the comparison from the next run on. */
  const leaveOut = (path: string) => {
    const now = set();
    if (!now || now.ignore.includes(path)) return;
    void keep({ ignore: [...now.ignore, path] });
  };

  let disarm: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(disarm));
  // Another set is on show: what was said of the last one no longer holds.
  createEffect(() => {
    void set()?.name;
    setHanded(false);
    setRemoving(false);
    setProblem(null);
    setBudgeted(null);
  });

  const addBudget = async () => {
    const now = set();
    if (!now) return;
    setProblem(null);
    try {
      await core.request('checks.addRequests', {
        taskId,
        set: now.name,
        answers: asks().answers,
        queries: asks().queries,
        slower: asks().slower ? asks().percent : undefined,
      });
      setBudgeted(budgetWords(now.name, asks()));
    } catch (error) {
      setProblem(said(error));
    }
  };

  const keep = async (next: Partial<ApiSet>) => {
    const now = set();
    if (!now) return;
    setProblem(null);
    try {
      await core.request('api.keepSet', { taskId, ...now, ...next });
      await props.reload();
    } catch (error) {
      setProblem(said(error));
    }
  };

  const remove = async () => {
    const now = set();
    if (!now) return;
    // The first press only asks; a few seconds take the asking back.
    if (!removing()) {
      setRemoving(true);
      clearTimeout(disarm);
      disarm = setTimeout(() => setRemoving(false), 4000);
      return;
    }
    setRemoving(false);
    try {
      await core.request('api.dropSet', { taskId, name: now.name });
      setRuns((before) => Object.fromEntries(Object.entries(before).filter(([name]) => name !== now.name)));
      await props.reload();
    } catch (error) {
      setProblem(said(error));
    }
  };

  /** Why the set cannot be sent at all, and why it cannot be compared with the base. `null` when it can. */
  const refusal = (): string | null => {
    if (!props.api()?.address) return 'Give the address of the service first';
    if ((set()?.requests.length ?? 0) === 0) return 'The set has no requests in it yet';
    if (!changing() && writes() === set()!.requests.length)
      return 'Every request of this set changes data: tick the box to send them';
    return null;
  };
  const noBase = (): string | null => {
    if (props.api()?.compareWith) return null;
    const base = props.api()?.settings.base ?? '';
    return base === ''
      ? 'To compare with the base, give the address of a service that runs the base branch in Set up, or start the base of a service in Run.'
      : `The base is at ${base}, which is not on this computer. Times and answers are compared only with a service that runs here.`;
  };

  const send = async (withBase: boolean) => {
    const [now, address] = [set(), props.api()?.address];
    if (!now || !address || going() || refusal()) return;
    setProblem(null);
    setHanded(false);
    setProgress(null);
    setGoing(true);
    try {
      const went = await core.request<ApiRun>('api.run', {
        taskId,
        address,
        name: now.name,
        rounds: rounds(),
        base: withBase,
        changing: changing(),
      });
      setRuns((before) => ({ ...before, [now.name]: went }));
    } catch (error) {
      setProblem(said(error));
    } finally {
      setGoing(false);
      setProgress(null);
    }
  };

  const showAgent = () => {
    const went = run();
    if (!went) return;
    const made = runForAgent(went);
    addShown(taskId, made.title, made.text);
    setHanded(true);
  };

  const Row = (row: { one: ApiRunRow; compared: boolean }) => {
    const change = () => (row.one.base ? timeChange(row.one.base.times, row.one.task.times) : null);
    const answers = () => answersWord(row.one);
    const under = () =>
      (row.one.differences ?? []).length > 0 || (row.one.unsteady ?? []).length > 0 || Boolean(row.one.note);
    return (
      <>
        <tr>
          <th scope="row">
            <span class="api-method mono" data-method={rowShown(row.one).tone}>
              {rowShown(row.one).tag}
            </span>
            <span class="mono api-run-path">{rowShown(row.one).name}</span>
            <Show when={(row.one.errors ?? []).length > 0}>
              <span
                class="tag"
                data-tone="refused"
                title={`The task's answer says in its body that the request failed: ${row.one.errors!.join('; ')}`}
              >
                {errorsWords(row.one.errors!)}
              </span>
            </Show>
          </th>
          <Show
            when={row.compared && row.one.base}
            fallback={
              <>
                <td>
                  <Show when={row.one.task.status !== null}>
                    <span class="mono">{row.one.task.status}</span>
                  </Show>
                </td>
                <td>
                  <Times side={row.one.task} />
                </td>
              </>
            }
          >
            <td>
              <Times side={row.one.base!} />
            </td>
            <td>
              <Times side={row.one.task} />
            </td>
            <td>
              <Show when={change()}>
                {(found) => (
                  <>
                    <span class="api-run-change" data-way={found().way}>
                      {found().words}
                    </span>
                    <Show when={found().doubt}>
                      {(doubt) => <span class="fine api-run-range">{doubtWords[doubt()]}</span>}
                    </Show>
                  </>
                )}
              </Show>
              <Show when={queriesChange(row.one)}>
                {(change) => <span class="fine api-run-range">{change()}</span>}
              </Show>
            </td>
            <td>
              <Show when={answers().words}>
                <span class="tag" data-tone={answers().tone ?? undefined}>
                  {answers().words}
                </span>
              </Show>
              <Show when={answers().but}>
                <span class="fine api-run-range">{answers().but}</span>
              </Show>
              <Show when={(row.one.ignored ?? 0) > 0}>
                <span class="fine api-run-range">{row.one.ignored} left out</span>
              </Show>
            </td>
          </Show>
        </tr>
        <Show when={row.compared && under()}>
          <tr class="api-run-under">
            <td colSpan={5}>
              <Show when={(row.one.differences ?? []).length > 0}>
                <ul class="api-differences" aria-label={`Where the answers to ${shownName(rowShown(row.one))} differ`}>
                  <For each={row.one.differences}>
                    {(one) => (
                      <li>
                        <code class="mono api-name">{differencePlace(one)}</code>
                        <span>{differenceWords(one)}</span>
                        <Show when={leaveOutPath(one)}>
                          {(path) => (
                            <Show
                              when={!set()?.ignore.includes(path())}
                              fallback={<span class="fine">left out from the next run</span>}
                            >
                              <button
                                type="button"
                                class="btn small ghost"
                                aria-label={`Leave ${path()} out of the comparison`}
                                disabled={going()}
                                onClick={() => leaveOut(path())}
                              >
                                Leave it out
                              </button>
                            </Show>
                          )}
                        </Show>
                      </li>
                    )}
                  </For>
                  <Show when={(row.one.more ?? 0) > 0}>
                    <li class="fine">and {row.one.more} more</li>
                  </Show>
                </ul>
              </Show>
              <Show when={(row.one.unsteady ?? []).length > 0}>
                <p class="fine">
                  Changes from call to call in one service alone, so it is not held against the task:{' '}
                  <span class="mono">{row.one.unsteady!.join(', ')}</span>
                </p>
              </Show>
              <Show when={row.one.note}>
                <p class="fine">{row.one.note}</p>
              </Show>
            </td>
          </tr>
        </Show>
      </>
    );
  };

  return (
    <section class="api-one" aria-label="Sets of requests">
      <Show
        when={set()}
        fallback={
          <>
            <h2 class="api-title">Sets of requests</h2>
            <p class="soft">
              No requests are kept together yet. Open a request and press “Add to a set” under it: the requests of one
              screen, say. A set is sent again after every change, alone or against a service that runs the base branch,
              and says how long each request took and whether the answers stayed the same.
            </p>
          </>
        }
      >
        {(now) => (
          <>
            <div class="api-set-head">
              <label class="sr-only" for={`api-set-${taskId}`}>
                Set
              </label>
              <select
                id={`api-set-${taskId}`}
                class="issue-place api-set-pick"
                value={now().name}
                onChange={(event) => setPicked(event.currentTarget.value)}
              >
                <For each={sets()}>{(one) => <option value={one.name}>{one.name}</option>}</For>
              </select>
              <span class="fine">
                {now().requests.length} {now().requests.length === 1 ? 'request' : 'requests'}, kept for the project
              </span>
              <span class="grow" />
              <button
                type="button"
                class="btn small ghost"
                classList={{ armed: removing() }}
                disabled={going()}
                onClick={() => void remove()}
                onBlur={() => setRemoving(false)}
              >
                {removing() ? 'Press again to remove' : 'Remove the set'}
              </button>
            </div>

            <ul class="api-set-requests" aria-label="Requests of the set">
              <For each={now().requests}>
                {(one) => (
                  <li>
                    <span class="api-method mono" data-method={requestShown(one).tone}>
                      {requestShown(one).tag}
                    </span>
                    <span class="mono api-run-path">{requestShown(one).name}</span>
                    <Show when={requestChangesData(one)}>
                      <span class="tag">changes data</span>
                    </Show>
                    <span class="grow" />
                    <button
                      type="button"
                      class="btn small ghost"
                      aria-label={`Take out of the set: ${shownName(requestShown(one))}`}
                      disabled={going()}
                      onClick={() => void keep({ requests: now().requests.filter((other) => other !== one) })}
                    >
                      Take out
                    </button>
                  </li>
                )}
              </For>
            </ul>

            <div class="api-set-ignore">
              <label for={`api-ignore-${taskId}`}>Fields left out of the comparison</label>
              <input
                id={`api-ignore-${taskId}`}
                class="field mono"
                spellcheck={false}
                placeholder="updated_at, items[].id"
                value={now().ignore.join(', ')}
                disabled={going()}
                onChange={(event) => void keep({ ignore: parseIgnore(event.currentTarget.value) })}
              />
              <span class="fine">
                What changes from call to call by itself, such as the time an answer was made. A name alone is that
                field anywhere; a path is that place alone.
              </span>
            </div>

            <div class="api-send">
              <label class="sr-only" for={`api-rounds-${taskId}`}>
                Rounds
              </label>
              <select
                id={`api-rounds-${taskId}`}
                class="issue-place"
                value={String(rounds())}
                disabled={going()}
                onChange={(event) => setRounds(Number(event.currentTarget.value))}
              >
                <For each={ROUNDS}>
                  {(n) => (
                    <option value={String(n)}>
                      {n} {n === 1 ? 'round' : 'rounds'}
                    </option>
                  )}
                </For>
              </select>
              <Show
                when={!going()}
                fallback={
                  <>
                    <button
                      type="button"
                      class="btn small"
                      onClick={() => void core.request('api.stop', { taskId }).catch(() => undefined)}
                    >
                      Stop
                    </button>
                    <span class="fine" role="status">
                      <Show when={progress()} fallback="Sending the set">
                        {(at) => `Request ${at().done} of ${at().of}`}
                      </Show>
                    </span>
                  </>
                }
              >
                <button
                  type="button"
                  class="btn"
                  disabled={refusal() !== null || noBase() !== null}
                  onClick={() => void send(true)}
                >
                  Compare with the base
                </button>
                <button type="button" class="btn ghost" disabled={refusal() !== null} onClick={() => void send(false)}>
                  Send to the task alone
                </button>
              </Show>
              <Show when={writes() > 0}>
                <label class="api-set-tick">
                  <input
                    type="checkbox"
                    checked={changing()}
                    disabled={going()}
                    onChange={(event) => setChanging(event.currentTarget.checked)}
                  />
                  Also the {writes() === 1 ? 'request that changes' : `${writes()} requests that change`} data
                </label>
              </Show>
            </div>
            <Show when={refusal() ?? noBase()}>
              <p class="fine">
                {refusal() ?? noBase()}
                {refusal() ? '.' : ''}
              </p>
            </Show>
            <Show when={writes() > 0 && changing()}>
              <p class="fine">
                A request that changes data is sent once in every round
                {props.api()?.compareWith ? ', to both services' : ''}: it changes the data that many times.
              </p>
            </Show>
            <Show when={problem()}>
              <p class="banner danger" role="alert">
                <span class="grow">{problem()}</span>
              </p>
            </Show>

            <Show when={kept()}>
              {(check) => (
                <section class="api-kept" aria-label="In “Done when”">
                  <span class="api-tile-label">In “Done when”</span>
                  <span class="mono api-kept-line">{check().command}</span>
                  <span class="fine" classList={{ 'api-kept-failed': check().state === 'failed' && !check().stale }}>
                    {keptWords(check())}
                  </span>
                  <span class="grow" />
                  <button
                    type="button"
                    class="btn small ghost"
                    disabled={check().state === 'running' || !check().on}
                    onClick={() => void runChecks(taskId, check().id).catch((error) => setProblem(said(error)))}
                  >
                    Run the check now
                  </button>
                </section>
              )}
            </Show>

            <details class="api-more api-budget">
              <summary>Keep it true: a check in “Done when”</summary>
              <p class="fine">
                The set is sent to the task and to the base whenever the checks run, and the check fails when what is
                ticked no longer holds.
              </p>
              <div class="api-send">
                <label class="api-set-tick">
                  <input
                    type="checkbox"
                    checked={asks().answers}
                    onChange={(event) => setAsks({ ...asks(), answers: event.currentTarget.checked })}
                  />
                  The answers are those of the base
                </label>
                <label class="api-set-tick">
                  <input
                    type="checkbox"
                    checked={asks().queries}
                    onChange={(event) => setAsks({ ...asks(), queries: event.currentTarget.checked })}
                  />
                  No more queries than the base
                </label>
                <label class="api-set-tick">
                  <input
                    type="checkbox"
                    checked={asks().slower}
                    onChange={(event) => setAsks({ ...asks(), slower: event.currentTarget.checked })}
                  />
                  At most
                </label>
                <label class="sr-only" for={`api-budget-percent-${taskId}`}>
                  Percent slower than the base
                </label>
                <input
                  id={`api-budget-percent-${taskId}`}
                  class="field mono api-budget-percent"
                  type="number"
                  min="0"
                  max="1000"
                  value={asks().percent}
                  disabled={!asks().slower}
                  onInput={(event) =>
                    setAsks({ ...asks(), percent: Math.max(0, Math.round(Number(event.currentTarget.value) || 0)) })
                  }
                />
                <span>% slower than the base</span>
              </div>
              <div class="api-send">
                <button
                  type="button"
                  class="btn small"
                  disabled={!asks().answers && !asks().queries && !asks().slower}
                  onClick={() => void addBudget()}
                >
                  Add to “Done when”
                </button>
                <Show when={budgeted()}>
                  {(line) => (
                    <span class="fine" role="status">
                      It is a check of “Done when” now: <span class="mono">{line()}</span>
                    </span>
                  )}
                </Show>
              </div>
              <Show when={asks().queries}>
                <p class="fine">
                  Queries are counted from traces: both services must send them (“Trace requests” in Run, and the same
                  values for the base).
                </p>
              </Show>
            </details>

            <Show when={run()}>
              {(went) => (
                <section class="api-answer" aria-label="How the set went">
                  <div class="api-answer-head">
                    <h3 class="api-run-title">
                      <Show when={went().against} fallback={`Sent to the task at ${went().address}`}>
                        {answersSummary(went())}
                      </Show>
                    </h3>
                    <Show when={timesSummary(went())}>{(times) => <span class="fine">{times()}</span>}</Show>
                    <span class="grow" />
                    <Show when={handed()}>
                      <span class="fine">It goes along with your next message.</span>
                    </Show>
                    <button type="button" class="btn small" onClick={showAgent}>
                      Show it to the agent
                    </button>
                  </div>
                  <Show when={went().broke ?? (went().stopped ? 'The run was stopped before its end.' : null)}>
                    {(why) => (
                      <p class="banner" role="status">
                        <span class="grow">{why()}</span>
                      </p>
                    )}
                  </Show>
                  <RunTiles went={went()} />
                  <div class="api-run-wrap">
                    <table class="api-run">
                      <caption class="sr-only">
                        {went().against
                          ? `The requests of ${went().name}: the base at ${went().against} and the task at ${went().address}`
                          : `The requests of ${went().name} at ${went().address}`}
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Request</th>
                          <Show
                            when={went().against}
                            fallback={
                              <>
                                <th scope="col">Status</th>
                                <th scope="col">Time</th>
                              </>
                            }
                          >
                            <th scope="col">Base</th>
                            <th scope="col">Task</th>
                            <th scope="col">Time</th>
                            <th scope="col">Answers</th>
                          </Show>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={went().rows}>{(one) => <Row one={one} compared={went().against !== null} />}</For>
                      </tbody>
                    </table>
                  </div>
                  <SlowestSplit went={went()} />
                  <Show when={screenRunWords(went())}>
                    {(screen) => (
                      <p class="api-screen-words" role="note">
                        {screen().whole}
                        <Show when={screen().queue}> {screen().queue}</Show>
                        <Show when={screen().workers}> {screen().workers}</Show>
                      </p>
                    )}
                  </Show>
                  <p class="fine">
                    {runWords(went())}{' '}
                    {went().screen
                      ? 'The requests of a round went at once, as the page sent them; the round that warms up went one after another.'
                      : 'Requests went one at a time: this says how long each takes, not how many the service can take at once.'}
                    <Show when={went().against}>
                      {' '}
                      The base is at <span class="mono">{went().against}</span>.
                    </Show>
                  </p>
                  <Show when={went().skipped.length > 0}>
                    <p class="fine">
                      Not sent, because {went().skipped.length === 1 ? 'it changes' : 'they change'} data:{' '}
                      <span class="mono">{went().skipped.join(', ')}</span>
                    </p>
                  </Show>
                </section>
              )}
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
