import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { core } from '../core/client';
import { runWords, type JobRun } from '../core/jobs';
import { createKept } from '../core/kept';
import {
  benchChange,
  benchForAgent,
  buildName,
  bytesWords,
  readPerf,
  sizeChange,
  sizeForAgent,
  sizeRows,
  timingWords,
  whereWords,
  type PerfBench,
  type PerfBuild,
  type PerfState,
  type Side,
} from '../core/perf';
import { addShown } from '../core/previewState';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
const two = (n: number) => String(n).padStart(2, '0');
const clock = (at: number) => {
  const date = new Date(at);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
};

/** What a side is called on its button and in a sentence. */
const sideWord: Record<Side, string> = { task: 'the task', base: 'the base' };
const SIDES: Side[] = ['base', 'task'];
/** What each side printed is shown the other way round: the task's first. */
const PRINTED: Side[] = ['task', 'base'];

/**
 * The Preview of how much a task's build weighs and how fast its benchmarks
 * run, beside the same for the commit the task's branch left its base at.
 *
 * Nothing is measured by looking. Each side is built or run when its button is
 * pressed, in a terminal of the task, and what it printed stays on show. The
 * base is a copy of the project as it was at the fork point, which the core
 * keeps outside the project; the same command runs there.
 */
export function PerfView(props: { taskId: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [found, setFound] = createKept<PerfState | null>(`task:${taskId}:perf.state`, null);
  /** The last run of each thing on each side that was looked at, and the command it was started with. */
  const [runs, setRuns] = createKept<Record<string, JobRun>>(`task:${taskId}:perf.runs`, {});
  const [commands, setCommands] = createKept<Record<string, string>>(`task:${taskId}:perf.commands`, {});
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [handed, setHanded] = createSignal<string | null>(null);
  /** The command and the folder as they are being typed, until they are kept. */
  const [ownDraft, setOwnDraft] = createSignal<string | null>(null);
  const [outDraft, setOutDraft] = createSignal<Record<string, string>>({});
  let gone = false;

  const key = (id: string, side: Side) => `${side}:${id}`;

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
      const state = readPerf(await core.request('perf.get', { taskId }));
      if (!gone) setFound(state);
      return state;
    } catch (error) {
      if (!gone) setProblem(said(error));
      return null;
    } finally {
      reading = false;
      if (again && !gone) {
        again = false;
        void load();
      }
    }
  };

  /** Asks how a run stands, and keeps asking while it runs. One timer for each. */
  const watching = new Map<string, ReturnType<typeof setTimeout>>();
  const watch = async (id: string, side: Side) => {
    const name = key(id, side);
    clearTimeout(watching.get(name));
    try {
      const now = await core.request<JobRun>('perf.state', { taskId, id, side });
      if (gone) return;
      const before = runs()[name];
      // One that never ran has nothing to keep.
      if (now.running || now.exit !== null) setRuns((all) => ({ ...all, [name]: now }));
      if (now.running) {
        watching.set(
          name,
          setTimeout(() => void watch(id, side), 700),
        );
      } else if (before?.running) {
        // It has just ended: what it built or measured is read anew.
        void load();
      }
    } catch {
      // The task may be gone; the next look says so.
    }
  };

  onMount(() => {
    void load().then((state) => {
      // Something may have been started before this view was opened, and be running still: asked once.
      for (const one of [...(state?.builds ?? []), ...(state?.benches ?? [])]) {
        for (const side of SIDES) void watch(one.id, side);
      }
    });
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
    });
    onCleanup(() => {
      gone = true;
      stop();
      for (const timer of watching.values()) clearTimeout(timer);
    });
  });

  const start = async (id: string, side: Side) => {
    const name = key(id, side);
    if (busy()) return;
    setBusy(name);
    setProblem(null);
    setHanded(null);
    try {
      const started = await core.request<{ command: string }>('perf.run', { taskId, id, side });
      setCommands((all) => ({ ...all, [name]: started.command }));
      setRuns((all) => ({ ...all, [name]: { running: true, termId: null, exit: null, output: null } }));
      await watch(id, side);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const stop = async (id: string, side: Side) => {
    try {
      await core.request('perf.stop', { taskId, id, side });
      await watch(id, side);
    } catch (error) {
      setProblem(said(error));
    }
  };

  const keep = async (what: Record<string, string>) => {
    setProblem(null);
    try {
      await core.request('perf.set', { taskId, ...what });
      await load();
    } catch (error) {
      setProblem(said(error));
    }
  };

  const show = (made: { title: string; text: string }) => {
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

  /** The two buttons of something that is measured: one for each side, each becoming Stop while it runs. */
  const Sides = (row: { id: string; verb: string; what: string }) => (
    <For each={SIDES}>
      {(side) => (
        <Show
          when={runs()[key(row.id, side)]?.running}
          fallback={
            <button
              type="button"
              class="btn small"
              aria-label={`${row.verb} ${sideWord[side]}: ${row.what}`}
              disabled={busy() !== null || (side === 'base' && found()?.base.commit === null)}
              onClick={() => void start(row.id, side)}
            >
              {busy() === key(row.id, side) ? 'Starting' : `${row.verb} ${sideWord[side]}`}
            </button>
          }
        >
          <button
            type="button"
            class="btn small"
            aria-label={`Stop ${sideWord[side]}: ${row.what}`}
            onClick={() => void stop(row.id, side)}
          >
            Stop {sideWord[side]}
          </button>
        </Show>
      )}
    </For>
  );

  /** What each side printed the last time it ran, the one that ran on the task first. */
  const Printed = (row: { id: string; what: string }) => (
    <For each={PRINTED}>
      {(side) => (
        <Show when={runs()[key(row.id, side)]}>
          {(ran) => (
            <details class="perf-run" open={ran().running || (ran().exit !== null && ran().exit !== 0)}>
              <summary>
                <span>What {sideWord[side]} printed</span>
                <Show when={runWords(ran())}>
                  {(words) => (
                    <span class="tag" data-tone={words().tone === 'bad' ? 'failed' : words().tone}>
                      {words().text}
                    </span>
                  )}
                </Show>
              </summary>
              <Show when={commands()[key(row.id, side)]}>{(command) => <p class="mono api-url">$ {command()}</p>}</Show>
              <Show
                when={ran().output}
                fallback={<p class="soft">It has printed nothing{ran().running ? ' yet' : ''}.</p>}
              >
                <pre class="api-body mono" tabindex="0" aria-label={`What ${sideWord[side]} printed: ${row.what}`}>
                  {ran().output}
                </pre>
              </Show>
            </details>
          )}
        </Show>
      )}
    </For>
  );

  const Build = (row: { build: PerfBuild }) => {
    const build = () => row.build;
    const draft = () => outDraft()[build().id] ?? build().named;
    return (
      <section class="perf-one" aria-label={`The size of ${buildName(build())}`}>
        <h3 class="api-level">The size of {buildName(build())}</h3>
        <div class="db-file">
          <span class="mono">{build().command}</span>
          <span class="fine">
            {whereWords(build().folder)}, writes{' '}
            {build().out ? <code class="mono api-name">{build().out}</code> : 'a folder that was not found yet'}
          </span>
          <span class="grow" />
          <Sides id={build().id} verb="Build" what={buildName(build())} />
        </div>
        <Show
          when={build().task || build().base}
          fallback={
            <p class="fine">
              Nothing was built yet. Build the task to weigh what it makes, and the base to see what there was before.
            </p>
          }
        >
          <div class="api-run-wrap">
            <table class="api-run perf-table">
              <caption class="sr-only">What {buildName(build())} weighs packed, in the base and in the task</caption>
              <thead>
                <tr>
                  <th scope="col">Packed with gzip</th>
                  <th scope="col">Base</th>
                  <th scope="col">Task</th>
                  <th scope="col">Change</th>
                </tr>
              </thead>
              <tbody>
                <For each={sizeRows(build())}>
                  {(line) => (
                    <tr classList={{ 'perf-all': line.label === 'All of it' }}>
                      <th scope="row">{line.label}</th>
                      <td class="mono">{line.base === null ? 'not built' : bytesWords(line.base)}</td>
                      <td class="mono">{line.task === null ? 'not built' : bytesWords(line.task)}</td>
                      <td class="mono" data-tone={sizeChange(line.base, line.task).tone}>
                        {line.base !== null && line.task !== null ? sizeChange(line.base, line.task).text : ''}
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
          <p class="fine">
            <Show when={build().task}>
              {(task) => (
                <>
                  The task: {task().files} {task().files === 1 ? 'file' : 'files'}, {bytesWords(task().raw)} as they
                  lie, built at {clock(task().builtAt)}
                  {task().maps > 0 ? `; source maps, ${bytesWords(task().maps)}, are not counted` : ''}.{' '}
                </>
              )}
            </Show>
            <Show when={build().base}>
              {(base) => (
                <>
                  The base: {base().files} {base().files === 1 ? 'file' : 'files'}, {bytesWords(base().raw)} as they
                  lie, built at {clock(base().builtAt)}.
                </>
              )}
            </Show>
            <Show when={build().task?.cut || build().base?.cut}> A build this large is not weighed to its end.</Show>
          </p>
          <Show when={build().changes.length > 0}>
            <h4 class="perf-sub">What differs most</h4>
            <ul class="perf-changes" aria-label={`What differs most in ${buildName(build())}`}>
              <For each={build().changes}>
                {(change) => (
                  <li>
                    <span class="mono perf-name">{change.name}</span>
                    <span class="mono fine">
                      {change.base === null ? '' : bytesWords(change.base)}
                      {change.base !== null && change.task !== null ? ' → ' : ''}
                      {change.task === null ? '' : bytesWords(change.task)}
                    </span>
                    <span class="mono" data-tone={sizeChange(change.base, change.task).tone}>
                      {sizeChange(change.base, change.task).text}
                    </span>
                  </li>
                )}
              </For>
            </ul>
            <p class="fine">
              A * stands for the mark a build puts into the name of a file; files that share a name without it are
              weighed together.
              <Show when={build().more > 0}> {build().more} more differ by less.</Show>
            </p>
          </Show>
        </Show>
        <Printed id={build().id} what={buildName(build())} />
        <form
          class="perf-set"
          onSubmit={(event) => {
            event.preventDefault();
            void keep({ id: build().id, out: draft() });
          }}
        >
          <label class="fine" for={`perf-out-${taskId}-${build().id}`}>
            The folder the build writes, when it is none of the usual ones
          </label>
          <input
            id={`perf-out-${taskId}-${build().id}`}
            class="field mono"
            type="text"
            placeholder={build().out ?? 'dist'}
            spellcheck={false}
            value={draft()}
            onInput={(event) => setOutDraft((all) => ({ ...all, [build().id]: event.currentTarget.value }))}
          />
          <button type="submit" class="btn small ghost" disabled={draft().trim() === build().named}>
            Keep
          </button>
        </form>
        <div class="api-send">
          <button
            type="button"
            class="btn small"
            disabled={build().task === null}
            onClick={() => show(sizeForAgent(build(), found()?.base.commit ?? null))}
          >
            Show it to the agent
          </button>
          <Show when={handed() === sizeForAgent(build(), found()?.base.commit ?? null).title}>
            <span class="fine">It goes along with your next message.</span>
          </Show>
        </div>
      </section>
    );
  };

  const Bench = (row: { bench: PerfBench }) => {
    const bench = () => row.bench;
    return (
      <section class="perf-one" aria-label={`The benchmark ${bench().command}`}>
        <h3 class="api-level">A benchmark</h3>
        <div class="db-file">
          <span class="mono">{bench().command}</span>
          <span class="fine">{whereWords(bench().folder)}</span>
          <span class="grow" />
          <Sides id={bench().id} verb="Run" what={bench().command} />
        </div>
        <Show
          when={bench().rows.length > 0}
          fallback={
            <p class="fine">
              No numbers yet. Run it on the task and on the base; what it prints is read for the lines of Go, cargo
              bench, Criterion, benchmark.js, Vitest and hyperfine.
            </p>
          }
        >
          <div class="api-run-wrap">
            <table class="api-run perf-table">
              <caption class="sr-only">The results of {bench().command} in the base and in the task</caption>
              <thead>
                <tr>
                  <th scope="col">Benchmark</th>
                  <th scope="col">Base</th>
                  <th scope="col">Task</th>
                  <th scope="col">Change</th>
                </tr>
              </thead>
              <tbody>
                <For each={bench().rows}>
                  {(line) => (
                    <tr>
                      <th scope="row" class="mono perf-name">
                        {line.name}
                      </th>
                      <td class="mono">{line.base === null ? '' : timingWords(line.base, line.unit)}</td>
                      <td class="mono">{line.task === null ? '' : timingWords(line.task, line.unit)}</td>
                      <td data-tone={benchChange(line).tone}>{benchChange(line).text}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
          <p class="fine">
            <Show when={bench().taskAt}>{(at) => <>The task was run at {clock(at())}. </>}</Show>
            <Show when={bench().baseAt}>{(at) => <>The base was run at {clock(at())}. </>}</Show>
            One run of each: less than a tenth of a difference is not called one, and a computer that is busy with other
            work measures worse.
          </p>
        </Show>
        <Printed id={bench().id} what={bench().command} />
        <div class="api-send">
          <button
            type="button"
            class="btn small"
            disabled={bench().rows.length === 0}
            onClick={() => show(benchForAgent(bench(), found()?.base.commit ?? null))}
          >
            Show it to the agent
          </button>
          <Show when={handed() === benchForAgent(bench(), found()?.base.commit ?? null).title}>
            <span class="fine">It goes along with your next message.</span>
          </Show>
        </div>
      </section>
    );
  };

  return (
    <div class="api perf">
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={found()} fallback={<p class="bottom-note">Looking for what this project builds and measures</p>}>
        {(state) => (
          <section class="api-one" aria-label="Size and speed">
            <p class="fine perf-says">
              <Show
                when={state().base.commit}
                fallback={<>{state().base.note ?? 'There is no base to measure against.'} </>}
              >
                {(commit) => (
                  <>
                    The base is the commit this branch left its base at, <code class="mono api-name">{commit()}</code>:
                    a copy of the project as it was then, kept outside the project, in which the same command runs.{' '}
                    <Show when={state().base.copied && state().base.copied !== commit()}>
                      The copy that is there is of <code class="mono api-name">{state().base.copied}</code>: it is made
                      anew the next time the base is built or run.{' '}
                    </Show>
                  </>
                )}
              </Show>
              Nothing is measured by looking: each side is built or run when you press its button, in a terminal of the
              task.
            </p>
            <For each={state().builds}>{(build) => <Build build={build} />}</For>
            <For each={state().benches}>{(bench) => <Bench bench={bench} />}</For>
            <form
              class="perf-set"
              onSubmit={(event) => {
                event.preventDefault();
                void keep({ bench: ownDraft() ?? state().own }).then(() => setOwnDraft(null));
              }}
            >
              <label class="fine" for={`perf-own-${taskId}`}>
                A benchmark command of the project's own
              </label>
              <input
                id={`perf-own-${taskId}`}
                class="field mono"
                type="text"
                placeholder="hyperfine 'node build.js'"
                spellcheck={false}
                value={ownDraft() ?? state().own}
                onInput={(event) => setOwnDraft(event.currentTarget.value)}
              />
              <button
                type="submit"
                class="btn small ghost"
                disabled={(ownDraft() ?? state().own).trim() === state().own}
              >
                Keep
              </button>
            </form>
          </section>
        )}
      </Show>
    </div>
  );
}
