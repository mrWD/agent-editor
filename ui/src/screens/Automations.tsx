import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, untrack, type JSX } from 'solid-js';
import { createKept } from '../core/kept';
import { ago, Icon, whenLabel } from '../components/bits';
import { core } from '../core/client';
import {
  byClock,
  changed,
  draftOf,
  nextWords,
  OUTCOME_WORDS,
  readsWords,
  runsWords,
  savedOf,
  startsTask,
  thenWords,
  TRIGGERS,
  whenWords,
  type Draft,
} from '../core/automations';
import {
  defaultAgentId,
  listAutomations,
  projectName,
  removeAutomation,
  runAutomationNow,
  saveAutomation,
  state,
  turnAutomation,
  type Automation,
} from '../core/store';
import { taskHref } from '../app/router';
import { automationItems } from '../menus/lists';
import { showMenu } from '../menus/show';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const agentName = (id: string) => state.agents.find((agent) => agent.id === id)?.name ?? id;
const projectsWords = (ids: string[]) => (ids.length === 0 ? 'All projects' : ids.map(projectName).join(', '));

/** Work that starts without the user: the rules on the left, the one that is open on the right. */
export function Automations(): JSX.Element {
  // What was read last time is shown at once; it is read again behind that.
  const [list, setList] = createKept<Automation[] | null>('automations', null);
  // The rule open beside the list: its id, "new" for the one being made, or null for the first.
  const [picked, setPicked] = createKept<string | null>('automations.picked', null);
  // The rule being made. It stays in the list while others are looked at, until it is made or cancelled.
  const [fresh, setFresh] = createKept<Draft | null>('automations.new', null);
  // The form of the open rule of the user's, as it is typed.
  const [draft, setDraft] = createSignal<Draft>(draftOf(null, defaultAgentId()));
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [allRuns, setAllRuns] = createSignal(false);

  const making = () => picked() === 'new' && fresh() !== null;
  const builtIns = () => (list() ?? []).filter((one) => one.builtIn);
  const own = () => (list() ?? []).filter((one) => !one.builtIn);
  /** The rule that is open, or null while a new one is made or nothing is read yet. */
  const open = createMemo<Automation | null>(() => {
    if (making()) return null;
    const all = list() ?? [];
    return all.find((one) => one.id === picked()) ?? all[0] ?? null;
  });
  const form = (): Draft => (making() ? fresh()! : draft());
  const set = (fields: Partial<Draft>) =>
    making() ? setFresh((now) => ({ ...now!, ...fields })) : setDraft((now) => ({ ...now, ...fields }));

  // The form follows the open rule: when another is opened, and when the core says the open one changed
  // while nothing in its form was typed.
  let base: Automation | null = null;
  createEffect(() => {
    const one = open();
    if (!one) return;
    const typed = base !== null && base.id === one.id && untrack(() => changed(draft(), base!, defaultAgentId()));
    if (base?.id !== one.id) setAllRuns(false);
    if (!typed) setDraft(draftOf(one, defaultAgentId()));
    base = one;
  });

  const load = async () => {
    try {
      setList((await listAutomations()).automations);
    } catch (error) {
      setProblem(message(error));
    }
  };
  onMount(() => {
    void load();
    const stop = core.onEvent((event) => {
      if (event.event === 'automations.changed') void load();
    });
    onCleanup(stop);
  });

  const act = async (work: () => Promise<unknown>) => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      await work();
      await load();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  const startNew = () => {
    if (!fresh()) setFresh(draftOf(null, defaultAgentId()));
    setPicked('new');
    setProblem(null);
  };
  const cancelNew = () => {
    setFresh(null);
    setPicked(null);
    setProblem(null);
  };

  const save = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const typed = { ...form(), agentId: form().agentId || defaultAgentId() };
      if (making()) {
        const { id } = await saveAutomation(savedOf(typed));
        setFresh(null);
        setPicked(id);
        return;
      }
      const one = open();
      if (one && !one.builtIn) await saveAutomation({ id: one.id, ...savedOf(typed) });
    });
  const turn = (one: Automation) => act(() => turnAutomation(one.id, !one.on));
  const remove = (one: Automation) =>
    act(async () => {
      await removeAutomation(one.id);
      if (picked() === one.id) setPicked(null);
    });
  const runNow = (one: Automation) => act(() => runAutomationNow(one.id));

  const toggleProject = (id: string) => {
    const now = form().projects;
    set({ projects: now.includes(id) ? now.filter((one) => one !== id) : [...now, id] });
  };

  /** The sentence of a row: what sets it off, then what it does. */
  const sentence = (when: Automation['when'], then: Automation['then']) => (
    <span class="auto-line">
      <span class="auto-when">{whenWords(when)},</span> {thenWords(when, then, agentName)}
    </span>
  );

  const item = (one: Automation) => (
    <li
      class="auto-item"
      classList={{ off: !one.on, picked: open()?.id === one.id }}
      onContextMenu={(event) =>
        showMenu(
          event,
          automationItems(
            { on: one.on, builtIn: one.builtIn, byClock: byClock(one.when) },
            { busy: busy() },
            { turn: () => turn(one), remove: () => remove(one), runNow: () => runNow(one) },
          ),
          whenWords(one.when),
        )
      }
    >
      <button
        type="button"
        class="auto-pick"
        aria-current={open()?.id === one.id ? 'true' : undefined}
        onClick={() => {
          setPicked(one.id);
          setProblem(null);
        }}
      >
        {sentence(one.when, one.then)}
        <span class="auto-meta">
          {[one.builtIn ? '' : one.name, projectsWords(one.projects), runsWords(one, Date.now(), ago)]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </button>
      <button
        type="button"
        class="auto-switch"
        aria-pressed={one.on}
        aria-label={`${whenWords(one.when)}: ${one.on ? 'on' : 'off'}`}
        title={one.on ? 'Turn off' : 'Turn on'}
        disabled={busy()}
        onClick={() => turn(one)}
      >
        <span />
      </button>
    </li>
  );

  /** The rule as one sentence, from what is typed; for a built-in one, from what it does. */
  const reads = () => {
    const one = open();
    const names = { agent: agentName, project: projectName };
    if (one?.builtIn) return readsWords(draftOf(one, defaultAgentId()), names, one.then);
    return readsWords({ ...form(), agentId: form().agentId || defaultAgentId() }, names);
  };
  const dirty = () => {
    const one = open();
    return one !== null && !one.builtIn && changed(draft(), one, defaultAgentId());
  };

  return (
    <div class="auto-screen">
      <aside class="auto-side" aria-label="Automations">
        <div class="auto-side-head">
          <h1 class="auto-title">Automations</h1>
          <Show when={list()}>
            {(all) => (
              <span class="fine">
                {all().filter((one) => one.on).length} of {all().length} on
              </span>
            )}
          </Show>
          <button type="button" class="btn small auto-new" onClick={startNew}>
            <Icon.Plus />
            New automation
          </button>
        </div>
        <p class="auto-lead">Work that starts without you. Every run that an agent does is a task on Home.</p>
        <Show when={list() !== null} fallback={<p class="fine">Reading the automations</p>}>
          <h2 class="auto-group">Built in</h2>
          <ul class="auto-list">
            <For each={builtIns()}>{item}</For>
          </ul>
          <h2 class="auto-group">Yours</h2>
          <ul class="auto-list">
            <For each={own()}>{item}</For>
            <Show when={fresh()}>
              {(made) => {
                const shown = () => savedOf({ ...made(), agentId: made().agentId || defaultAgentId() });
                return (
                  <li class="auto-item draft" classList={{ picked: making() }}>
                    <button
                      type="button"
                      class="auto-pick"
                      aria-current={making() ? 'true' : undefined}
                      onClick={startNew}
                    >
                      {sentence(shown().when, shown().then)}
                      <span class="auto-meta auto-unsaved">New · not saved yet</span>
                    </button>
                    <span class="fine">Draft</span>
                  </li>
                );
              }}
            </Show>
          </ul>
          <Show when={own().length === 0 && !fresh()}>
            <p class="fine">None of your own yet. New automation makes one.</p>
          </Show>
        </Show>
        <p class="fine auto-side-foot">
          The core looks at what is due about once a minute, and asks GitHub, GitLab, Linear and Jira for new issues
          every five minutes. An automation never does what you could not do by hand.
        </p>
      </aside>

      <main class="page auto-main">
        <Show when={making() || open()}>
          <form
            class="auto-detail"
            aria-labelledby="auto-detail-title"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div class="auto-scroll">
              <Show when={problem()}>
                <p class="banner danger flush" role="alert">
                  <span class="grow">{problem()}</span>
                  <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
                    Dismiss
                  </button>
                </p>
              </Show>
              <div class="auto-detail-head">
                <h2 id="auto-detail-title">{making() ? 'New automation' : whenWords(open()!.when)}</h2>
                <Show when={open()?.builtIn}>
                  <span class="tag">Built in</span>
                </Show>
                <Show when={!open()?.builtIn}>
                  <label for="auto-name" class="auto-name-label">
                    Name
                  </label>
                  <input
                    id="auto-name"
                    class="field"
                    placeholder="Update dependencies"
                    value={form().name}
                    onInput={(event) => set({ name: event.currentTarget.value })}
                  />
                </Show>
              </div>

              <Show when={open()}>
                {(one) => (
                  <div class="auto-status">
                    <span classList={{ 'auto-on': one().on }}>{one().on ? 'On' : 'Off'}</span>
                    <span>{runsWords(one(), Date.now(), ago)}</span>
                    <Show when={one().nextRun}>{(at) => <span>Next: {nextWords(at(), Date.now())}</span>}</Show>
                    <span class="grow" />
                    <Show when={byClock(one().when)}>
                      <button type="button" class="btn small" disabled={busy()} onClick={() => runNow(one())}>
                        Run now
                      </button>
                    </Show>
                    <button type="button" class="btn small" disabled={busy()} onClick={() => turn(one())}>
                      {one().on ? 'Turn off' : 'Turn on'}
                    </button>
                    <Show when={!one().builtIn}>
                      <button
                        type="button"
                        class="btn small ghost auto-remove"
                        disabled={busy()}
                        onClick={() => remove(one())}
                      >
                        Remove
                      </button>
                    </Show>
                  </div>
                )}
              </Show>

              <Show
                when={open()?.builtIn && open()}
                fallback={<Steps form={form()} set={set} toggle={toggleProject} />}
              >
                {(one) => <BuiltInSteps one={one()} />}
              </Show>

              <Show when={open()}>
                {(one) => <WhatItDid one={one()} all={allRuns()} showAll={() => setAllRuns(true)} />}
              </Show>
            </div>
            <div class="auto-bar">
              <span class="fine">Reads</span>
              <span class="auto-reads">{reads()}</span>
              <Show when={making()}>
                <button type="button" class="btn ghost" onClick={cancelNew}>
                  Cancel
                </button>
                <button type="submit" class="btn primary" disabled={busy()}>
                  Create and turn on
                </button>
              </Show>
              <Show when={open() && !open()!.builtIn}>
                <button
                  type="button"
                  class="btn ghost"
                  disabled={!dirty()}
                  onClick={() => setDraft(draftOf(open(), defaultAgentId()))}
                >
                  Undo changes
                </button>
                <button type="submit" class="btn primary" disabled={busy() || !dirty()}>
                  Save changes
                </button>
              </Show>
            </div>
          </form>
        </Show>
      </main>
    </div>
  );
}

