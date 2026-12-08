import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { core } from '../core/client';
import { runWords, type JobRun } from '../core/jobs';
import { createKept } from '../core/kept';
import {
  byLevel,
  changeWords,
  exampleForAgent,
  levelWord,
  readPackage,
  readWords,
  surfaceForAgent,
  type Example,
  type PackageState,
} from '../core/package';
import { addShown } from '../core/previewState';
import { SETTLE } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The Preview of a package: a library or a command-line tool, whose users are
 * other people's code and other people's shells.
 *
 * It shows what the task changed in what the code hands out to the code that
 * uses it, read from the files before and after, with what breaks its users
 * first; and the blocks of commands of the README, each to be run in a
 * terminal of the task as a reader would run it. Reading runs nothing. An
 * example that reaches outside the project has to be asked for twice.
 */
export function PackageView(props: { taskId: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [found, setFound] = createKept<PackageState | null>(`task:${taskId}:package.state`, null);
  /** The last run of each example that was looked at. */
  const [runs, setRuns] = createKept<Record<string, JobRun>>(`task:${taskId}:package.runs`, {});
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [handed, setHanded] = createSignal<string | null>(null);
  /** The example that was asked for once and reaches outside the project: the next press runs it. */
  const [asked, setAsked] = createSignal<string | null>(null);
  let gone = false;

  // One reading at a time; one asked for meanwhile follows it.
  let reading = false;
  let again = false;
  const load = async () => {
    if (reading) {
      again = true;
      return null;
    }
    reading = true;
    try {
      const state = readPackage(await core.request('package.get', { taskId }));
      if (!gone) {
        setFound(state);
        setProblem(null);
      }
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

  /** Asks how an example stands, and keeps asking while it runs. One timer for each. */
  const watching = new Map<string, ReturnType<typeof setTimeout>>();
  /** The runs the user stopped: of one that was stopped the core keeps nothing, so what it had printed stays from here. */
  const stopping = new Map<string, JobRun>();
  const watch = async (id: string) => {
    clearTimeout(watching.get(id));
    try {
      let now = await core.request<JobRun>('package.state', { taskId, id });
      if (gone) return;
      const stopped = stopping.get(id);
      if (stopped && now.running) stopping.set(id, now);
      if (stopped && !now.running) {
        stopping.delete(id);
        if (now.exit === null) now = { ...stopped, running: false, termId: null, exit: null, stopped: true };
      }
      const whole = now;
      if (whole.running || whole.exit !== null || whole.stopped) setRuns((all) => ({ ...all, [id]: whole }));
      if (now.running) {
        watching.set(
          id,
          setTimeout(() => void watch(id), stopped ? 200 : 700),
        );
      }
    } catch {
      // The task may be gone; the next look says so.
    }
  };

  onMount(() => {
    // An example may have been started before this view was opened, and be running still: asked once.
    void load().then((state) => state?.examples.forEach((one) => void watch(one.id)));
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      // What the code hands out and what the README says are files of the task.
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

  const start = async (example: Example) => {
    if (busy()) return;
    // One that reaches outside the project is only asked about the first time.
    if (example.danger && asked() !== example.id) {
      setAsked(example.id);
      return;
    }
    setAsked(null);
    setBusy(example.id);
    setProblem(null);
    setHanded(null);
    stopping.delete(example.id);
    try {
      await core.request('package.run', { taskId, id: example.id, sure: example.danger !== null });
      await watch(example.id);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const stop = async (example: Example) => {
    const before = runs()[example.id];
    if (before) stopping.set(example.id, before);
    try {
      await core.request('package.stop', { taskId, id: example.id });
      await watch(example.id);
    } catch (error) {
      setProblem(said(error));
    }
  };

  const show = (made: { title: string; text: string }) => {
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

  /** The first line of an example: what it is called on its buttons. */
  const first = (example: Example) => example.script.split('\n')[0] ?? '';

  const ExampleRow = (row: { example: Example; readme: string | null }) => {
    const example = () => row.example;
    const run = (): JobRun | null => runs()[example().id] ?? null;
    return (
      <li class="package-example">
        <div class="db-file">
          <Show when={example().heading}>
            <span class="fine">{example().heading}</span>
          </Show>
          <Show when={example().new}>
            <span class="tag accent">written by this task</span>
          </Show>
          <span class="grow" />
          <Show
            when={run()?.running}
            fallback={
              <button
                type="button"
                class="btn small"
                classList={{ danger: asked() === example().id }}
                aria-label={`${asked() === example().id ? 'Run it all the same' : 'Run'}: ${first(example())}`}
                disabled={busy() !== null}
                onClick={() => void start(example())}
              >
                {busy() === example().id ? 'Starting' : asked() === example().id ? 'Run it all the same' : 'Run'}
              </button>
            }
          >
            <button
              type="button"
              class="btn small"
              aria-label={`Stop: ${first(example())}`}
              onClick={() => void stop(example())}
            >
              Stop
            </button>
          </Show>
        </div>
        <pre
          class="api-body mono package-script"
          tabindex="0"
          aria-label={`The commands of the example ${first(example())}`}
        >
          {example().script}
        </pre>
        <Show when={example().danger}>
          <p class="fine" classList={{ bad: asked() === example().id }}>
            {example().danger} It runs only when you ask for it twice.
          </p>
        </Show>
        <Show when={run()}>
          {(ran) => (
            <section class="api-answer" aria-label={`The run of ${first(example())}`}>
              <div class="api-answer-head">
                <Show when={runWords(ran())}>
                  {(words) => (
                    <span class="tag" data-tone={words().tone === 'bad' ? 'failed' : words().tone}>
                      {words().text}
                    </span>
                  )}
                </Show>
                <span class="grow" />
                <Show when={handed() === exampleForAgent(example(), row.readme, ran()).title}>
                  <span class="fine">It goes along with your next message.</span>
                </Show>
                <button
                  type="button"
                  class="btn small"
                  disabled={ran().running}
                  onClick={() => show(exampleForAgent(example(), row.readme, ran()))}
                >
                  Show it to the agent
                </button>
              </div>
              <Show
                when={ran().output}
                fallback={<p class="soft">It has printed nothing{ran().running ? ' yet' : ''}.</p>}
              >
                <pre class="api-body mono" tabindex="0" aria-label={`What ${first(example())} printed`}>
                  {ran().output}
                </pre>
              </Show>
            </section>
          )}
        </Show>
      </li>
    );
  };

  return (
    <div class="api package">
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={found()} fallback={<p class="bottom-note">Reading what this project hands out</p>}>
        {(state) => (
          <div class="api-one">
            <section class="package-part" aria-label="What the task changes in what the code hands out">
              <h2 class="api-title">What the code hands out</h2>
              <p class="fine package-says">
                <Show
                  when={state().note}
                  fallback={
                    <>
                      What each file the task touched hands out to the code that uses it, where the branch left its base
                      and now: an <code class="mono api-name">export</code>, a <code class="mono api-name">pub</code>, a
                      name without a leading underscore in Python, a capital letter in Go. {readWords(state().files)};
                      tests and examples are left out. It is read by eye, not compiled: what a package hands on through
                      other files is not followed, and neither are types.
                    </>
                  }
                >
                  {state().note}
                </Show>
              </p>
              <Show
                when={state().changes.length > 0}
                fallback={
                  <Show when={!state().note}>
                    <p class="soft">Nothing that is handed out differs from the base.</p>
                  </Show>
                }
              >
                <For each={byLevel(state().changes)}>
                  {(group) => (
                    <section aria-label={levelWord[group.level]}>
                      <h3 class="api-level" data-level={group.level}>
                        {levelWord[group.level]}
                      </h3>
                      <ul class="package-changes">
                        <For each={group.changes}>
                          {(change) => (
                            <li>
                              <div class="db-file">
                                <span class="mono package-name">{change.name}</span>
                                <span class="fine">
                                  {change.kind}, {changeWords(change)}
                                </span>
                                <span class="grow" />
                                <span class="fine mono">{change.path}</span>
                              </div>
                              <Show when={change.change === 'changed'}>
                                <p class="mono package-sign old">{change.before}</p>
                              </Show>
                              <Show when={change.kind !== 're-export' && (change.after ?? change.before)}>
                                {(signature) => (
                                  <p class="mono package-sign" classList={{ old: change.change === 'removed' }}>
                                    {signature()}
                                  </p>
                                )}
                              </Show>
                            </li>
                          )}
                        </For>
                      </ul>
                    </section>
                  )}
                </For>
                <div class="api-send">
                  <button type="button" class="btn small" onClick={() => show(surfaceForAgent(state()))}>
                    Show it to the agent
                  </button>
                  <Show when={handed() === surfaceForAgent(state()).title}>
                    <span class="fine">It goes along with your next message.</span>
                  </Show>
                </div>
              </Show>
            </section>
            <section class="package-part" aria-label="The examples of the README">
              <h2 class="api-title">
                The examples of the README
                <Show when={state().readme}>
                  <span class="fine mono">{state().readme}</span>
                </Show>
              </h2>
              <Show
                when={state().examples.length > 0}
                fallback={
                  <p class="soft">
                    <Show when={state().readme} fallback="This project has no README.md at its top.">
                      The README has no block of commands: an example is a block written for a shell (
                      <code class="mono api-name">sh</code>, <code class="mono api-name">bash</code>,{' '}
                      <code class="mono api-name">console</code>), or one whose commands stand behind a{' '}
                      <code class="mono api-name">$</code>.
                    </Show>
                  </p>
                }
              >
                <p class="fine package-says">
                  The blocks of commands a reader would paste into a shell. Each runs when you press it, in a terminal
                  of the task, at the top of the project, on the files as the task left them. Where a block shows what a
                  command prints, only the lines behind a <code class="mono api-name">$</code> are run.
                </p>
                <ul class="package-examples">
                  <For each={state().examples}>
                    {(example) => <ExampleRow example={example} readme={state().readme} />}
                  </For>
                </ul>
              </Show>
            </section>
          </div>
        )}
      </Show>
    </div>
  );
}
