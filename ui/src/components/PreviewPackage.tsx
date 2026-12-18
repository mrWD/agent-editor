import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { core } from '../core/client';
import { runWords, type JobRun } from '../core/jobs';
import { createKept } from '../core/kept';
import {
  callName,
  changelogWords,
  changeWords,
  exampleCounts,
  exampleForAgent,
  examplePrompt,
  levelCounts,
  manifestWords,
  nextVersion,
  readPackage,
  readWords,
  releasePrompt,
  surfaceForAgent,
  whereNow,
  type Example,
  type PackageCommand,
  type PackageState,
  type SurfaceChange,
} from '../core/package';
import { addShown } from '../core/previewState';
import { agentOf, sendPrompt, state as store } from '../core/store';
import { openInEditor } from '../core/work';
import { SETTLE } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** What a level of difference is called on its row. */
const levelPill: Record<SurfaceChange['level'], string> = {
  breaking: 'Breaks users',
  careful: 'Worth a look',
  safe: 'New',
};
/** The mark in front of a row: taken away, not what it was, new. */
const changeMark: Record<SurfaceChange['change'], string> = { removed: '−', changed: '~', moved: '~', added: '+' };

/** What each command of the package is called on its button, and said beside it. */
const commandWords: Record<PackageCommand['id'], { label: string; title: string }> = {
  pack: {
    label: 'See what goes in the package',
    title: 'Lists the files that would go into the package, as its users would get them. Nothing is published.',
  },
  try: {
    label: 'Try it in a fresh project',
    title: 'Packs it, installs it into a new project in a temporary folder and loads it there as its users would',
  },
};

/**
 * The Preview of a package: a library or a command-line tool, whose users are
 * other people's code and other people's shells.
 *
 * What users get: what the task changed in what the code hands out, read from
 * the files before and after, what breaks them first, each name one press from
 * its definition. The examples of the README, each run in a terminal of the
 * task as a reader would run it, or all of them one after another. And before
 * it goes out: the version that says what the task does to its users, the
 * changelog, what goes into the package and whether it loads in a project of
 * its own, and the agent asked to raise the version and write the entry.
 * Reading runs nothing. An example that reaches outside the project has to be
 * asked for twice; nothing here ever publishes.
 */
