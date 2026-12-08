import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { core } from '../core/client';
import { createKept } from '../core/kept';
import {
  deltaWords,
  fileChangeWord,
  metricsForAgent,
  numberWords,
  readMetrics,
  sameWords,
  shapeWords,
  statsWords,
  tableForAgent,
  verdictWord,
  type MetricFile,
  type MetricsState,
  type TableFile,
} from '../core/metrics';
import { addShown } from '../core/previewState';
import { SETTLE } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The Preview of the numbers and the tables a task changes. Work on data and
 * on models is judged by numbers, and the numbers lie in files: each file of
 * metrics is shown with what it held where the branch left its base and what
 * it holds now, and each table the task wrote with its shape, what its columns
 * hold on both sides, and its first rows.
 *
 * Nothing is run by looking, and nothing can be: the files are read as they
 * are. A number is called better or worse only when its name says which way
 * is good.
 */
export function MetricsView(props: { taskId: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [found, setFound] = createKept<MetricsState | null>(`task:${taskId}:metrics.state`, null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [handed, setHanded] = createSignal<string | null>(null);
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

  onMount(() => {
    void load();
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
    });
  });

  const show = (made: { title: string; text: string }) => {
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

  const Handed = (row: { made: { title: string; text: string } }) => (
    <div class="api-send">
      <button type="button" class="btn small" onClick={() => show(row.made)}>
        Show it to the agent
      </button>
      <Show when={handed() === row.made.title}>
        <span class="fine">It goes along with your next message.</span>
      </Show>
    </div>
  );

  const Head = (row: { path: string; change: MetricFile['change']; words: string }) => (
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
  );

  const Metrics = (row: { file: MetricFile }) => {
    const file = () => row.file;
    return (
      <li class="metrics-one">
        <Head path={file().path} change={file().change} words="" />
        <Show when={file().rows.length > 0}>
          <div class="api-run-wrap">
            <table class="api-run metrics-table">
              <caption class="sr-only">The numbers of {file().path}, in the base and in the task</caption>
              <thead>
                <tr>
                  <th scope="col">Number</th>
                  <th scope="col">Base</th>
                  <th scope="col">Task</th>
                  <th scope="col">Change</th>
                </tr>
              </thead>
              <tbody>
                <For each={file().rows}>
                  {(line) => (
                    <tr>
                      <th scope="row" class="mono">
                        {line.name}
                      </th>
                      <td class="mono">{line.base === null ? '' : numberWords(line.base)}</td>
                      <td class="mono">{line.task === null ? '' : numberWords(line.task)}</td>
                      <td data-tone={line.verdict ?? undefined}>
                        <span class="mono">{deltaWords(line.base, line.task)}</span>
                        <Show when={line.verdict === 'better' || line.verdict === 'worse'}>
                          {' '}
                          {verdictWord[line.verdict!]}
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
        <Show when={sameWords(file())}>{(words) => <p class="fine">{words()}</p>}</Show>
        <Show when={file().rows.length > 0}>
          <Handed made={metricsForAgent(file())} />
        </Show>
      </li>
    );
  };

  const Table = (row: { table: TableFile }) => {
    const table = () => row.table;
    const shape = () =>
      [table().base && `${shapeWords(table().base!)} in the base`, table().task && `${shapeWords(table().task!)} now`]
        .filter(Boolean)
        .join(', ');
    return (
      <li class="metrics-one">
        <Head path={table().path} change={table().change} words={shape()} />
        <div class="api-run-wrap">
          <table class="api-run metrics-columns">
            <caption class="sr-only">What the columns of {table().path} hold, in the base and in the task</caption>
            <thead>
              <tr>
                <th scope="col">Column</th>
                <th scope="col">Base</th>
                <th scope="col">Task</th>
              </tr>
            </thead>
            <tbody>
              <For each={table().columns}>
                {(column) => (
                  <tr data-change={column.change ?? undefined}>
                    <th scope="row">
                      <span class="mono">{column.name}</span>
                      <Show when={column.change === 'added' || column.change === 'removed'}>
                        {' '}
                        <span class="tag" classList={{ good: column.change === 'added' }}>
                          {column.change === 'added' ? 'new' : 'gone'}
                        </span>
                      </Show>
                    </th>
                    <td>{statsWords(column.base)}</td>
                    <td>{statsWords(column.task)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <Show when={table().head.length > 0}>
          <details class="metrics-rows">
            <summary>
              Its first {table().head.length === 1 ? 'row' : `${table().head.length} rows`}, as the task left them
            </summary>
            <div class="api-run-wrap" tabindex="0" role="group" aria-label={`The first rows of ${table().path}`}>
              <table class="api-run metrics-head">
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
          </details>
        </Show>
        <Handed made={tableForAgent(table())} />
      </li>
    );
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
      <Show when={found()} fallback={<p class="bottom-note">Reading the numbers of this project</p>}>
        {(state) => (
          <div class="api-one">
            <p class="fine metrics-says">
              <Show
                when={state().note}
                fallback="What the files hold where this branch left its base, and what they hold now. They are read as they are: nothing is run, so a number is as fresh as the run that wrote it. A file that is not kept in git has no base to stand beside."
              >
                {state().note}
              </Show>
            </p>
            <section class="metrics-part" aria-label="Metrics">
              <h2 class="api-title">Metrics</h2>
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
                <p class="fine metrics-says">
                  Every number of a file, named by where it stands in it. A number is called better or worse only when
                  its name says which way is good: accuracy up, loss down.
                </p>
                <ul class="metrics-list">
                  <For each={state().metrics}>{(file) => <Metrics file={file} />}</For>
                </ul>
              </Show>
            </section>
            <section class="metrics-part" aria-label="Tables">
              <h2 class="api-title">Tables</h2>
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
          </div>
        )}
      </Show>
    </div>
  );
}
