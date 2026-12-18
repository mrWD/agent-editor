import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { core } from '../core/client';
import {
  absentWords,
  allForAgent,
  byTool,
  changeWord,
  checkForAgent,
  checkSummary,
  dangers,
  fileCount,
  folderWords,
  hasWords,
  infraForAgent,
  infraScope,
  stepMark,
  toolWord,
  TOOLS,
  touchedWords,
  untouchedCount,
  type InfraAll,
  type InfraCheck,
  type InfraFile,
  type InfraState,
  type InfraTool,
  type InfraWhole,
} from '../core/infra';
import { runWords, type JobRun } from '../core/jobs';
import { createKept } from '../core/kept';
import { addShown } from '../core/previewState';
import { ago } from './bits';
import { Marked, SETTLE } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The Preview of what a task changes in the infrastructure of a project, tool
 * by tool: its Terraform files, manifests, charts, Dockerfiles, compose files
 * and pipelines, each read before and after, every change on a row of its own
 * and what deserves a second look marked with why. All the infrastructure of
 * the project can be listed instead: every file as it stands, with what it
 * holds. Nothing is run by looking. The checks of a tool (a validation, a
 * plan, a rendered chart) stand with that tool, and run when their button is
 * pressed, if the tool is on this computer. Nothing is ever applied.
 */
