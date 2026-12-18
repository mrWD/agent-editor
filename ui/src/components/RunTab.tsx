import { createEffect, createSignal, For, lazy, on, onCleanup, onMount, Show, Suspense, type JSX } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { recallCopy, rememberCopy } from '../core/kept';
import { core } from '../core/client';
import { baseWords, givenWords, readFrom, setRunCount, shownServices, size } from '../core/run';
import {
  agentOf,
  envGet,
  resourcesGet,
  runLogs,
  runPickProfile,
  runRemoveProfile,
  runRestart,
  runSampler,
  runTrace,
  runSaveProfile,
  runShell,
  runStart,
  runStartBase,
  runState,
  runStop,
  runStopBase,
  type RunProfile,
  type RunResources,
  type RunService,
  type RunState,
  type Task,
  type TaskEnv,
} from '../core/store';
import { setWork } from '../core/work';
import { taskHref } from '../app/router';
import { Marked } from './PreviewApi';
import { RunCards } from './RunCards';

const TerminalView = lazy(() => import('./Terminal').then((module) => ({ default: module.TerminalView })));

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const stateWords: Record<RunService['state'], string> = {
  stopped: 'stopped',
  starting: 'starting',
  running: 'running',
  failed: 'did not start',
  exited: 'finished',
};

/** What the dot of a row says to someone who cannot see its colour. */
const dotWords: Record<RunService['state'], string> = {
  stopped: 'Stopped',
  starting: 'Starting',
  running: 'Running',
  failed: 'Failed',
  exited: 'Finished',
};

/** The choices of the profile list that are not profiles. */
/** They begin with a space, which no profile's name does: the core takes the spaces off both ends of a name. */
const NEW_PROFILE = ' new';
const CHANGE_PROFILE = ' change';
const REMOVE_PROFILE = ' remove';

/**
 * What the column at the right shows: the output of a program, or a shell to type into.
 * `service` names the service whose output it is, so its row is marked as the one picked.
 */
type Shown = { title: string; termId: number; shell: boolean; service?: string };

/**
 * The Run tab: what the project can start, read from its package.json and its
 * compose file, with each part's state, address, memory and log. One button
 * starts a profile: the commands and services that belong together. At the
 * left the services, and under them the task's environment, its packages, its
 * database and what runs in other tasks; at the right what the picked service
 * prints. Docker services run in a compose project that belongs to this task alone.
 */