/** The three steps of a rule of the user's: what starts it, where, and what it does. */
function Steps(props: { form: Draft; set: (fields: Partial<Draft>) => void; toggle: (id: string) => void }) {
  const trigger = () => props.form.trigger;
  const agents = () => state.agents.filter((agent) => agent.available);
  const chosen = () => props.form.agentId || defaultAgentId();
  return (
    <ol class="auto-steps">
      <li class="auto-step">
        <span class="auto-step-no" aria-hidden="true">
          1
        </span>
        <section class="auto-step-box" aria-labelledby="auto-step-when">
          <div class="auto-step-head">
            <h3 id="auto-step-when">When</h3>
            <span class="fine">What starts it</span>
          </div>
          <div class="auto-choices" role="radiogroup" aria-labelledby="auto-step-when">
            <For each={TRIGGERS}>
              {(one) => (
                <label class="auto-choice" classList={{ on: trigger() === one.kind }}>
                  <input
                    type="radio"
                    name="auto-trigger"
                    value={one.kind}
                    checked={trigger() === one.kind}
                    onChange={() => props.set({ trigger: one.kind })}
                  />
                  {one.words}
                </label>
              )}
            </For>
          </div>
          <Show when={trigger() === 'daily' || trigger() === 'weekdays'}>
            <div class="auto-field">
              <label for="auto-at" class="auto-field-name">
                Time of day
              </label>
              <input
                id="auto-at"
                class="field mono narrow"
                type="time"
                value={props.form.at}
                onInput={(event) => props.set({ at: event.currentTarget.value })}
              />
              <span class="fine">
                on your clock, once a day{trigger() === 'weekdays' ? ', Monday to Friday' : ''}. If the editor is closed
                then, it runs when it opens later that day.
              </span>
            </div>
          </Show>
          <Show when={trigger() === 'issueLabeled'}>
            <div class="auto-field">
              <label for="auto-label" class="auto-field-name">
                Label
              </label>
              <input
                id="auto-label"
                class="field mono narrow"
                value={props.form.label}
                onInput={(event) => props.set({ label: event.currentTarget.value })}
              />
              <span class="fine">on a new issue from GitHub, GitLab, Linear or Jira</span>
            </div>
          </Show>
          <Show when={trigger() === 'requestOpened'}>
            <p class="fine auto-hint">When you open a merge request for a task here.</p>
          </Show>
          <Show when={trigger() === 'merged'}>
            <p class="fine auto-hint">When a task's merge request is merged, here or on the code host.</p>
          </Show>
        </section>
      </li>

      <li class="auto-step">
        <span class="auto-step-no" aria-hidden="true">
          2
        </span>
        <section class="auto-step-box" aria-labelledby="auto-step-where">
          <div class="auto-step-head">
            <h3 id="auto-step-where">Only if</h3>
            <span class="fine">With no project ticked it runs in every project, also ones you add later</span>
          </div>
          <div class="auto-field auto-field-wrap" role="group" aria-labelledby="auto-in">
            <span id="auto-in" class="auto-field-name">
              In which projects
            </span>
            <div class="auto-projects">
              <For each={state.projects}>
                {(project) => (
                  <label class="check">
                    <input
                      type="checkbox"
                      checked={props.form.projects.includes(project.id)}
                      onChange={() => props.toggle(project.id)}
                    />
                    {project.name}
                  </label>
                )}
              </For>
            </div>
          </div>
        </section>
      </li>

      <li class="auto-step">
        <span class="auto-step-no" aria-hidden="true">
          3
        </span>
        <section class="auto-step-box" aria-labelledby="auto-step-do">
          <div class="auto-step-head">
            <h3 id="auto-step-do">Do</h3>
            <span class="fine">
              {startsTask(trigger()) ? 'Start a task, as you would by hand' : 'Act on the task of the request'}
            </span>
          </div>
          <Show
            when={startsTask(trigger())}
            fallback={
              <div class="auto-choices" role="radiogroup" aria-labelledby="auto-step-do">
                <For
                  each={[
                    { which: 'all' as const, words: 'Run the checks of the task' },
                    { which: 'e2e' as const, words: 'Start the end-to-end tests of the task' },
                  ]}
                >
                  {(one) => (
                    <label class="auto-choice" classList={{ on: props.form.which === one.which }}>
                      <input
                        type="radio"
                        name="auto-which"
                        value={one.which}
                        checked={props.form.which === one.which}
                        onChange={() => props.set({ which: one.which })}
                      />
                      {one.words}
                    </label>
                  )}
                </For>
              </div>
            }
          >
            <div class="auto-field">
              <label for="auto-agent" class="auto-field-name">
                Start a task with
              </label>
              <select
                id="auto-agent"
                class="select-button icon-agent"
                value={chosen()}
                onChange={(event) => props.set({ agentId: event.currentTarget.value })}
              >
                <For each={agents()}>{(agent) => <option value={agent.id}>{agent.name}</option>}</For>
              </select>
              <span class="fine">
                {trigger() === 'issueLabeled' ? "in the issue's project" : 'in each project it is for'}
              </span>
            </div>
            <label for="auto-text" class="auto-text-label">
              {trigger() === 'issueLabeled' ? 'What to tell it after the issue itself' : 'What to tell it'}
            </label>
            <textarea
              id="auto-text"
              class="git-message auto-text"
              rows="2"
              placeholder={
                trigger() === 'issueLabeled'
                  ? 'Reproduce it and write a failing test'
                  : 'Update the dependencies and say what changed'
              }
              value={props.form.text}
              onInput={(event) => props.set({ text: event.currentTarget.value })}
            />
            <Show when={state.agents.find((agent) => agent.id === chosen())?.spendsTokens}>
              <p class="fine auto-hint">Each run spends tokens on your account, like a task you start yourself.</p>
            </Show>
          </Show>
        </section>
      </li>
    </ol>
  );
}