export function InfraView(props: { taskId: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [found, setFound] = createKept<InfraState | null>(`task:${taskId}:infra.state`, null);
  /** Every file of the project as it stands. Read only while all of them are on show. */
  const [whole, setWhole] = createKept<InfraAll | null>(`task:${taskId}:infra.all`, null);
  /** Which files are listed. `null` until the user says: then what the task touched, if anything. */
  const [scope, setScope] = createKept<'touched' | 'all' | null>(`task:${taskId}:infra.scope`, null);
  const showsAll = () => infraScope(scope(), found()?.files.length ?? 0) === 'all';
  /** The last run of each check that was looked at, and the command it was started with. */
  const [runs, setRuns] = createKept<Record<string, JobRun>>(`task:${taskId}:infra.runs`, {});
  const [commands, setCommands] = createKept<Record<string, string>>(`task:${taskId}:infra.commands`, {});
  /** The checks whose output is open under their row. */
  const [open, setOpen] = createKept<Record<string, boolean>>(`task:${taskId}:infra.open`, {});
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [handed, setHanded] = createSignal<string | null>(null);

  /** Asks how a check stands, and keeps asking while it runs. One timer for each check. */
  const watching = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * The runs the user stopped, each as it stood at that moment. Of a run that was stopped the core
   * keeps nothing, and it may take a moment to die: what it had printed stays on show from here.
   */
  const stopping = new Map<string, JobRun>();
  const watch = async (id: string) => {
    clearTimeout(watching.get(id));
    try {
      let now = await core.request<JobRun>('infra.state', { taskId, id });
      const stopped = stopping.get(id);
      if (stopped && now.running) stopping.set(id, now);
      if (stopped && !now.running) {
        stopping.delete(id);
        // It may have ended by itself in the same moment: then how it ended is what there is to say.
        if (now.exit === null) now = { ...stopped, running: false, termId: null, exit: null, stopped: true };
      }
      const whole = now;
      // A check that never ran has nothing to keep; one that was stopped keeps what it had printed.
      if (whole.running || whole.exit !== null || whole.stopped) setRuns((before) => ({ ...before, [id]: whole }));
      if (now.running)
        watching.set(
          id,
          setTimeout(() => void watch(id), stopped ? 200 : 700),
        );
    } catch {
      // The task may be gone; the next look says so.
    }
  };

  // One reading at a time; one asked for meanwhile follows it.
  let looked = false;
  let reading = false;
  let again = false;
  const load = async () => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      const state = await core.request<InfraState>('infra.get', { taskId });
      setFound(state);
      // All of it is read only when it is what is looked at.
      if (showsAll()) setWhole(await core.request<InfraAll>('infra.all', { taskId }));
      setProblem(null);
      // A check may have been started before this view was opened, and be running still: asked once.
      if (!looked) for (const check of state.checks) if (check.ready) void watch(check.id);
      looked = true;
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

  onMount(() => {
    void load();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      // The infrastructure is files of the task.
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

  const files = () => found()?.files ?? [];
  const pick = (which: 'touched' | 'all') => {
    setScope(which);
    setHanded(null);
    // What was read before stays on show while it is read again.
    if (which === 'all') void load();
  };
  const checks = () => found()?.checks ?? [];
  const byId = createMemo(() => new Map(checks().map((check) => [check.id, check])));
  /** The checks of each tool, by name: a row stays the same row when the infrastructure is read again. */
  const checkIds = createMemo(
    () => {
      const ids: Partial<Record<InfraTool, string[]>> = {};
      for (const check of checks()) (ids[check.tool] ??= []).push(check.id);
      return ids;
    },
    {},
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );

  const start = async (check: InfraCheck) => {
    if (busy()) return;
    setBusy(check.id);
    setProblem(null);
    setHanded(null);
    stopping.delete(check.id);
    try {
      const started = await core.request<{ command: string }>('infra.run', { taskId, id: check.id });
      setCommands((before) => ({ ...before, [check.id]: started.command }));
      setOpen((before) => ({ ...before, [check.id]: true }));
      await watch(check.id);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const stop = async (check: InfraCheck) => {
    const before = runs()[check.id];
    if (before) stopping.set(check.id, before);
    try {
      await core.request('infra.stop', { taskId, id: check.id });
      await watch(check.id);
    } catch (error) {
      setProblem(said(error));
    }
  };

  const show = (made: { title: string; text: string }) => {
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

  const Check = (row: { id: string }) => (
    <Show when={byId().get(row.id)}>{(check) => <CheckRow check={check()} />}</Show>
  );
  /** A check of a tool on one line: how its last run went and what it found, and its two buttons. */
  const CheckRow = (row: { check: InfraCheck }) => {
    const run = (): JobRun | null => runs()[row.check.id] ?? null;
    const command = () => commands()[row.check.id] ?? row.check.command;
    const label = () => `${row.check.name} in ${folderWords(row.check.folder)}`;
    const words = () => runWords(run());
    /** What its button says, and so what it is called: the name of a button holds the words on it. */
    const verb = () => (busy() === row.check.id ? 'Starting' : run() ? 'Run again' : 'Run');
    return (
      <li class="infra-check">
        <div class="infra-check-row">
          <span
            class="infra-mark"
            data-tone={run()?.running ? 'running' : (words()?.tone ?? 'none')}
            role="img"
            aria-label={words()?.text ?? 'Not run yet'}
          />
          <span class="mono infra-check-name">{row.check.name}</span>
          <span class="fine">in {folderWords(row.check.folder)}</span>
          <Show when={row.check.changed}>
            <span class="tag accent">changed by this task</span>
          </Show>
          <span class="infra-found">{checkSummary(run()) ?? words()?.text ?? 'Not run yet'}</span>
          <Show when={run()?.startedAt}>{(at) => <span class="fine">{ago(at())}</span>}</Show>
          <span class="grow" />
          <Show
            when={run()?.running}
            fallback={
              <button
                type="button"
                class="btn small"
                aria-label={`${verb()} ${label()}`}
                title={row.check.ready ? `$ ${row.check.command}` : (row.check.note ?? undefined)}
                disabled={!row.check.ready || busy() !== null}
                onClick={() => void start(row.check)}
              >
                {verb()}
              </button>
            }
          >
            <button type="button" class="btn small" aria-label={`Stop ${label()}`} onClick={() => void stop(row.check)}>
              Stop
            </button>
          </Show>
          <Show when={run()}>
            <button
              type="button"
              class="btn small ghost"
              aria-label={`Output of ${label()}`}
              aria-expanded={open()[row.check.id] === true}
              onClick={() => setOpen((before) => ({ ...before, [row.check.id]: !before[row.check.id] }))}
            >
              {open()[row.check.id] ? 'Hide output' : 'Output'}
            </button>
          </Show>
        </div>
        <Show when={row.check.note}>
          <p class="fine infra-check-note">
            <Marked text={row.check.note!} />
          </p>
        </Show>
        <Show when={open()[row.check.id] && run()}>
          {(ran) => (
            <section class="api-answer infra-run" aria-label={`The run of ${label()}`}>
              <div class="api-answer-head">
                <Show when={runWords(ran())}>
                  {(said) => (
                    <span class="tag" data-tone={said().tone === 'bad' ? 'failed' : said().tone}>
                      {said().text}
                    </span>
                  )}
                </Show>
                <span class="grow" />
                <Show when={handed() === checkForAgent(row.check, command(), ran()).title}>
                  <span class="fine">It goes along with your next message.</span>
                </Show>
                <button
                  type="button"
                  class="btn small"
                  onClick={() => show(checkForAgent(row.check, command(), ran()))}
                >
                  Show it to the agent
                </button>
              </div>
              <p class="mono api-url">$ {command()}</p>
              <Show
                when={ran().output}
                fallback={<p class="soft">It has printed nothing{ran().running ? ' yet' : ''}.</p>}
              >
                <pre class="api-body mono" tabindex="0" aria-label={`What ${label()} printed`}>
                  {ran().output}
                </pre>
              </Show>
            </section>
          )}
        </Show>
      </li>
    );
  };

  /** The checks of one tool, under its name. */
  const Checks = (part: { tool: InfraTool }) => (
    <Show when={(checkIds()[part.tool] ?? []).length > 0}>
      <ul class="infra-checks" aria-label={`Checks of ${toolWord[part.tool]}`}>
        <For each={checkIds()[part.tool] ?? []}>{(id) => <Check id={id} />}</For>
      </ul>
      <Show when={part.tool === 'terraform'}>
        <p class="fine infra-check-note">
          A plan is asked not to lock or refresh the state; a provider may still want the credentials of its cloud.
        </p>
      </Show>
    </Show>
  );

  /**
   * Files tool by tool, each with its changes on rows of their own, and the checks of the tool with
   * them. A tool with checks and no file on show is listed for its checks.
   */
  const ToolList = (list: { files: (InfraFile | InfraWhole)[]; none: string }) => {
    const parts = createMemo(() => {
      const grouped = byTool(list.files);
      const listed = new Set(grouped.map((group) => group.tool));
      const more = TOOLS.filter((tool) => !listed.has(tool) && (checkIds()[tool] ?? []).length > 0).map((tool) => ({
        tool,
        files: [] as (InfraFile | InfraWhole)[],
      }));
      const order = (tool: InfraTool) => TOOLS.indexOf(tool);
      return [...grouped, ...more].sort((a, b) => order(a.tool) - order(b.tool));
    });
    return (
      <For each={parts()}>
        {(group) => (
          <section class="infra-tool" aria-label={toolWord[group.tool]}>
            <h3 class="infra-tool-name">{toolWord[group.tool]}</h3>
            <Checks tool={group.tool} />
            <Show when={group.files.length === 0}>
              <p class="fine">
                {showsAll() ? 'The project has no file of it.' : 'This task touched none of its files.'}
              </p>
            </Show>
            <For each={group.files}>
              {(one) => (
                <div class="infra-file">
                  <div class="db-file">
                    <span class="mono">{one.path}</span>
                    <Show when={one.change}>
                      {(change) => (
                        <span class="tag" classList={{ good: change() === 'added', accent: change() === 'modified' }}>
                          {changeWord[change()]}
                        </span>
                      )}
                    </Show>
                  </div>
                  <Show when={one.steps.length > 0}>
                    <ul class="db-steps infra-steps">
                      <For each={one.steps}>
                        {(step) => (
                          <li classList={{ danger: step.danger !== null }}>
                            <span
                              class="infra-mark"
                              data-mark={stepMark(step, showsAll()).sign}
                              role="img"
                              aria-label={stepMark(step, showsAll()).label}
                            />
                            <span class="infra-step">
                              <Show when={step.field}>
                                <span class="tag infra-field">{step.field}</span>{' '}
                              </Show>
                              <Marked text={step.text} />
                            </span>
                            <Show when={step.danger}>
                              <span class="infra-why">{step.danger}</span>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                  <Show when={one.steps.length === 0 && one.change !== 'deleted'}>
                    <p class="fine">{list.none}</p>
                  </Show>
                </div>
              )}
            </For>
          </section>
        )}
      </For>
    );
  };

  /** What is on show, as it goes to the agent. `null` while there is nothing to hand over. */
  const forAgent = () => {
    if (!showsAll()) return files().length > 0 ? infraForAgent(files()) : null;
    const all = whole();
    return all && all.files.length > 0 ? allForAgent(all) : null;
  };
  const onShow = (): { steps: InfraFile['steps'] }[] => (showsAll() ? (whole()?.files ?? []) : files());

  return (
    <div class="api infra">
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={found()} fallback={<p class="bottom-note">Reading the infrastructure of this project</p>}>
        {(now) => (
          <Show
            when={now().tools.length > 0 || files().length > 0}
            fallback={
              <div class="center-note">
                <h2>No infrastructure files were found</h2>
                <p>
                  Terraform files, Helm charts, Kubernetes manifests, Dockerfiles, compose files and the pipelines of
                  GitLab and GitHub are looked for in the files of the project.
                </p>
              </div>
            }
          >
            <section
              class="infra-part"
              aria-label={
                showsAll() ? 'The infrastructure of this project' : 'What this task changes in the infrastructure'
              }
            >
              <div class="infra-head">
                <div class="infra-says">
                  <h2 class="infra-title">
                    <Show
                      when={showsAll()}
                      fallback={touchedWords(files()) ?? 'This task has touched none of the infrastructure'}
                    >
                      {fileCount(now().tools)} {fileCount(now().tools) === 1 ? 'file' : 'files'} of infrastructure
                    </Show>
                    <Show when={dangers(onShow()) > 0}>
                      <span class="infra-twice">
                        <span class="infra-dot" aria-hidden="true">
                          {' '}
                          ·{' '}
                        </span>
                        {dangers(onShow())} to look at twice
                      </span>
                    </Show>
                  </h2>
                  <p class="fine">
                    <Show
                      when={showsAll()}
                      fallback="Read from the files as they were where the branch left its base, and as they are now."
                    >
                      Every file is read as it stands in the folder of the task.
                    </Show>{' '}
                    Nothing was run for it, and nothing here is ever applied.
                  </p>
                  <Show when={now().note}>
                    <p class="fine">{now().note}</p>
                  </Show>
                </div>
                <div class="switcher infra-scope" role="group" aria-label="Which infrastructure to show">
                  <button
                    type="button"
                    aria-pressed={!showsAll()}
                    title="Only the files this task touched, with what each change does"
                    onClick={() => pick('touched')}
                  >
                    Changed <span class="count">{files().length}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={showsAll()}
                    title="Every infrastructure file of the project, with what it holds"
                    onClick={() => pick('all')}
                  >
                    All <span class="count">{fileCount(now().tools)}</span>
                  </button>
                </div>
                <Show when={forAgent()}>
                  {(made) => (
                    <>
                      <Show when={handed() === made().title}>
                        <span class="fine">It goes along with your next message.</span>
                      </Show>
                      <button type="button" class="btn small" onClick={() => show(made())}>
                        Show it to the agent
                      </button>
                    </>
                  )}
                </Show>
              </div>
              <div class="infra-main">
                <Show
                  when={showsAll()}
                  fallback={<ToolList files={files()} none="Nothing in it could be read as a change." />}
                >
                  <Show when={whole()} fallback={<p class="fine">Reading every file</p>}>
                    {(all) => (
                      <>
                        <ToolList files={all().files} none="Nothing in it could be read." />
                        <Show when={all().more > 0}>
                          <p class="fine">
                            {all().more} more {all().more === 1 ? 'file is' : 'files are'} not read here.
                          </p>
                        </Show>
                      </>
                    )}
                  </Show>
                </Show>
              </div>
              <div class="infra-foot fine">
                <span>
                  <Show when={now().tools.length > 0} fallback="The project has no infrastructure files left.">
                    The project has {hasWords(now().tools)}.
                  </Show>
                </span>
                <Show when={!showsAll() && untouchedCount(now().tools, files()) > 0}>
                  <span>
                    {untouchedCount(now().tools, files())} not touched: All shows{' '}
                    {untouchedCount(now().tools, files()) === 1 ? 'it' : 'them'}.
                  </span>
                </Show>
                <Show when={absentWords(now().tools)}>{(absent) => <span>{absent()}.</span>}</Show>
                <span class="grow" />
                <Show when={checks().length > 0}>
                  <span>Checks run only when you press them, in a terminal of this task.</span>
                </Show>
              </div>
            </section>
          </Show>
        )}
      </Show>
    </div>
  );
}
