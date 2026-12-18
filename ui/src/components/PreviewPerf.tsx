import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { core } from '../core/client';
import { runWords, type JobRun } from '../core/jobs';
import { createKept } from '../core/kept';
import {
  barShares,
  benchForAgent,
  benchRatio,
  buildName,
  bytesWords,
  listed,
  perfTrouble,
  placesIn,
  readPerf,
  readPerfRun,
  runFailed,
  runTimes,
  slowerFirst,
  sizeChange,
  sizeForAgent,
  sizeRows,
  timingWords,
  whereWords,
  type PerfBench,
  type PerfBuild,
  type PerfRun,
  type PerfState,
  type Side,
} from '../core/perf';
import { addShown } from '../core/previewState';
import { agentOf, sendPrompt, state as store } from '../core/store';
import { openInEditor, showTerminal } from '../core/work';
import { ago } from './bits';
import { handToAgent } from './handToAgent';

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
/** How many of the last lines a failed build printed stand in its card. */
const LAST_LINES = 12;

/** What the agent is told about a build that failed. */
export function buildFailedPrompt(build: PerfBuild, side: Side, run: JobRun, command: string): string {
  const end = (run.output ?? '').split('\n').slice(-60).join('\n');
  const where = side === 'task' ? 'in the folder of this task' : 'in a copy of the base (where this branch left it)';
  return `${buildName(build).replace(/^the/, 'The')} (\`${command}\`) fails ${where}: it ended with code ${run.exit}. The end of what it printed:\n\n\`\`\`\n${end}\n\`\`\`\n\nFix what it complains about, then say what you changed.`;
}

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
  const [runs, setRuns] = createKept<Record<string, PerfRun>>(`task:${taskId}:perf.runs`, {});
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
      const now = readPerfRun(await core.request('perf.state', { taskId, id, side }));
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
      setRuns((all) => ({
        ...all,
        [name]: { running: true, termId: null, exit: null, output: null, startedAt: null, tookMs: null },
      }));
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

  // ----- the ways out: the code, and the agent -----
  const task = () => store.tasks[taskId];
  const agentName = () => (task() ? agentOf(task()!)?.name : undefined) ?? 'the agent';
  const canAsk = () => ['idle', 'asleep'].includes(task()?.info.state ?? '');
  const [asked, setAsked] = createSignal<string | null>(null);
  /** The builds whose whole output is on show, by side and build. */
  const [whole, setWhole] = createSignal<Record<string, boolean>>({});
  /** The run whose output was last opened again in a terminal of the panel below. */
  const [inTerminal, setInTerminal] = createSignal<string | null>(null);
  /** Opens all that the last run on a side printed in a new terminal of the panel below, and shows it. */
  const openOutput = async (id: string, side: Side) => {
    setProblem(null);
    try {
      const opened = await core.request<{ termId: number }>('perf.output', { taskId, id, side });
      showTerminal(taskId, opened.termId);
      setInTerminal(key(id, side));
    } catch (error) {
      setProblem(said(error));
    }
  };
  /** The button that opens it, for a run that failed. */
  const OutputButton = (row: { id: string; side: Side; what: string }) => (
    <button
      type="button"
      class="btn small"
      aria-label={`Open the output in a terminal: ${sideWord[row.side]}, ${row.what}`}
      title="All it printed, in a new terminal of the panel below"
      onClick={() => void openOutput(row.id, row.side)}
    >
      Open the output in a terminal
    </button>
  );
  const InTerminal = (row: { id: string; side: Side }) => (
    <Show when={inTerminal() === key(row.id, row.side)}>
      <p class="fine" role="status">
        All it printed is in a new terminal of the panel below, with a shell under it.
      </p>
    </Show>
  );
  const openFile = (path: string, line: number, column?: number) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line, column), 0);
  };
  const askFix = async (build: PerfBuild, side: Side) => {
    const run = runs()[key(build.id, side)];
    if (!run) return;
    setProblem(null);
    try {
      await sendPrompt(taskId, buildFailedPrompt(build, side, run, commands()[key(build.id, side)] ?? build.command));
      setAsked(key(build.id, side));
    } catch (error) {
      setProblem(said(error));
    }
  };
  const lookAt = (bench: PerfBench) => {
    handToAgent(taskId, { shown: benchForAgent(bench, found()?.base.commit ?? null) });
    setAsked(`bench:${bench.id}`);
  };
  /** The sides whose last build ended badly: what the sentence at the top names first. */
  const failedBuilds = () =>
    (found()?.builds ?? []).flatMap((build) =>
      SIDES.filter((side) => runFailed(runs()[key(build.id, side)])).map((side) => ({ id: build.id, side })),
    );
  const trouble = () => (found() ? perfTrouble(found()!, failedBuilds()) : []);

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

  /** A line of output with the places in files it names, each opening at its line. */
  const Line = (row: { text: string; folder: string }) => (
    <For each={placesIn(row.text)}>
      {(piece) =>
        piece.path ? (
          <button
            type="button"
            class="link-button mono"
            title={`Open ${row.folder ? `${row.folder}/` : ''}${piece.path} at line ${piece.line}`}
            onClick={() =>
              openFile(row.folder ? `${row.folder}/${piece.path}` : piece.path!, piece.line!, piece.column)
            }
          >
            {piece.text}
          </button>
        ) : (
          piece.text
        )
      }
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
                <span class="perf-run-side">On {sideWord[side]}</span>
                <Show when={runWords(ran())}>
                  {(words) => (
                    <span class="tag" data-tone={words().tone === 'bad' ? 'failed' : words().tone}>
                      {words().text}
                    </span>
                  )}
                </Show>
                <Show when={runTimes(ran(), clock)}>{(times) => <span class="fine">{times()}</span>}</Show>
                <span class="sr-only">What {sideWord[side]} printed</span>
              </summary>
              <Show when={runFailed(ran())}>
                <div class="perf-run-out">
                  <OutputButton id={row.id} side={side} what={row.what} />
                  <InTerminal id={row.id} side={side} />
                </div>
              </Show>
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

  /** One side of a build: how it ended, what it weighs, and for one that failed, the end of what it printed. */
  const BuildSide = (row: { build: PerfBuild; side: Side }) => {
    const name = () => key(row.build.id, row.side);
    const ran = () => runs()[name()];
    const weight = () => row.build[row.side];
    const failed = () => runFailed(ran());
    const lines = () => (ran()?.output ?? '').replace(/\n+$/, '').split('\n');
    const shown = () => (whole()[name()] ? lines() : lines().slice(-LAST_LINES));
    const mark = () => (ran()?.running ? 'busy' : failed() ? 'bad' : weight() || ran()?.exit === 0 ? 'done' : 'open');
    /** How long it ran and, for a side with no weight to say when it was built, when it was started. */
    const said = () =>
      [runTimes(ran(), clock, !weight() || ran()?.running === true || failed()), weightWords()]
        .filter(Boolean)
        .join(' · ');
    const weightWords = () => {
      const at = weight();
      if (!at) return '';
      const where = row.side === 'base' ? ' in the copy' : '';
      return `built ${clock(at.builtAt)}${where} · ${at.files} ${at.files === 1 ? 'file' : 'files'}, ${bytesWords(at.gzip)} packed`;
    };
    return (
      <div class="perf-side" classList={{ failed: failed() }}>
        <div class="perf-side-head">
          <span class={`check-mark ${mark()}`} aria-hidden="true">
            {{ busy: '…', bad: '!', done: '✓', open: '' }[mark()]}
          </span>
          <h4>On {sideWord[row.side]}</h4>
          <Show when={runWords(ran() ?? null)}>
            {(words) => (
              <span class="tag" data-tone={words().tone === 'bad' ? 'failed' : words().tone}>
                {words().text}
              </span>
            )}
          </Show>
          <Show when={said()}>
            <span class="fine">{said()}</span>
          </Show>
          <span class="grow" />
          <Show when={failed()}>
            <OutputButton id={row.build.id} side={row.side} what={buildName(row.build)} />
          </Show>
          <Show when={ran()?.output && !ran()?.running && !failed()}>
            <button
              type="button"
              class="btn small"
              aria-expanded={whole()[name()] === true}
              onClick={() => setWhole((all) => ({ ...all, [name()]: !all[name()] }))}
            >
              {whole()[name()] ? 'Hide what it printed' : 'Show what it printed'}
            </button>
          </Show>
          <Show
            when={ran()?.running}
            fallback={
              <button
                type="button"
                class="btn small"
                aria-label={`Build ${sideWord[row.side]}${ran() || weight() ? ' again' : ''}: ${buildName(row.build)}`}
                disabled={busy() !== null || (row.side === 'base' && found()?.base.commit === null)}
                onClick={() => void start(row.build.id, row.side)}
              >
                {busy() === name() ? 'Starting' : ran() || weight() ? 'Build again' : `Build ${sideWord[row.side]}`}
              </button>
            }
          >
            <button
              type="button"
              class="btn small"
              aria-label={`Stop ${sideWord[row.side]}: ${buildName(row.build)}`}
              onClick={() => void stop(row.build.id, row.side)}
            >
              Stop
            </button>
          </Show>
          <Show when={failed()}>
            <button
              type="button"
              class="btn small primary"
              disabled={!canAsk()}
              title={
                canAsk()
                  ? `${agentName()}, the agent of this task, gets what it printed`
                  : `${agentName()} is working. Ask when its turn ends.`
              }
              onClick={() => void askFix(row.build, row.side)}
            >
              Ask agent to fix
            </button>
          </Show>
        </div>
        <Show when={asked() === name()}>
          <p class="fine" role="status">
            Asked. What it printed went along; the conversation shows the answer.
          </p>
        </Show>
        <InTerminal id={row.build.id} side={row.side} />
        <Show when={ran()?.output && (failed() || whole()[name()] || ran()?.running)}>
          <div class="perf-printed">
            <div class="perf-printed-head">
              <h5 class="checks-kicker">
                {ran()?.running
                  ? 'What it printed so far'
                  : whole()[name()]
                    ? `What ${sideWord[row.side]} printed`
                    : `The last ${shown().length} lines it printed`}
              </h5>
              <span class="fine">{failed() ? 'All of it opens in a terminal' : `${lines().length} lines kept`}</span>
            </div>
            <pre
              class="check-output mono"
              tabindex="0"
              aria-label={`What ${sideWord[row.side]} printed: ${buildName(row.build)}`}
            >
              <For each={shown()}>
                {(text) => (
                  <>
                    <Line text={text} folder={row.side === 'task' ? row.build.folder : ''} />
                    {'\n'}
                  </>
                )}
              </For>
            </pre>
          </div>
        </Show>
      </div>
    );
  };

  const Build = (row: { build: PerfBuild }) => {
    const build = () => row.build;
    const draft = () => outDraft()[build().id] ?? build().named;
    const [changing, setChanging] = createSignal(false);
    const ranAny = () => SIDES.some((side) => runs()[key(build().id, side)] || build()[side]);
    return (
      <section class="perf-one" aria-label={`The size of ${buildName(build())}`}>
        <div class="perf-head">
          <h3>Size of the build</h3>
          <span class="mono fine">{build().command}</span>
          <span class="fine">
            {whereWords(build().folder)}, writes{' '}
            {build().out ? <code class="mono api-name">{build().out}</code> : 'a folder that was not found yet'}
          </span>
          <button
            type="button"
            class="btn tiny ghost"
            aria-expanded={changing()}
            onClick={() => setChanging(!changing())}
          >
            Change
          </button>
          <span class="grow" />
          <Show when={!build().task || !build().base}>
            <span class="fine">Weighed once both sides build</span>
          </Show>
        </div>
        <Show when={changing()}>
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
        </Show>
        <Show
          when={ranAny()}
          fallback={
            <div class="perf-card perf-none">
              <p class="fine">
                Nothing was built yet. Build the task to weigh what it makes, and the base to see what there was before.
              </p>
              <span class="grow" />
              <Sides id={build().id} verb="Build" what={buildName(build())} />
            </div>
          }
        >
          <div class="perf-card" classList={{ failed: failedBuilds().some((one) => one.id === build().id) }}>
            <For each={PRINTED}>{(side) => <BuildSide build={build()} side={side} />}</For>
          </div>
        </Show>
        <Show when={build().task || build().base}>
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
    const ranAt = () => Math.max(bench().taskAt ?? 0, bench().baseAt ?? 0);
    return (
      <section class="perf-one" aria-label={`The benchmark ${bench().command}`}>
        <div class="perf-head">
          <h3>Benchmarks</h3>
          <span class="mono fine">{bench().command}</span>
          <span class="fine">{whereWords(bench().folder)}</span>
          <span class="grow" />
          <Show when={ranAt() > 0}>
            <span class="fine">
              ran on {bench().taskAt && bench().baseAt ? 'both' : bench().taskAt ? 'the task' : 'the base'}{' '}
              {ago(ranAt())}
            </span>
          </Show>
          <button
            type="button"
            class="btn small ghost"
            disabled={bench().rows.length === 0}
            onClick={() => show(benchForAgent(bench(), found()?.base.commit ?? null))}
          >
            Show it to the agent
          </button>
          <Sides id={bench().id} verb="Run" what={bench().command} />
        </div>
        <Show when={handed() === benchForAgent(bench(), found()?.base.commit ?? null).title}>
          <span class="fine">It goes along with your next message.</span>
        </Show>
        <Show
          when={bench().rows.length > 0}
          fallback={
            <p class="fine">
              No numbers yet. Run it on the task and on the base; what it prints is read for the lines of Go, cargo
              bench, Criterion, benchmark.js, Vitest and hyperfine.
            </p>
          }
        >
          <div class="perf-card">
            <table class="perf-bench">
              <caption class="sr-only">The results of {bench().command} in the base and in the task</caption>
              <thead>
                <tr>
                  <th scope="col">Benchmark</th>
                  <th scope="col">
                    Base and task <span>· each row to its own scale</span>
                  </th>
                  <th scope="col">Change</th>
                </tr>
              </thead>
              <tbody>
                <For each={slowerFirst(bench().rows)}>
                  {(line) => {
                    const said = () => benchRatio(line);
                    const share = () => barShares(line);
                    const value = (side: Side) =>
                      line[side] === null ? 'not run' : timingWords(line[side]!, line.unit);
                    return (
                      <tr classList={{ slower: line.verdict === 'slower' }}>
                        <th scope="row" class="mono perf-name">
                          {line.name}
                        </th>
                        <td>
                          <div class="perf-bars" role="img" aria-label={`Base ${value('base')}, task ${value('task')}`}>
                            <span class="fine">Base</span>
                            <span class="perf-bar">
                              <span class="base" style={{ width: `${share().base * 100}%` }} />
                              <span class="mono fine">{value('base')}</span>
                            </span>
                            <span class="fine">Task</span>
                            <span class="perf-bar">
                              <span class="task" data-tone={said().tone} style={{ width: `${share().task * 100}%` }} />
                              <span class="mono" data-tone={said().tone}>
                                {value('task')}
                              </span>
                            </span>
                          </div>
                        </td>
                        <td class="perf-change" data-tone={said().tone}>
                          <strong>{said().big}</strong>
                          <span class="fine">{said().small}</span>
                          <Show when={line.verdict === 'slower'}>
                            <button type="button" class="btn tiny" onClick={() => lookAt(bench())}>
                              Ask agent to look
                            </button>
                          </Show>
                        </td>
                      </tr>
                    );
                  }}
                </For>
              </tbody>
            </table>
          </div>
          <Show when={asked() === `bench:${bench().id}`}>
            <p class="fine" role="status">
              The table goes along with your next message. Say what to look at.
            </p>
          </Show>
          <p class="fine">
            <Show when={bench().taskAt}>{(at) => <>The task was run at {clock(at())}. </>}</Show>
            <Show when={bench().baseAt}>{(at) => <>The base was run at {clock(at())}. </>}</Show>
            One run of each: less than a tenth of a difference is not called one, and a computer that is busy with other
            work measures worse.
          </p>
        </Show>
        <Show when={PRINTED.some((side) => runs()[key(bench().id, side)])}>
          <h4 class="checks-kicker">What the last run printed</h4>
          <Printed id={bench().id} what={bench().command} />
        </Show>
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
      <Show when={trouble().length > 0}>
        <p class="perf-trouble" role="status">
          <span class="check-mark bad" aria-hidden="true">
            !
          </span>
          <span>{listed(trouble())}.</span>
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
            <Show when={state().builds.length === 0}>
              <p class="fine">Size of the build: none here, the project has no build script.</p>
            </Show>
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