/** The steps of a built-in rule, as words: what it does is fixed; it is only turned on and off. */
function BuiltInSteps(props: { one: Automation }) {
  const merged = () => props.one.when.kind === 'merged';
  return (
    <ol class="auto-steps">
      <li class="auto-step">
        <span class="auto-step-no" aria-hidden="true">
          1
        </span>
        <section class="auto-step-box" aria-labelledby="auto-step-when">
          <div class="auto-step-head">
            <h3 id="auto-step-when">When</h3>
            <span class="fine">What starts it</span>
          </div>
          <p class="auto-fixed">
            {merged()
              ? "A task's merge request is merged, here or on the code host"
              : 'You open a merge request for a task here'}
          </p>
        </section>
      </li>
      <li class="auto-step">
        <span class="auto-step-no" aria-hidden="true">
          2
        </span>
        <section class="auto-step-box" aria-labelledby="auto-step-where">
          <div class="auto-step-head">
            <h3 id="auto-step-where">Only if</h3>
          </div>
          <p class="auto-fixed">{projectsWords(props.one.projects)}</p>
        </section>
      </li>
      <li class="auto-step">
        <span class="auto-step-no" aria-hidden="true">
          3
        </span>
        <section class="auto-step-box" aria-labelledby="auto-step-do">
          <div class="auto-step-head">
            <h3 id="auto-step-do">Do</h3>
          </div>
          <Show
            when={props.one.then.kind === 'cleanUp'}
            fallback={
              <>
                <p class="auto-fixed">Start the end-to-end tests of the task.</p>
                <p class="fine auto-hint">
                  While the processor is over your limit they wait, and start when it is less busy.
                </p>
              </>
            }
          >
            <p class="auto-fixed">Archive the task and delete its working copy and branch.</p>
            <p class="fine auto-hint">
              It holds back when files are not committed, and says so in the task: nothing that is nowhere else is
              deleted.
            </p>
          </Show>
          <p class="fine auto-hint">
            A built-in automation is turned on and off; what it does stays as it is. Both are off until you turn them
            on.
          </p>
        </section>
      </li>
    </ol>
  );
}