export function PackageView(props: { taskId: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [found, setFound] = createKept<PackageState | null>(`task:${taskId}:package.state`, null);
  /** The last run of each example and command that was looked at. */
  const [runs, setRuns] = createKept<Record<string, JobRun>>(`task:${taskId}:package.runs`, {});
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [handed, setHanded] = createSignal<string | null>(null);
  /** The example that was asked for once and reaches outside the project: the next press runs it. */
  const [asked, setAsked] = createSignal<string | null>(null);
  /** What the agent was asked, by what it was asked about. */
  const [told, setTold] = createSignal<string | null>(null);
  const [runningAll, setRunningAll] = createSignal(false);
  let gone = false;

  const task = () => store.tasks[taskId];
  const agentName = () => (task() ? agentOf(task()!)?.name : undefined) ?? 'the agent';
  const canAsk = () => ['idle', 'asleep'].includes(task()?.info.state ?? '');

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

  /** Asks how an example or a command stands, and keeps asking while it runs. One timer for each. */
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
    void load().then((state) => {
      state?.examples.forEach((one) => void watch(one.id));
      state?.commands.forEach((one) => void watch(one.id));
    });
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

  /** Runs an example or a command of the package. `sure` for an example that reaches outside the project. */
  const run = async (id: string, sure = false) => {
    if (busy()) return;
    setBusy(id);
    setProblem(null);
    setHanded(null);
    stopping.delete(id);
    try {
      await core.request('package.run', { taskId, id, sure });
      await watch(id);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const start = async (example: Example) => {
    // One that reaches outside the project is only asked about the first time.
    if (example.danger && asked() !== example.id) {
      setAsked(example.id);
      return;
    }
    setAsked(null);
    await run(example.id, example.danger !== null);
  };

  /** Every example that needs no second press, one after another, each to its end. */
  const runAll = async () => {
    const state = found();
    if (!state || runningAll()) return;
    setRunningAll(true);
    try {
      for (const example of state.examples.filter((one) => !one.danger)) {
        if (gone) break;
        while (busy() && !gone) await pause(100);
        if (runs()[example.id]?.running) continue;
        await run(example.id);
        while (runs()[example.id]?.running && !gone) await pause(150);
      }
    } finally {
      setRunningAll(false);
    }
  };

  const stop = async (id: string) => {
    const before = runs()[id];
    if (before) stopping.set(id, before);
    try {
      await core.request('package.stop', { taskId, id });
      await watch(id);
    } catch (error) {
      setProblem(said(error));
    }
  };

  const show = (made: { title: string; text: string }) => {
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

  const ask = async (about: string, text: string) => {
    setProblem(null);
    try {
      await sendPrompt(taskId, text);
      setTold(about);
    } catch (error) {
      setProblem(said(error));
    }
  };

  const openFile = (path: string, line = 1) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line), 0);
  };

  /** The first line of an example: what it is called on its buttons. */
  const first = (example: Example) => example.script.split('\n')[0] ?? '';

  /** One difference in what the code hands out: its name one press from its definition, the two signatures. */
  const ChangeRow = (row: { change: SurfaceChange }) => {
    const change = () => row.change;
    const now = () => whereNow(change());
    const where = () => `${now()?.path ?? change().path}:${now()?.line ?? change().line ?? 1}`;
    return (
      <li class="package-change" data-level={change().level}>
        <span class="package-mark" data-level={change().level} aria-hidden="true">
          {changeMark[change().change]}
        </span>
        <div class="package-who">
          <div class="package-who-line">
            <Show when={now()} fallback={<span class="mono package-name">{callName(change())}</span>}>
              {(at) => (
                <button
                  type="button"
                  class="link-button mono package-name"
                  title={`Opens ${at().path} at line ${at().line}`}
                  onClick={() => openFile(at().path, at().line)}
                >
                  {callName(change())}
                </button>
              )}
            </Show>
            <span class="package-pill" data-level={change().level}>
              {levelPill[change().level]}
            </span>
          </div>
          <span class="fine">
            {change().kind}, {changeWords(change())}
          </span>
        </div>
        <Show
          when={change().kind !== 're-export'}
          fallback={<code class="mono package-sign">{change().before ?? change().after}</code>}
        >
          <div class="package-signs">
            <span class="package-side">base</span>
            <Show when={change().before} fallback={<span class="soft">Not there</span>}>
              {(before) => (
                <code class="mono package-sign" classList={{ old: change().change === 'removed' }}>
                  {before()}
                </code>
              )}
            </Show>
            <span class="package-side">task</span>
            <Show
              when={change().change !== 'removed'}
              fallback={<span class="package-gone">Not there: code that uses it stops working</span>}
            >
              <Show
                when={change().change !== 'moved'}
                fallback={<span>The same, in {change().to}: code that names the file finds it no longer</span>}
              >
                <code class="mono package-sign">{change().after}</code>
              </Show>
            </Show>
          </div>
        </Show>
        <span class="package-where">
          <Show
            when={now()}
            fallback={
              <>
                <span class="mono">{where()}</span>
                <span class="fine">where it was, on the base</span>
              </>
            }
          >
            {(at) => (
              <button
                type="button"
                class="link-button mono"
                title={`Opens ${at().path} at line ${at().line}`}
                onClick={() => openFile(at().path, at().line)}
              >
                {where()}
              </button>
            )}
          </Show>
        </span>
      </li>
    );
  };

  /** How a run went, said on its row; under it, what it printed and what can be done with that. */
  const State = (shown: { run: JobRun | null }) => (
    <Show when={shown.run && runWords(shown.run)} fallback={<span class="fine">Not run</span>}>
      {(words) => (
        <span class="package-state" data-tone={words().tone}>
          <span class="package-dot" aria-hidden="true" />
          {words().text}
        </span>
      )}
    </Show>
  );
  const RunBox = (box: {
    label: string;
    run: JobRun;
    forAgent: () => { title: string; text: string };
    /** What stands on the left of its foot, and what can be done besides showing it to the agent. */
    children?: JSX.Element;
    actions?: JSX.Element;
  }) => (
    <section class="package-run" aria-label={`The run of ${box.label}`}>
      <Show when={box.run.output} fallback={<p class="soft">It has printed nothing{box.run.running ? ' yet' : ''}.</p>}>
        <pre class="api-body mono package-out" tabindex="0" aria-label={`What ${box.label} printed`}>
          {box.run.output}
        </pre>
      </Show>
      <Show when={!box.run.running}>
        <div class="package-run-foot">
          {box.children}
          <span class="grow" />
          <Show when={handed() === box.forAgent().title}>
            <span class="fine">It goes along with your next message.</span>
          </Show>
          {box.actions}
          <button type="button" class="btn tiny ghost" onClick={() => show(box.forAgent())}>
            Show it to the agent
          </button>
        </div>
      </Show>
    </section>
  );

  const ExampleRow = (row: { example: Example; readme: string | null }) => {
    const example = () => row.example;
    const ran = (): JobRun | null => runs()[example().id] ?? null;
    const failed = () => {
      const now = ran();
      return now !== null && !now.running && now.exit !== null && now.exit !== 0;
    };
    /** What its button says, and so what it is called: the name of a button holds the words on it. */
    const verb = () =>
      busy() === example().id
        ? 'Starting'
        : asked() === example().id
          ? 'Run it all the same'
          : ran()
            ? 'Run again'
            : 'Run';
    return (
      <li class="package-example">
        <div class="package-example-head">
          <pre class="mono package-script" tabindex="0" aria-label={`The commands of the example ${first(example())}`}>
            {example().script}
          </pre>
          <Show when={example().heading}>
            <span class="fine">{example().heading}</span>
          </Show>
          <Show when={example().new}>
            <span class="package-pill" data-level="written">
              written by this task
            </span>
          </Show>
          <span class="grow" />
          <State run={ran()} />
          <Show
            when={ran()?.running}
            fallback={
              <button
                type="button"
                class="btn tiny"
                classList={{ danger: asked() === example().id, ghost: ran() !== null && asked() !== example().id }}
                aria-label={`${verb()}: ${first(example())}`}
                disabled={busy() !== null || runningAll()}
                onClick={() => void start(example())}
              >
                {verb()}
              </button>
            }
          >
            <button
              type="button"
              class="btn tiny"
              aria-label={`Stop: ${first(example())}`}
              onClick={() => void stop(example().id)}
            >
              Stop
            </button>
          </Show>
        </div>
        <Show when={example().danger}>
          <p class="fine" classList={{ bad: asked() === example().id }}>
            {example().danger} It runs only when you ask for it twice.
          </p>
        </Show>
        <Show when={ran()}>
          {(now) => (
            <RunBox
              label={first(example())}
              run={now()}
              forAgent={() => exampleForAgent(example(), row.readme, now())}
              actions={
                <Show when={failed()}>
                  <Show when={told() === `example:${example().id}`}>
                    <span class="fine" role="status">
                      Asked. The answer comes in the conversation.
                    </span>
                  </Show>
                  <button
                    type="button"
                    class="btn tiny"
                    disabled={!canAsk()}
                    title={
                      canAsk()
                        ? `${agentName()}, the agent of this task, gets the example and what it printed`
                        : `${agentName()} is working. Ask when its turn ends.`
                    }
                    onClick={() => void ask(`example:${example().id}`, examplePrompt(example(), row.readme, now()))}
                  >
                    Ask agent to fix it
                  </button>
                </Show>
              }
            >
              <Show when={failed() && row.readme && example().line}>
                <span class="fine">It stands in</span>
                <button
                  type="button"
                  class="link-button mono"
                  title={`Opens ${row.readme} at line ${example().line}`}
                  onClick={() => openFile(row.readme!, example().line!)}
                >
                  {row.readme}:{example().line}
                </button>
              </Show>
            </RunBox>
          )}
        </Show>
      </li>
    );
  };

  /** A command of the package, with its button and, once it ran, its run. */
  const CommandRow = (row: { command: PackageCommand }) => {
    const ran = (): JobRun | null => runs()[row.command.id] ?? null;
    const words = () => commandWords[row.command.id];
    return (
      <div class="package-command">
        <div class="package-command-head">
          <Show
            when={ran()?.running}
            fallback={
              <button
                type="button"
                class="btn tiny"
                title={words().title}
                disabled={busy() !== null}
                onClick={() => void run(row.command.id)}
              >
                {busy() === row.command.id ? 'Starting' : words().label}
              </button>
            }
          >
            <button
              type="button"
              class="btn tiny"
              aria-label={`Stop: ${words().label}`}
              onClick={() => void stop(row.command.id)}
            >
              Stop
            </button>
          </Show>
          <Show
            when={row.command.id !== 'try'}
            fallback={
              <span class="fine" title={row.command.command}>
                in a temporary project
              </span>
            }
          >
            <code class="mono fine package-command-line" title={row.command.command}>
              {row.command.command}
            </code>
          </Show>
          <Show when={row.command.note}>
            <span class="fine">{row.command.note}</span>
          </Show>
          <span class="grow" />
          <Show when={ran()}>
            <State run={ran()} />
          </Show>
        </div>
        <Show when={ran()}>
          {(now) => (
            <RunBox
              label={words().label}
              run={now()}
              forAgent={() => ({
                title: `${words().label.toLowerCase()}: ${runWords(now())?.text.toLowerCase() ?? 'ran'}`,
                text: [
                  `${words().title}.`,
                  '',
                  ...row.command.command.split('\n').map((line) => `$ ${line}`),
                  '',
                  runWords(now())?.text ?? '',
                  now().output ? `It printed:\n${now().output}` : 'It printed nothing.',
                ].join('\n'),
              })}
            />
          )}
        </Show>
      </div>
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
        {(state) => {
          const next = () => nextVersion(state().manifest?.version ?? null, state().changes);
          return (
            <div class="package-body">
              <nav class="package-bar" aria-label="The files of the package">
                <Show
                  when={state().manifest}
                  fallback={<span class="fine">No manifest at the top of the project says what the package is.</span>}
                >
                  {(manifest) => (
                    <span class="package-is">
                      <span class="mono">{manifest().name ?? manifest().path}</span>{' '}
                      <span class="fine">{manifestWords(manifest())}</span>
                    </span>
                  )}
                </Show>
                <span class="grow" />
                <span class="fine">Open</span>
                <Show when={state().manifest}>
                  {(manifest) => (
                    <button
                      type="button"
                      class="btn tiny ghost package-jump"
                      aria-label={`Open ${manifest().path}`}
                      title={
                        manifest().versionLine
                          ? `Opens ${manifest().path} at its version, line ${manifest().versionLine}`
                          : `Opens ${manifest().path}`
                      }
                      onClick={() => openFile(manifest().path, manifest().versionLine ?? 1)}
                    >
                      <FileIcon />
                      {manifest().path}
                    </button>
                  )}
                </Show>
                <Show when={state().changelog}>
                  {(log) => (
                    <button
                      type="button"
                      class="btn tiny ghost package-jump"
                      aria-label={`Open ${log().path}`}
                      title={
                        log().heading
                          ? `Opens ${log().path} at its newest entry, "${log().heading}"`
                          : `Opens ${log().path}`
                      }
                      onClick={() => openFile(log().path, log().line)}
                    >
                      <FileIcon />
                      {log().path}
                    </button>
                  )}
                </Show>
                <Show when={state().readme}>
                  {(readme) => (
                    <button
                      type="button"
                      class="btn tiny ghost package-jump"
                      aria-label={`Open ${readme()}`}
                      onClick={() => openFile(readme())}
                    >
                      <FileIcon />
                      {readme()}
                    </button>
                  )}
                </Show>
              </nav>

              <section class="package-part" aria-label="What the task changes in what the code hands out">
                <div class="package-head">
                  <h2 class="package-title">What users get</h2>
                  <span class="fine package-says">
                    <Show
                      when={state().note}
                      fallback={<>What the code hands out, where the branch left its base and now.</>}
                    >
                      {state().note}
                    </Show>
                  </span>
                  <span class="grow" />
                  <Show when={state().changes.length > 0}>
                    <span class="package-counts">
                      <For each={levelCounts(state().changes)}>
                        {(count) => <span data-level={count.level}>{count.text}</span>}
                      </For>
                    </span>
                    <Show when={handed() === surfaceForAgent(state()).title}>
                      <span class="fine">It goes along with your next message.</span>
                    </Show>
                    <button type="button" class="btn tiny" onClick={() => show(surfaceForAgent(state()))}>
                      Show it to the agent
                    </button>
                  </Show>
                </div>
                <Show when={!state().note}>
                  <p
                    class="fine package-read"
                    title="Read by eye, not compiled: an export, a pub, a name without a leading underscore in Python, a capital letter in Go. What a package hands on through other files is not followed, and neither are types."
                  >
                    {readWords(state().files)}; tests and examples are left out. Read by eye, not compiled.
                  </p>
                </Show>
                <Show
                  when={state().changes.length > 0}
                  fallback={
                    <Show when={!state().note}>
                      <p class="soft">Nothing that is handed out differs from the base.</p>
                    </Show>
                  }
                >
                  <ul class="package-box package-changes" aria-label="What changed in what the code hands out">
                    <For each={state().changes}>{(change) => <ChangeRow change={change} />}</For>
                  </ul>
                </Show>
              </section>

              <section class="package-part" aria-label="The examples of the README">
                <div class="package-head">
                  <h2 class="package-title">README examples</h2>
                  <span class="fine package-says">
                    <Show when={state().readme}>
                      <span class="mono">{state().readme}</span> · each runs in a terminal of the task, on the files as
                      the task left them
                    </Show>
                  </span>
                  <span class="grow" />
                  <Show when={state().examples.length > 0}>
                    <span class="package-counts">
                      <For each={exampleCounts(state().examples, runs())}>
                        {(count) => <span data-tone={count.tone}>{count.text}</span>}
                      </For>
                    </span>
                    <button
                      type="button"
                      class="btn tiny"
                      disabled={busy() !== null || runningAll() || state().examples.every((one) => one.danger)}
                      title="Runs every example one after another. One that reaches outside the project is left for you to press twice."
                      onClick={() => void runAll()}
                    >
                      {runningAll() ? 'Running all' : 'Run all'}
                    </button>
                  </Show>
                </div>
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
                  <Show when={state().examples.some((one) => one.script.includes('\n'))}>
                    <p class="fine package-read">
                      Where a block shows what a command prints, only the lines behind a{' '}
                      <code class="mono api-name">$</code> are run.
                    </p>
                  </Show>
                  <ul class="package-box package-examples">
                    <For each={state().examples}>
                      {(example) => <ExampleRow example={example} readme={state().readme} />}
                    </For>
                  </ul>
                </Show>
              </section>

              <section class="package-part" aria-label="Before it goes out">
                <div class="package-head">
                  <h2 class="package-title">Before it goes out</h2>
                  <span class="fine package-says">
                    <Show when={next()}>{(said) => <>{said().words} </>}</Show>
                    {changelogWords(state().changelog)}
                  </span>
                </div>
                <div class="package-box package-out-box">
                  <For
                    each={state().commands}
                    fallback={
                      <p class="fine">
                        <Show when={state().manifest} fallback="Without a manifest there is nothing to pack.">
                          {(manifest) =>
                            manifest().ecosystem === 'npm' || manifest().ecosystem === 'cargo'
                              ? `To pack it, ${manifest().path} needs its name and its version.`
                              : `Packing a ${manifest().ecosystem === 'python' ? 'Python package' : 'Go module'} is not tried from here.`
                          }
                        </Show>
                      </p>
                    }
                  >
                    {(command) => <CommandRow command={command} />}
                  </For>
                  <Show when={state().changes.length > 0}>
                    <div class="package-ask">
                      <Show when={told() === 'release'}>
                        <span class="fine" role="status">
                          Asked. The answer comes in the conversation.
                        </span>
                      </Show>
                      <button
                        type="button"
                        class="btn tiny primary"
                        disabled={!canAsk()}
                        title={
                          canAsk()
                            ? `${agentName()}, the agent of this task, gets what the task changes for the package's users`
                            : `${agentName()} is working. Ask when its turn ends.`
                        }
                        onClick={() => void ask('release', releasePrompt(state(), next()?.next ?? null))}
                      >
                        {next() && state().manifest?.version
                          ? `Ask agent to raise it to ${next()!.next} and write the changelog`
                          : 'Ask agent to write the changelog entry'}
                      </button>
                    </div>
                  </Show>
                </div>
              </section>
            </div>
          );
        }}
      </Show>
    </div>
  );
}

function FileIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5z" stroke="currentColor" stroke-width="1.5" />
      <path d="M9 1.5v4h4" stroke="currentColor" stroke-width="1.5" />
    </svg>
  );
}
