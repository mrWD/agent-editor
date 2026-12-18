import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { core } from '../core/client';
import { runWords, type JobRun } from '../core/jobs';
import { createKept } from '../core/kept';
import {
  beforeWords,
  bigChange,
  commandWords,
  deltaWords,
  differWords,
  fileChangeWord,
  metricsForAgent,
  metricsTrouble,
  numberShares,
  numberWords,
  readMetrics,
  runSaid,
  sameWords,
  shapeChanged,
  shapeWords,
  statsWords,
  tableForAgent,
  tableWords,
  wayWords,
  type MetricFile,
  type MetricRow,
  type MetricsState,
  type Side,
  type TableColumn,
  type TableFile,
} from '../core/metrics';
import { addShown } from '../core/previewState';
import { openInEditor } from '../core/work';
import { handToAgent } from './handToAgent';
import { SETTLE } from './PreviewApi';

/** The numbers of a file, the worse ones first, then as the file has them. */
const worseFirst = (rows: MetricRow[]) =>
  [...rows].sort((a, b) => Number(b.verdict === 'worse') - Number(a.verdict === 'worse'));

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
const two = (n: number) => String(n).padStart(2, '0');
const clock = (at: number) => {
  const date = new Date(at);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
};

/** What a side is called on its button and in a sentence, the base first. */
const sideWord: Record<Side, string> = { task: 'the task', base: 'the base' };
const SIDES: Side[] = ['base', 'task'];

/**
 * The Preview of the numbers and the tables a task changes. Work on data and
 * on models is judged by numbers, and the numbers lie in files: each file of
 * metrics is shown with what it held where the branch left its base and what
 * it holds now, and each table the task wrote with its shape, what its columns
 * hold on both sides, and its first rows.
 *
 * Nothing is run by looking: the files are read as they are. What a run
 * writes is mostly not kept in git, so the command that writes the numbers can
 * be run from here, by a press, in the folder of the task and in a copy of the
 * base; after that the numbers of the base are those its run wrote. A number is
 * called better or worse only when its name says which way is good.
 *
 * Each number stands on a card of its own, the worse ones first; a table has a
 * card for its rows and one for each column that differs. What is wrong is
 * said in one sentence over the view: a number that got worse, a file that does
 * not read (where its reader stopped), a table that changed its shape. Each has
 * its way to the file and to the agent.
 */