/** The runs of a rule, newest first, with the tasks each started or acted on. */
function WhatItDid(props: { one: Automation; all: boolean; showAll: () => void }) {
  const FIRST = 8;
  const runs = () => (props.all ? props.one.runs : props.one.runs.slice(0, FIRST));
  return (
    <section class="auto-did" aria-labelledby="auto-did-title">
      <div class="auto-step-head">
        <h3 id="auto-did-title">What it did</h3>
        <span class="fine">Every run of the last 7 days, and the 10 before them</span>
      </div>
      <Show
        when={props.one.runs.length > 0}
        fallback={
          <p class="fine">
            {props.one.lastRun
              ? `Ran ${ago(props.one.lastRun)}${props.one.lastNote ? `: ${props.one.lastNote}` : ''}`
              : 'It has not run yet.'}
          </p>
        }
      >
        <ul class="auto-runs">
          <For each={runs()}>
            {(run) => (
              <li class="auto-run">
                <span class={`auto-outcome ${run.outcome}`}>{OUTCOME_WORDS[run.outcome]}</span>
                <span class="auto-run-at">{whenLabel(run.at)}</span>
                <span class="auto-run-note">
                  {run.note}
                  <Show when={run.byHand}>
                    <span class="fine"> · run by hand</span>
                  </Show>
                </span>
                <For each={run.tasks.filter((id) => state.tasks[id])}>
                  {(id) => (
                    <a class="btn tiny auto-open-task" href={taskHref(id)}>
                      Open “{state.tasks[id]?.info.title}”
                    </a>
                  )}
                </For>
              </li>
            )}
          </For>
        </ul>
        <Show when={!props.all && props.one.runs.length > FIRST}>
          <button type="button" class="btn tiny ghost" onClick={() => props.showAll()}>
            Show all {props.one.runs.length}
          </button>
        </Show>
      </Show>
    </section>
  );
}