export function RunTab(props: { task: Task; visible: boolean }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task, so the id never changes under it
  const taskId = props.task.info.id;
  // Kept in a store and brought in line service by service: a row stays the same row
  // while its state changes. Drawn anew on every look, a row would lose a press that
  // lands between two looks, and its buttons would flicker.
  // The tab opens on what it showed last time, and reads again behind that.
  const kept = (what: string) => `task:${taskId}:run.${what}`;
  const [held, setHeld] = createStore<{ run: RunState | null; env: TaskEnv | null; use: RunResources | null }>({
    run: recallCopy<RunState>(kept('run')),
    env: recallCopy<TaskEnv>(kept('env')),
    use: recallCopy<RunResources>(kept('use')),
  });
  const run = () => held.run;
  const setRun = (next: RunState) => {
    setHeld('run', reconcile(rememberCopy(kept('run'), next), { key: 'name' }));
    const shown = shownServices(next);
    const counted = (state: RunService['state']) => shown.filter((service) => service.state === state).length;
    setRunCount(taskId, counted('running'), shown.length, counted('failed'));
  };
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [shown, setShown] = createSignal<Shown | null>(null);
  /** The profile being made or changed: its old name, or '' for a new one. Null while the form is closed. */
  const [editing, setEditing] = createSignal<string | null>(null);
  const [draftName, setDraftName] = createSignal('');
  const [draftServices, setDraftServices] = createSignal<string[]>([]);
  const agentName = () => agentOf(props.task)?.name ?? 'the agent';
  let profileEl: HTMLSelectElement | undefined;
  /** Clears the output on show, as the "Clear" of its menu does. Set by the terminal that shows it. */
  let clearOutput: (() => void) | undefined;
  /**
   * Until the user closes what is shown at the right, it shows by itself what a running command
   * prints: the column is not left empty while there is something to read.
   */
  let pickByItself = true;

  const load = async () => {
    try {
      setRun(await runState(taskId));
    } catch (error) {
      setProblem(message(error));
    }
  };

  const loadEnv = async () => {
    try {
      setHeld('env', reconcile(rememberCopy(kept('env'), await envGet(taskId)), { key: 'name' }));
    } catch (error) {
      setProblem(message(error));
    }
  };

  /** What is up and where it listens, in a word: when it reads differently, what is used has changed too. */
  const upNow = () =>
    (run()?.services ?? [])
      .filter((service) => service.state === 'running')
      .map((service) => `${service.name}@${service.address ?? ''}`)
      .join(' ');
  /** What was up when the use was last asked for. */
  let askedFor = '';
  // Docker takes a moment to say what its containers use. One question at a time:
  // a second one asked meanwhile is put after the first, not next to it.
  let asking = false;
  let askAgain: boolean | null = null;
  const loadUse = async (disk: boolean) => {
    if (asking) {
      askAgain = (askAgain ?? false) || disk;
      return;
    }
    asking = true;
    askedFor = upNow();
    try {
      const next = await resourcesGet(taskId, disk);
      // An answer without the disk says nothing about it: what was known before stays.
      const whole = disk ? next : { ...next, disk: held.use?.disk, volumes: held.use?.volumes };
      setHeld('use', reconcile(rememberCopy(kept('use'), whole), { key: 'taskId' }));
    } catch {
      // The numbers are a courtesy: without them the tab still works, and the next look asks again.
    } finally {
      asking = false;
      if (askAgain !== null) {
        const withDisk = askAgain;
        askAgain = null;
        void loadUse(withDisk);
      }
    }
  };

  const loadAll = () => {
    void load();
    void loadEnv();
    void loadUse(true);
  };

  onMount(() => {
    loadAll();
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler
    const stop = core.onEvent((event) => {
      if (event.event === 'run.changed') {
        if (event.data.taskId === taskId) loadAll();
        // Something started or stopped in another task: the list of those is no longer true.
        else if (props.visible) void loadUse(false);
      }
      if (event.event === 'terminal.exit' && event.data.termId === shown()?.termId) setShown(null);
    });
    // Containers start and stop on their own clock; while something is starting, look again often.
    const timer = setInterval(() => {
      if (!props.visible) return;
      // A command says where it listens a moment after it starts; a container without a published port never will.
      const waiting =
        run()?.services.some(
          (service) =>
            service.state === 'starting' ||
            (service.kind === 'command' && service.state === 'running' && !service.address),
        ) || run()?.dependencies?.state === 'installing';
      // Looking again is cheap; asking what is used is not, so that is asked only when something came up or went.
      if (waiting) {
        void load().then(() => {
          if (upNow() !== askedFor) void loadUse(false);
        });
      }
    }, 1500);
    // What a program holds in memory moves all the time. Asked now and then, and only while someone looks.
    const slow = setInterval(() => {
      if (!props.visible) return;
      const anything = run()?.services.some((service) => service.state === 'running') || held.use?.others.length;
      if (anything) void loadUse(false);
    }, 10_000);
    onCleanup(() => {
      stop();
      clearInterval(timer);
      clearInterval(slow);
      // Nobody keeps the count true from here on, so the tab's label stops saying one.
      setRunCount(taskId, 0, 0);
    });
  });

  // Coming back to the tab: profiles are the project's, so another task may have changed them meanwhile.
  createEffect(
    on(
      () => props.visible,
      (visible) => {
        if (visible) loadAll();
      },
      { defer: true },
    ),
  );

  const act = async (name: string, work: () => Promise<RunState | unknown>) => {
    if (busy()) return;
    setBusy(name);
    setProblem(null);
    try {
      const next = await work();
      if (next && typeof next === 'object' && 'services' in next) setRun(next as RunState);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(null);
    }
  };

  /** Shows a terminal in the column at the right. */
  const show = (next: Shown) => setShown(next);

  /** Takes away what the right column shows; from then on it shows only what is asked for. */
  const closeShown = () => {
    pickByItself = false;
    setShown(null);
  };

  /** Whether the right column shows what this service prints: its row is then the picked one. */
  const picked = (service: RunService) => shown()?.service === service.name && !shown()?.shell;

  /** Shows what a service prints. Pressed again, it stays: the name picks, it does not switch. */
  const showLog = (service: RunService) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(`log:${service.name}`, async () => {
      if (picked(service)) return;
      const termId = service.termId ?? (await runLogs(taskId, service.name)).termId;
      show({ title: `Output of ${service.name}`, termId, shell: false, service: service.name });
    });

  const showShell = (service: RunService) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(`shell:${service.name}`, async () => {
      const title = `Shell in ${service.name}`;
      if (shown()?.title === title) {
        setShown(null);
        return;
      }
      show({ title, termId: (await runShell(taskId, service.name)).termId, shell: true, service: service.name });
    });

  /** Hands a failure to the agent: what failed and why goes along with the next message. */
  const tellAgent = (service: RunService) => {
    setWork(taskId, {
      quote: {
        path: `service ${service.name}`,
        fromLine: 1,
        toLine: 1,
        text: `${service.runs}\n${service.note ?? ''}`,
      },
    });
    document.getElementById(`msg-${taskId}`)?.focus();
  };

  const services = () => run()?.services ?? [];
  /** The commands of this computer among them: the ones the editor can run the base of. */
  const commands = () => services().filter((service) => service.kind === 'command');
  /** The service whose base "Start the base" starts: the one picked, while it is still there. */
  const [pickedBase, setBaseOf] = createSignal('');
  const baseOf = () => commands().find((one) => one.name === pickedBase())?.name ?? commands()[0]?.name ?? '';
  const rows = () => {
    const state = run();
    return state ? shownServices(state) : [];
  };
  const anyActive = () => services().some((service) => service.state === 'running' || service.state === 'starting');
  const upCount = () => rows().filter((service) => service.state === 'running').length;
  /** The service the Preview view shows: the first command that runs and says where, as Preview picks it. */
  const previewed = () =>
    commands().find((service) => service.state === 'running' && service.address && service.web)?.name ?? null;

  // A command that runs has its output at hand: it is shown at the right until the user closes what is there.
  createEffect(() => {
    if (!pickByItself || shown()) return;
    const first = commands().find((service) => service.state === 'running' && service.termId !== null);
    if (first) show({ title: `Output of ${first.name}`, termId: first.termId!, shell: false, service: first.name });
  });
  const profiles = () => run()?.profiles ?? [];
  const chosen = (): RunProfile | undefined => profiles().find((profile) => profile.name === run()?.profile);
  const others = () => profiles().filter((profile) => profile.name !== run()?.profile);

  /** Opens the form for a new profile, or for the chosen one. */
  const editProfile = (profile: RunProfile | null) => {
    setEditing(profile ? profile.name : '');
    setDraftName(profile ? profile.name : '');
    // A new profile starts from what is on screen now: unticking is quicker than ticking.
    setDraftServices(profile ? [...profile.services] : rows().map((service) => service.name));
  };

  const pickProfile = (value: string) => {
    if (![NEW_PROFILE, CHANGE_PROFILE, REMOVE_PROFILE].includes(value)) {
      void act('profile', () => runPickProfile(taskId, value));
      return;
    }
    // "New profile" is something to do, not something to be: the list goes back to the chosen profile.
    if (profileEl) profileEl.value = run()?.profile ?? '';
    if (value === NEW_PROFILE) editProfile(null);
    else if (value === CHANGE_PROFILE) editProfile(chosen() ?? null);
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    else void act('profile', () => runRemoveProfile(taskId, run()?.profile ?? ''));
  };

  const saveProfile = (event: SubmitEvent) => {
    event.preventDefault();
    const was = editing();
    if (was === null) return;
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    void act('profile', async () => {
      // In the order of the table, whatever order they were ticked in.
      const picked = services()
        .map((service) => service.name)
        .filter((name) => draftServices().includes(name));
      const next = await runSaveProfile(taskId, draftName(), picked, was || undefined);
      setEditing(null);
      return next;
    });
  };

  const tick = (name: string, ticked: boolean) =>
    setDraftServices((names) => [...names.filter((one) => one !== name), ...(ticked ? [name] : [])]);

  return (
    <div class="run">
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={run()} fallback={<p class="bottom-note">Reading what this project can run</p>}>
        {(state) => (
          <div class="run-split" classList={{ single: services().length === 0 && !shown() }}>
            <div class="run-side">
              <div class="run-head">
                <Show
                  when={services().length > 0}
                  fallback={
                    <span class="grow fine">
                      Nothing to run was found: no dev script in package.json and no compose file. The terminal still
                      runs anything.
                    </span>
                  }
                >
                  <label class="run-profile">
                    <span>Profile</span>
                    <select
                      ref={profileEl}
                      // As wide as the chosen name; a list is as wide as its longest line otherwise.
                      style={{ width: `calc(${state().profile.length + 1}ch + 28px)` }}
                      disabled={Boolean(busy())}
                      onChange={(event) => pickProfile(event.currentTarget.value)}
                    >
                      <For each={profiles()}>
                        {(profile) => (
                          <option value={profile.name} selected={profile.name === state().profile}>
                            {profile.name}
                          </option>
                        )}
                      </For>
                      <option value={NEW_PROFILE}>New profile…</option>
                      <Show when={chosen() && !chosen()!.builtIn}>
                        <option value={CHANGE_PROFILE}>Change {state().profile}…</option>
                        <option value={REMOVE_PROFILE}>Remove {state().profile}</option>
                      </Show>
                    </select>
                  </label>
                  <span class="fine run-up">
                    {upCount()} of {rows().length} running
                  </span>
                  <span class="grow" />
                  <Show
                    when={anyActive()}
                    fallback={
                      <button
                        type="button"
                        class="btn tiny"
                        disabled={Boolean(busy())}
                        onClick={() => act('start', () => runStart(taskId))}
                      >
                        {busy() === 'start' ? 'Starting' : 'Start all'}
                      </button>
                    }
                  >
                    <button
                      type="button"
                      class="btn tiny"
                      disabled={Boolean(busy())}
                      onClick={() => act('restart', () => runRestart(taskId))}
                    >
                      {busy() === 'restart' ? 'Restarting' : 'Restart all'}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="btn tiny ghost"
                    disabled={Boolean(busy()) || !anyActive()}
                    onClick={() => act('stop', () => runStop(taskId))}
                  >
                    Stop all
                  </button>
                </Show>
              </div>

              <Show when={state().filling}>
                {(why) => (
                  <p class="fine run-trace" role="status">
                    {why()}
                  </p>
                )}
              </Show>

              <Show when={editing() !== null}>
                <form
                  class="run-profile-form"
                  aria-label={editing() ? `Change the profile ${editing()}` : 'New profile'}
                  onSubmit={saveProfile}
                >
                  <label class="run-profile-name">
                    <span class="fine">Name</span>
                    <input
                      class="field"
                      value={draftName()}
                      maxLength={40}
                      placeholder="Web only"
                      onInput={(event) => setDraftName(event.currentTarget.value)}
                      ref={(el) => requestAnimationFrame(() => el.focus())}
                    />
                  </label>
                  <div class="run-profile-ticks" role="group" aria-label="Starts together">
                    <span class="fine">Starts together</span>
                    <For each={services()}>
                      {(service) => (
                        <label class="check">
                          <input
                            type="checkbox"
                            checked={draftServices().includes(service.name)}
                            onChange={(event) => tick(service.name, event.currentTarget.checked)}
                          />
                          {service.name}
                        </label>
                      )}
                    </For>
                  </div>
                  <span class="grow" />
                  <button
                    type="submit"
                    class="btn small"
                    disabled={Boolean(busy()) || !draftName().trim() || draftServices().length === 0}
                  >
                    Save the profile
                  </button>
                  <button type="button" class="btn small ghost" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </form>
              </Show>

              <Show when={state().problem}>
                <p class="banner warn flush">{state().problem}</p>
              </Show>
              <Show when={state().composeFile && !state().dockerReady}>
                <p class="banner warn flush">{state().dockerHint}</p>
              </Show>

              <Show when={services().length > 0}>
                <ul class="run-services" aria-label="Services of this task">
                  <For each={rows()}>
                    {(service) => (
                      <li
                        class="run-svc"
                        aria-label={service.name}
                        classList={{
                          picked: picked(service),
                          failed: service.state === 'failed',
                          outside: !service.inProfile,
                        }}
                      >
                        <span
                          class="run-dot"
                          data-state={service.state}
                          role="img"
                          aria-label={dotWords[service.state]}
                        />
                        <div class="run-svc-main">
                          <div class="run-svc-top">
                            {/* The name picks the service: what it prints shows at the right. */}
                            <button
                              type="button"
                              class="run-pick"
                              aria-pressed={picked(service)}
                              title={`Show what ${service.name} prints`}
                              disabled={service.state === 'stopped' && service.kind === 'command'}
                              onClick={() => void showLog(service)}
                            >
                              {service.name}
                            </button>
                            <Show
                              when={service.state !== 'failed'}
                              fallback={<span class="run-bad">{stateWords.failed}</span>}
                            >
                              <Show
                                when={service.state === 'running' && service.address}
                                fallback={
                                  <span class="fine run-state">{service.note ?? stateWords[service.state]}</span>
                                }
                              >
                                <Show when={service.web} fallback={<span class="mono run-at">{service.address}</span>}>
                                  <a
                                    class="mono run-at"
                                    href={`http://${service.address}`}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    {service.address}
                                    <span class="run-away" aria-hidden="true">
                                      ↗
                                    </span>
                                  </a>
                                </Show>
                              </Show>
                            </Show>
                          </div>
                          <span class="run-what">
                            <Show when={service.kind === 'docker'}>
                              <span class="run-docker">Docker</span>
                            </Show>
                            <span class="run-runs">{service.runs}</span>
                            <span class="run-memory">
                              <Show when={service.state === 'running' && held.use?.memory[service.name] !== undefined}>
                                {size(held.use!.memory[service.name]!)}
                              </Show>
                            </span>
                          </span>
                          <Show when={givenWords(service, held.use?.has)}>
                            {(words) => <span class="fine run-given">{words()}</span>}
                          </Show>
                          <Show when={service.state === 'running' && service.address && service.note}>
                            <span class="fine">{service.note}</span>
                          </Show>
                          {/* Why it did not start, and the way to hand that to the agent, under what it runs. */}
                          <Show when={service.state === 'failed'}>
                            <Show when={service.note}>
                              <span class="run-bad">{service.note}</span>
                            </Show>
                            <span class="run-tell">
                              <button type="button" class="btn tiny primary" onClick={() => tellAgent(service)}>
                                Send to {agentName()}
                              </button>
                            </span>
                          </Show>
                          <Show when={!service.inProfile}>
                            <span class="fine">Not in this profile.</span>
                          </Show>
                        </div>
                        <div class="run-actions">
                          <Show when={service.kind === 'docker' && service.state === 'running'}>
                            <button
                              type="button"
                              class="btn tiny ghost"
                              aria-pressed={shown()?.title === `Shell in ${service.name}`}
                              onClick={() => void showShell(service)}
                            >
                              Shell
                            </button>
                          </Show>
                          <Show
                            when={service.state === 'running' || service.state === 'starting'}
                            fallback={
                              <button
                                type="button"
                                class="btn tiny"
                                disabled={Boolean(busy())}
                                onClick={() => act(`start:${service.name}`, () => runStart(taskId, service.name))}
                              >
                                Start
                              </button>
                            }
                          >
                            <button
                              type="button"
                              class="btn tiny ghost"
                              disabled={Boolean(busy())}
                              onClick={() => act(`restart:${service.name}`, () => runRestart(taskId, service.name))}
                            >
                              Restart
                            </button>
                            <button
                              type="button"
                              class="btn tiny ghost"
                              disabled={Boolean(busy())}
                              onClick={() => act(`stop:${service.name}`, () => runStop(taskId, service.name))}
                            >
                              Stop
                            </button>
                          </Show>
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
                <p class="fine run-read">
                  Read from {readFrom(state())}.
                  <Show when={others().length > 0}>
                    {' '}
                    Other profiles:{' '}
                    {others()
                      .map((profile) => profile.name)
                      .join(', ')}
                    .
                  </Show>
                  <Show when={state().composeFile}>
                    {' '}
                    This task has its own ports and its own compose project,{' '}
                    <span class="mono">{state().composeProject}</span>.
                  </Show>
                </p>
              </Show>

              <Show when={state().trace.to}>
                <div class="run-opts">
                  <label
                    class="api-set-tick"
                    title="Off: everything starts exactly as the project says. On, a service is started to say where the time of a request goes, and the API view splits it into the database, other services and its own code."
                  >
                    <input
                      type="checkbox"
                      checked={state().trace.on}
                      disabled={Boolean(busy())}
                      onChange={(event) => {
                        const on = event.currentTarget.checked;
                        void act('trace', () => runTrace(taskId, on));
                      }}
                    />
                    Trace requests
                  </label>
                  <label
                    class="api-set-tick"
                    title="Off: nothing is added to a service. On, a Python service is started with a small sampler of the editor’s in it, and the API view says which functions of the project a request spends its time in. Nothing in the project changes, and no rights of an administrator are needed."
                  >
                    <input
                      type="checkbox"
                      checked={state().trace.sampler === true}
                      disabled={Boolean(busy())}
                      onChange={(event) => {
                        const on = event.currentTarget.checked;
                        void act('sampler', () => runSampler(taskId, on));
                      }}
                    />
                    Profile Python code
                  </label>
                </div>
              </Show>
              <Show when={services().length > 0 && state().trace.sampler === true}>
                <p class="fine run-trace">
                  A Python service started as a command from now on has the editor’s sampler in it: every few
                  milliseconds it notes where the service stands, and posts that to the editor on this computer. A
                  service in a container gets it too: the folder of the sampler is mounted into it.
                  <Show when={anyActive()}> Restart what is running to take it up.</Show>
                </p>
              </Show>
              <Show when={services().length > 0 && state().trace.sampler === true && state().trace.on}>
                <p class="fine run-trace">
                  With both on, a query of a Python service also says how many rows it gave back and carries a mark of
                  its values, whether it goes through SQLAlchemy, through Django or straight to the driver: the API view
                  can then say when one query went again with the same values, and when far more was read than the
                  answer holds. The mark is a hash made in the service. The values stay there.
                </p>
              </Show>
              <Show when={services().length > 0 && state().trace.on}>
                <p class="fine run-trace">
                  What is started from now on sends its traces to the editor: a Python service gets OpenTelemetry’s
                  instrumentation before its command, every service gets the address.
                  <Show when={anyActive()}> Restart what is running to take it up.</Show>
                </p>
                <Show when={state().trace.notes.length > 0}>
                  <ul class="run-trace-notes" aria-label="What starts without the instrumentation">
                    <For each={state().trace.notes}>
                      {(note) => (
                        <li class="fine">
                          <Marked text={note} />
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </Show>

              <Show when={commands().length > 0}>
                <div class="fine run-trace run-base" role="group" aria-label="The base of a service">
                  <Show
                    when={state().base}
                    fallback={
                      <>
                        <span>
                          To compare the task with where it started from, the editor runs the same service at the commit
                          this task’s branch began at, on a port of its own.
                        </span>
                        <Show when={commands().length > 1}>
                          <select
                            class="select-button"
                            aria-label="The service to run the base of"
                            value={baseOf()}
                            onChange={(event) => setBaseOf(event.currentTarget.value)}
                          >
                            <For each={commands()}>{(one) => <option value={one.name}>{one.name}</option>}</For>
                          </select>
                        </Show>
                        <button
                          type="button"
                          class="btn tiny"
                          disabled={Boolean(busy())}
                          onClick={() => act('base', () => runStartBase(taskId, baseOf()))}
                        >
                          {busy() === 'base' ? 'Starting the base' : `Start the base of ${baseOf()}`}
                        </button>
                      </>
                    }
                  >
                    {(base) => (
                      <>
                        <span data-state={base().state}>{baseWords(base())}</span>
                        <Show when={base().termId !== null}>
                          <button
                            type="button"
                            class="btn tiny ghost"
                            aria-pressed={shown()?.title === `Output of the base of ${base().name}`}
                            onClick={() => {
                              const title = `Output of the base of ${base().name}`;
                              if (shown()?.title === title) closeShown();
                              else show({ title, termId: base().termId!, shell: false });
                            }}
                          >
                            Logs of the base
                          </button>
                        </Show>
                        <button
                          type="button"
                          class="btn tiny ghost"
                          disabled={Boolean(busy())}
                          onClick={() => act('base', () => runStopBase(taskId))}
                        >
                          {base().state === 'failed' ? 'Dismiss' : 'Stop the base'}
                        </button>
                      </>
                    )}
                  </Show>
                </div>
              </Show>

              <RunCards
                taskId={taskId}
                run={state()}
                env={held.env}
                use={held.use}
                busy={busy()}
                act={act}
                onEnv={(next) => setHeld('env', reconcile(rememberCopy(kept('env'), next), { key: 'name' }))}
                onUse={() => void loadUse(true)}
                onProblem={setProblem}
                onInstallLog={(termId) => {
                  const title = `Output of ${state().dependencies?.command ?? 'the install'}`;
                  if (shown()?.title === title) closeShown();
                  else show({ title, termId, shell: false });
                }}
              />
            </div>

            <Show when={services().length > 0 || shown()}>
              <Show
                when={shown()}
                keyed
                fallback={
                  <section class="run-out" aria-label="Output">
                    <p class="fine run-out-empty">Press the name of a service to see what it prints.</p>
                  </section>
                }
              >
                {(panel) => (
                  <section class="run-out run-log" classList={{ shell: panel.shell }} aria-label={panel.title}>
                    <div class="run-log-head">
                      <strong class="run-log-title">{panel.title}</strong>
                      <span class="fine run-log-note">
                        {panel.shell ? 'a shell inside its container' : 'follows as it prints'}
                      </span>
                      <span class="grow" />
                      <Show when={!panel.shell && panel.service && panel.service === previewed()}>
                        <a class="btn tiny ghost" href={taskHref(taskId, 'preview')}>
                          Open in Preview
                        </a>
                      </Show>
                      <button type="button" class="btn tiny ghost" onClick={() => clearOutput?.()}>
                        Clear
                      </button>
                      <button type="button" class="btn tiny ghost" onClick={closeShown}>
                        Close
                      </button>
                    </div>
                    <Suspense>
                      <TerminalView
                        taskId={taskId}
                        visible={props.visible}
                        attach={panel.termId}
                        follow={panel.shell}
                        controls={(does) => (clearOutput = does.clear)}
                      />
                    </Suspense>
                  </section>
                )}
              </Show>
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}