export function MetricsView(props: { taskId: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [found, setFound] = createKept<MetricsState | null>(`task:${taskId}:metrics.state`, null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [handed, setHanded] = createSignal<string | null>(null);
  /** The last run of the command on each side that was looked at, and what it was started with. */
  const [runs, setRuns] = createKept<Partial<Record<Side, JobRun>>>(`task:${taskId}:metrics.runs`, {});
  const [busy, setBusy] = createSignal<Side | null>(null);
  /** The command as it is being typed, until it is kept. */
  const [draft, setDraft] = createSignal<string | null>(null);
  let gone = false;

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
      const state = readMetrics(await core.request('metrics.get', { taskId }));
      if (!gone) {
        setFound(state);
        setProblem(null);
      }
    } catch (error) {
      if (!gone) setProblem(said(error));
    } finally {
      reading = false;
      if (again && !gone) {
        again = false;
        void load();
      }
    }
  };

  /** Asks how the run of a side stands, and keeps asking while it runs. One timer for each side. */
  const watching = new Map<Side, ReturnType<typeof setTimeout>>();
  const watch = async (side: Side) => {
    clearTimeout(watching.get(side));
    try {
      const now = await core.request<JobRun>('metrics.state', { taskId, side });
      if (gone) return;
      const before = runs()[side];
      // One that never ran has nothing to keep.
      if (now.running || now.exit !== null) setRuns((all) => ({ ...all, [side]: now }));
      if (now.running) {
        watching.set(
          side,
          setTimeout(() => void watch(side), 700),
        );
      } else if (before?.running) {
        // It has just ended: what it wrote is read.
        void load();
      }
    } catch {
      // The task may be gone; the next look says so.
    }
  };

  const start = async (side: Side) => {
    if (busy()) return;
    setBusy(side);
    setProblem(null);
    setHanded(null);
    try {
      await core.request('metrics.run', { taskId, side });
      setRuns((all) => ({ ...all, [side]: { running: true, termId: null, exit: null, output: null } }));
      await watch(side);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const stop = async (side: Side) => {
    try {
      await core.request('metrics.stop', { taskId, side });
      await watch(side);
    } catch (error) {
      setProblem(said(error));
    }
  };

  const keep = async (command: string) => {
    setProblem(null);
    try {
      await core.request('metrics.set', { taskId, command });
      setDraft(null);
      await load();
    } catch (error) {
      setProblem(said(error));
    }
  };

  onMount(() => {
    // The command may have been started before this view was opened, and be running still: asked once.
    void load().then(() => SIDES.forEach((side) => void watch(side)));
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      // The numbers are files of the task: they are read again when its files change.
      if (['files.changed', 'review.changed', 'git.changed'].includes(event.event)) {
        clearTimeout(soon);
        soon = setTimeout(() => void load(), SETTLE);
      }
    });
    onCleanup(() => {
      gone = true;
      stop();
      clearTimeout(soon);
      for (const timer of watching.values()) clearTimeout(timer);
    });
  });

  const show = (made: { title: string; text: string }) => {
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

  // ----- the ways out: the file, and the agent -----
  const [asked, setAsked] = createSignal<string | null>(null);
  const [changing, setChanging] = createSignal(false);
  const [rowsOf, setRowsOf] = createSignal<Record<string, boolean>>({});
  const openFile = (path: string, line = 1, column?: number) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line, column), 0);
  };
  const lookAt = (path: string, made: { title: string; text: string }) => {
    handToAgent(taskId, { files: [path], shown: made });
    setAsked(path);
  };
  const Asked = (row: { path: string }) => (
    <Show when={asked() === row.path}>
      <p class="fine" role="status">
        The file and what is said of it go along with your next message. Say what to look at.
      </p>
    </Show>
  );

  const Handed = (row: { made: { title: string; text: string } }) => (
    <>
      <button type="button" class="btn small ghost" onClick={() => show(row.made)}>
        Show it to the agent
      </button>
      <Show when={handed() === row.made.title}>
        <span class="fine">It goes along with your next message.</span>
      </Show>
    </>
  );

  const Head = (row: { path: string; change: MetricFile['change']; words: string; children?: JSX.Element }) => (
    <div class="metrics-head">
      <div class="db-file">
        <span class="mono metrics-path">{row.path}</span>
        <Show when={row.change}>
          {(change) => (
            <span class="tag" classList={{ good: change() === 'added', accent: change() === 'modified' }}>
              {fileChangeWord[change()]}
            </span>
          )}
        </Show>
        <span class="fine">{row.words}</span>
      </div>
      <span class="grow" />
      {row.children}
    </div>
  );

  /** One number: which way it went in large, from what to what, the two sides as bars. */
  const NumberCard = (card: { file: MetricFile; row: MetricRow }) => {
    const row = () => card.row;
    const tone = () => row().verdict ?? 'new';
    const share = () => numberShares(row());
    return (
      <li class="metrics-card" data-verdict={tone()} aria-label={row().name}>
        <div class="metrics-card-head">
          <span class="mono metrics-name">{row().name}</span>
          <span class="tag" data-verdict={tone()}>
            {row().verdict === 'better'
              ? '✓ better'
              : (row().verdict ?? (row().base === null ? 'new' : row().task === null ? 'gone' : ''))}
          </span>
        </div>
        <div class="metrics-big">
          <strong data-tone={row().verdict ?? undefined}>{bigChange(row()).big}</strong>
          <span class="mono fine">{bigChange(row()).small}</span>
        </div>
        <div
          class="perf-bars metrics-bars"
          role="img"
          aria-label={`Base ${row().base === null ? 'none' : numberWords(row().base!)}, task ${row().task === null ? 'none' : numberWords(row().task!)}`}
        >
          <span class="fine">Base</span>
          <span class="perf-bar">
            <span class="base" style={{ width: `${share().base * 100}%` }} />
            <span class="mono fine">{row().base === null ? '' : numberWords(row().base!)}</span>
          </span>
          <span class="fine">Task</span>
          <span class="perf-bar">
            <span
              class="task"
              data-tone={row().verdict === 'better' ? 'good' : row().verdict === 'worse' ? 'bad' : undefined}
              style={{ width: `${share().task * 100}%` }}
            />
            <span class="mono" data-tone={row().verdict ?? undefined}>
              {row().task === null ? '' : numberWords(row().task!)}
            </span>
          </span>
        </div>
        <Show when={wayWords(row()) || (row().line !== null && row().verdict !== 'worse')}>
          <p class="fine metrics-way">
            <span class="grow">{wayWords(row())}</span>
            {/* Where its key is written in the file, one press away. The worse one says it on its button. */}
            <Show when={row().verdict !== 'worse' && row().line}>
              {(line) => (
                <button
                  type="button"
                  class="link-button mono"
                  title={`Open ${card.file.path} at line ${line()}`}
                  onClick={() => openFile(card.file.path, line())}
                >
                  line {line()}
                </button>
              )}
            </Show>
          </p>
        </Show>
        <Show when={row().verdict === 'worse'}>
          <div class="metrics-card-out">
            <button
              type="button"
              class="btn tiny"
              title={
                row().line === null
                  ? `The line of ${row().name} in ${card.file.path} could not be told for sure: it opens at its top`
                  : undefined
              }
              onClick={() => openFile(card.file.path, row().line ?? 1)}
            >
              {row().line === null ? 'Open the file' : `Open at line ${row().line}`}
            </button>
            <button type="button" class="btn tiny" onClick={() => lookAt(card.file.path, metricsForAgent(card.file))}>
              Ask agent to look
            </button>
          </div>
        </Show>
      </li>
    );
  };

  const Metrics = (row: { file: MetricFile }) => {
    const file = () => row.file;
    return (
      <li class="metrics-one">
        <Head
          path={file().path}
          change={file().change}
          words={file().unread ? '' : file().rows.length > 0 ? differWords(file()) : ''}
        >
          <Show when={file().unread}>
            <span class="metrics-bad">cannot be read</span>
          </Show>
          <Show when={file().rows.length > 0}>
            <Handed made={metricsForAgent(file())} />
          </Show>
        </Head>
        <Show when={file().unread}>
          {(unread) => (
            <div class="metrics-unread" role="group" aria-label={`Why ${file().path} cannot be read`}>
              <div class="metrics-unread-says">
                <h4>
                  <span class="check-mark bad" aria-hidden="true">
                    !
                  </span>
                  Not {unread().language} at line {unread().line}
                  {unread().column > 0 ? `, column ${unread().column}` : ''}
                </h4>
                <p class="fine">The reader said: {unread().said}. Its numbers are left out until the file reads.</p>
                <div class="metrics-card-out">
                  <button
                    type="button"
                    class="btn tiny"
                    onClick={() => openFile(file().path, unread().line, unread().column || undefined)}
                  >
                    Open at line {unread().line}
                  </button>
                  <button
                    type="button"
                    class="btn tiny"
                    onClick={() =>
                      lookAt(file().path, {
                        title: `the file ${file().path}`,
                        text: `${file().path} is not ${unread().language} at line ${unread().line}, column ${unread().column}: ${unread().said}. Its numbers cannot be read until it is.`,
                      })
                    }
                  >
                    Ask agent to look
                  </button>
                </div>
              </div>
              <pre class="metrics-around mono" aria-label={`The lines around line ${unread().line}`}>
                <For each={unread().around}>
                  {(line) => (
                    <span classList={{ bad: line.line === unread().line }}>
                      <span class="metrics-around-n">{line.line}</span>
                      {line.text}
                      {'\n'}
                    </span>
                  )}
                </For>
              </pre>
            </div>
          )}
        </Show>
        <Asked path={file().path} />
        <Show when={file().rows.length > 0}>
          <ul class="metrics-cards" aria-label={`The numbers of ${file().path} that differ`}>
            <For each={worseFirst(file().rows)}>{(one) => <NumberCard file={file()} row={one} />}</For>
          </ul>
        </Show>
        <Show when={sameWords(file())}>{(words) => <p class="fine">{words()}</p>}</Show>
      </li>
    );
  };

  /** What one column holds on the task, and under it what it held in the base. */
  const ColumnCard = (card: { column: TableColumn; table: TableFile }) => {
    const column = () => card.column;
    return (
      <li
        class="metrics-card"
        data-verdict={column().change === 'added' && card.table.base ? 'new' : undefined}
        aria-label={column().name}
      >
        <div class="metrics-card-head">
          <span class="mono metrics-name">{column().name}</span>
          <Show
            when={column().change === 'added' && card.table.base}
            fallback={<span class="fine">{column().task?.numbers ? 'numbers' : 'text'}</span>}
          >
            <span class="tag good">new</span>
          </Show>
        </div>
        <p class="mono metrics-stats">{statsWords(column().task)}</p>
        <p class="fine metrics-way">
          {column().change === 'added' && card.table.base
            ? 'Added by the task: the base has no such column'
            : column().base
              ? `Base: ${statsWords(column().base)}`
              : ''}
        </p>
      </li>
    );
  };

  const Table = (row: { table: TableFile }) => {
    const table = () => row.table;
    const shape = () =>
      [table().base && `${shapeWords(table().base!)} in the base`, table().task && `${shapeWords(table().task!)} now`]
        .filter(Boolean)
        .join(', ');
    const changed = () => shapeChanged(table());
    const gone = () => new Set(changed().map((one) => one.column.name));
    const differ = () => table().columns.filter((column) => !gone().has(column.name) && column.change !== null);
    const same = () => table().columns.filter((column) => column.change === null && column.task !== null);
    const rowShares = () => {
      const most = Math.max(table().base?.rows ?? 0, table().task?.rows ?? 0);
      return most === 0
        ? { base: 0, task: 0 }
        : { base: (table().base?.rows ?? 0) / most, task: (table().task?.rows ?? 0) / most };
    };
    return (
      <li class="metrics-one">
        <Head path={table().path} change={table().change} words={shape()}>
          <span class="fine">{tableWords(table())}</span>
          <Show when={table().head.length > 0}>
            <button
              type="button"
              class="btn small"
              aria-expanded={rowsOf()[table().path] === true}
              onClick={() => setRowsOf((all) => ({ ...all, [table().path]: !all[table().path] }))}
            >
              {rowsOf()[table().path] ? 'Hide the first rows' : 'Show the first rows'}
            </button>
          </Show>
          <Handed made={tableForAgent(table())} />
        </Head>
        <Asked path={table().path} />
        <ul class="metrics-cards" aria-label={`What the columns of ${table().path} hold`}>
          <Show when={table().task}>
            {(now) => (
              <li class="metrics-card" aria-label="Rows">
                <div class="metrics-card-head">
                  <span class="checks-kicker">Rows</span>
                </div>
                <div class="metrics-big">
                  <strong>{now().rows.toLocaleString('en-US')}</strong>
                  <Show when={table().base}>
                    {(was) => (
                      <span class="fine">
                        {now().rows === was().rows
                          ? 'as many as in the base'
                          : `${deltaWords(was().rows, now().rows)} from ${was().rows.toLocaleString('en-US')}`}
                      </span>
                    )}
                  </Show>
                </div>
                <Show when={table().base}>
                  <div
                    class="perf-bars metrics-bars"
                    role="img"
                    aria-label={`Base ${table().base!.rows} rows, task ${now().rows} rows`}
                  >
                    <span class="fine">Base</span>
                    <span class="perf-bar">
                      <span class="base" style={{ width: `${rowShares().base * 100}%` }} />
                      <span class="mono fine">{table().base!.rows.toLocaleString('en-US')}</span>
                    </span>
                    <span class="fine">Task</span>
                    <span class="perf-bar">
                      <span class="task" style={{ width: `${rowShares().task * 100}%` }} />
                      <span class="mono">{now().rows.toLocaleString('en-US')}</span>
                    </span>
                  </div>
                </Show>
              </li>
            )}
          </Show>
          <Show when={changed().length > 0}>
            <li class="metrics-card metrics-shape" aria-label="The shape changed">
              <span class="checks-kicker">The shape changed</span>
              <dl>
                <For each={changed()}>
                  {(one) => (
                    <>
                      <dt>
                        <span class="mono">{one.column.name}</span>
                        <span class="tag" data-verdict="worse">
                          {one.how}
                        </span>
                      </dt>
                      <dd class="fine">
                        was {one.column.base?.numbers ? 'numbers: ' : ''}
                        {statsWords(one.column.base)}
                        {one.column.task ? `; now ${statsWords(one.column.task)}` : ''}
                      </dd>
                    </>
                  )}
                </For>
              </dl>
              <div class="metrics-card-out">
                <button type="button" class="btn tiny" onClick={() => openFile(table().path)}>
                  Open the file
                </button>
                <button type="button" class="btn tiny" onClick={() => lookAt(table().path, tableForAgent(table()))}>
                  Ask agent to look
                </button>
              </div>
            </li>
          </Show>
          <For each={differ()}>{(column) => <ColumnCard column={column} table={table()} />}</For>
        </ul>
        <Show when={same().length > 0}>
          <p class="fine">
            {same().length === 1 ? 'Its other column holds' : `Its other ${same().length} columns hold`} what{' '}
            {same().length === 1 ? 'it' : 'they'} held:{' '}
            <span class="mono">
              {same()
                .map((one) => one.name)
                .join(', ')}
            </span>
          </p>
        </Show>
        <Show when={rowsOf()[table().path] && table().head.length > 0}>
          <div class="api-run-wrap" tabindex="0" role="group" aria-label={`The first rows of ${table().path}`}>
            <table class="api-run metrics-head-rows">
              <caption class="sr-only">The first rows of {table().path}</caption>
              <thead>
                <tr>
                  <For each={table().names}>{(name) => <th scope="col">{name}</th>}</For>
                </tr>
              </thead>
              <tbody>
                <For each={table().head}>
                  {(cells) => (
                    <tr>
                      <For each={cells}>{(cell) => <td class="mono">{cell}</td>}</For>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </li>
    );
  };

  const runsSaid = (state: MetricsState) => {
    const said = SIDES.map((side) => {
      const run = state.run[side];
      return run ? `${side} ${clock(run.at)}` : null;
    }).filter(Boolean);
    if (said.length === 0) return 'not run from here yet';
    const ends = SIDES.map((side) => state.run[side]?.exit).filter((exit) => exit !== undefined);
    const well = ends.every((exit) => exit === 0);
    return `${said.join(', ')}, ${well ? (ends.length > 1 ? 'both ended well' : 'ended well') : 'see below how it ended'}`;
  };

  return (
    <div class="api metrics">
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={found() && metricsTrouble(found()!).length > 0}>
        <p class="perf-trouble metrics-trouble" role="status">
          <span class="check-mark bad" aria-hidden="true">
            !
          </span>
          <span class="grow">
            <For each={metricsTrouble(found()!)}>
              {(one, at) => (
                <>
                  {at() === 0 ? '' : at() === metricsTrouble(found()!).length - 1 ? ', and ' : ', '}
                  <span class="mono">{one.what}</span> <span class="metrics-bad">{one.how}</span>
                </>
              )}
            </For>
            .
          </span>
          <span class="fine">
            {metricsTrouble(found()!).length} {metricsTrouble(found()!).length === 1 ? 'thing' : 'things'} to look at
          </span>
        </p>
      </Show>
      <Show when={found()} fallback={<p class="bottom-note">Reading the numbers of this project</p>}>
        {(state) => (
          <div class="api-one">
            <section class="metrics-part metrics-command-part" aria-label="The command that writes the numbers">
              <div class="metrics-bar">
                <span class="fine">Numbers written by</span>
                <Show when={state().run.command} fallback={<span class="fine">no command yet</span>}>
                  {(command) => <code class="mono api-name">{command()}</code>}
                </Show>
                <button
                  type="button"
                  class="btn tiny ghost"
                  aria-expanded={changing() || state().run.command === null}
                  onClick={() => setChanging(!changing())}
                >
                  Change
                </button>
                <span class="fine">· {runsSaid(state())}</span>
                <span class="grow" />
                <For each={SIDES}>
                  {(side) => (
                    <Show
                      when={runs()[side]?.running}
                      fallback={
                        <button
                          type="button"
                          class="btn small"
                          disabled={
                            busy() !== null ||
                            state().run.command === null ||
                            (side === 'base' && state().run.commit === null)
                          }
                          onClick={() => void start(side)}
                        >
                          {busy() === side ? 'Starting' : `Run on ${sideWord[side]}`}
                        </button>
                      }
                    >
                      <button type="button" class="btn small" onClick={() => void stop(side)}>
                        Stop {sideWord[side]}
                      </button>
                    </Show>
                  )}
                </For>
              </div>
              <Show when={changing() || state().run.command === null}>
                <form
                  class="metrics-command"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void keep(draft() ?? state().run.own);
                  }}
                >
                  <label class="sr-only" for={`metrics-command-${taskId}`}>
                    The command that writes the numbers
                  </label>
                  <input
                    id={`metrics-command-${taskId}`}
                    class="field mono"
                    type="text"
                    placeholder={state().run.found?.command ?? 'python eval.py'}
                    spellcheck={false}
                    value={draft() ?? state().run.own}
                    onInput={(event) => setDraft(event.currentTarget.value)}
                  />
                  <button
                    type="submit"
                    class="btn small ghost"
                    disabled={(draft() ?? state().run.own).trim() === state().run.own}
                  >
                    Keep
                  </button>
                </form>
              </Show>
              <p class="fine metrics-says">
                {commandWords(state().run)}{' '}
                <Show when={state().run.command}>
                  {(command) => (
                    <>
                      It runs <code class="mono api-name">{command()}</code> when you press a button, in a terminal of
                      the task: in the folder of the task, or in a copy of the project as it was where this branch left
                      its base
                      <Show when={state().run.commit}>
                        {(commit) => (
                          <>
                            {' '}
                            (<code class="mono api-name">{commit()}</code>)
                          </>
                        )}
                      </Show>
                      , kept outside the project.
                    </>
                  )}
                </Show>{' '}
                {beforeWords(state())}
              </p>
              <For each={[...SIDES].reverse()}>
                {(side) => (
                  <Show when={state().run[side] ?? runs()[side]}>
                    <details
                      class="perf-run metrics-run"
                      open={runs()[side]?.running || (runs()[side]?.exit ?? state().run[side]?.exit ?? 0) !== 0}
                    >
                      <summary>
                        <span>
                          On {sideWord[side]}
                          <Show when={!runs()[side]?.running && runSaid(state().run[side], clock)}>
                            {(words) => <>: {words()}</>}
                          </Show>
                        </span>
                        <Show when={runWords(runs()[side] ?? null)}>
                          {(words) => (
                            <span class="tag" data-tone={words().tone === 'bad' ? 'failed' : words().tone}>
                              {words().text}
                            </span>
                          )}
                        </Show>
                      </summary>
                      <Show when={state().run[side]}>{(ran) => <p class="mono api-url">$ {ran().command}</p>}</Show>
                      <Show
                        when={runs()[side]?.output}
                        fallback={
                          <p class="soft">
                            {runs()[side]?.running ? 'It has printed nothing yet.' : 'What it printed is not kept.'}
                          </p>
                        }
                      >
                        <pre
                          class="api-body mono"
                          tabindex="0"
                          aria-label={`What the command printed on ${sideWord[side]}`}
                        >
                          {runs()[side]!.output}
                        </pre>
                      </Show>
                    </details>
                  </Show>
                )}
              </For>
            </section>
            <section class="metrics-part" aria-label="Metrics">
              <Show
                when={state().metrics.length > 0}
                fallback={
                  <p class="soft">
                    No file of metrics was found: JSON or YAML whose name or place says it holds results (
                    <code class="mono api-name">metrics.json</code>, <code class="mono api-name">results/</code>,{' '}
                    <code class="mono api-name">eval/</code>), or what a <code class="mono api-name">dvc.yaml</code>{' '}
                    lists as metrics.
                  </p>
                }
              >
                <ul class="metrics-list">
                  <For each={state().metrics}>{(file) => <Metrics file={file} />}</For>
                </ul>
              </Show>
            </section>
            <section class="metrics-part" aria-label="Tables">
              <Show
                when={state().tables.length > 0}
                fallback={
                  <p class="soft">
                    The task wrote or changed no table: a <code class="mono api-name">.csv</code>,{' '}
                    <code class="mono api-name">.tsv</code> or <code class="mono api-name">.jsonl</code> file.
                  </p>
                }
              >
                <ul class="metrics-list">
                  <For each={state().tables}>{(table) => <Table table={table} />}</For>
                </ul>
              </Show>
            </section>
            <p class="fine">
              Green is better and red is worse, when a name says which way is good: accuracy up; loss, error and time
              down. Otherwise grey: changed.
            </p>
          </div>
        )}
      </Show>
    </div>
  );
}
