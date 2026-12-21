import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { createKept } from '../core/kept';
import { taskHref } from '../app/router';
import { ago, Chip, money } from '../components/bits';
import { core } from '../core/client';
import {
  alsoSetUp,
  continueWords,
  didWords,
  GO_ON,
  hasCard,
  idleWords,
  isNear,
  isRefused,
  names,
  nearWords,
  racesWords,
  refusedWords,
  resetShort,
  ruleOf,
  ruleValue,
  ruleWords,
  stoppedWords,
  taskStatus,
  waitingWords,
  windowName,
  windowsOf,
  type TaskStatus,
  type Window,
} from '../core/agentCards';
import { planStep } from '../core/board';
import { requests, stageOfTask } from '../core/requests';
import { setSettings } from '../core/settings';
import {
  addRule,
  ALL_PROJECTS,
  defaultAgentId,
  listRules,
  projectName,
  reloadAgents,
  removeRule,
  sendPrompt,
  setBudget,
  setOnLimit,
  state,
  switchAgent,
  usageSummary,
  type AgentUsage,
  type Rule,
  type StoppedTask,
  type Task,
  type UsageSummary,
} from '../core/store';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How many tasks a card lists before "Show N more". */
const LISTED = 5;

/** Where the screen keeps, in this browser, which parts under the budget are open and which questions were put off. */
const OPEN_KEY = 'ae.agents.open';
const WAITED_KEY = 'ae.agents.waited';

function readList(key: string): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(kept) ? kept.filter((one): one is string => typeof one === 'string') : [];
  } catch {
    return [];
  }
}

function keepList(key: string, list: readonly string[]) {
  try {
    if (list.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(list));
  } catch {
    // Storage may be refused: the choice then holds while the window lives.
  }
}

/** The windows an agent was refused in that have not started again. */
const refusedOf = (agent: AgentUsage, now: number) => windowsOf(agent.limit).filter((one) => isRefused(one, now));

/** The tasks that wait, by the agent's rule, for its limit to reset. A summary kept from before the rule was known has none. */
const waitingOf = (agent: AgentUsage) => agent.waiting ?? [];

/** The tasks an agent's limit stopped that are the user's to decide: the rule waits for none of them. */
const askedOf = (agent: AgentUsage): StoppedTask[] => {
  const waiting = new Set(waitingOf(agent).map((task) => task.taskId));
  return agent.stopped.filter((task) => !waiting.has(task.taskId));
};

/** How many things a rule did a card lists. */
const DID_LISTED = 3;

/** The headline: who hit a limit, or who is working and how much was spent. */
function headline(summary: UsageSummary, now: number): string {
  const ready = summary.agents.filter((agent) => agent.available);
  const out = ready.filter((agent) => refusedOf(agent, now).length > 0);
  if (out.length > 0) {
    return `${names(out.map((agent) => agent.name))} hit ${out.length === 1 ? 'its limit' : 'their limits'}`;
  }
  if (ready.length === 0) return 'No agent is installed yet';
  const working = ready.filter((agent) => agent.working > 0).length;
  const spent = summary.today > 0 ? `${money(summary.today, summary.currency)} spent today` : 'nothing spent today';
  return `${working === 0 ? 'No agent is working' : `${working} ${working === 1 ? 'agent is' : 'agents are'} working`}, ${spent}`;
}

/** The question an agent waits on in a task, if it asked one. */
function openQuestion(task: Task): string | null {
  for (let i = task.feed.length - 1; i >= 0; i--) {
    const entry = task.feed[i]!;
    if (entry.kind === 'permission' && !entry.answered) return entry.title;
  }
  return null;
}

/** What an agent is doing in a task it works on: the step of its plan, or the last it said. */
function doing(task: Task): string {
  if (task.info.state === 'waiting_permission') {
    const question = openQuestion(task);
    return question ? `Asks before it acts: ${question}` : 'Asks before it acts.';
  }
  for (let i = task.feed.length - 1; i >= 0; i--) {
    const entry = task.feed[i]!;
    if (entry.kind === 'user') break;
    if (entry.kind === 'plan') {
      const step = planStep(entry.entries);
      if (step) return `Step ${step.at} of ${step.of}: ${step.now}`;
    }
  }
  const said = [...task.feed].reverse().find((entry) => entry.kind === 'agent');
  if (said && said.kind === 'agent') {
    const text = said.text.replace(/\s+/g, ' ').trim();
    return text.length > 160 ? `${text.slice(0, 159)}…` : text;
  }
  return `Working. Last sign of life ${ago(task.lastAt)}.`;
}

/** Which tasks come first on a card: at work, then what waits for the user, then what waits for others. */
const RANK: Record<string, number> = {
  Working: 0,
  'Asks you': 1,
  'Stopped at its limit': 2,
  'Waits for the reset': 2,
  'Checks failed': 3,
  'Jobs wait for you': 3,
  'Needs you': 3,
  'Your turn': 4,
  'Checks running': 5,
  'By hand': 6,
  'Ready to merge': 7,
  Merged: 8,
};

/** The small mark before the words of a status, in the shape the rest of the app gives it. */
function StatusMark(props: { status: TaskStatus }): JSX.Element {
  return (
    <svg
      class={`agents-mark tone-${props.status.tone}`}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      role="img"
      aria-label={props.status.words}
    >
      {props.status.mark === 'dot' && <circle cx="6" cy="6" r="3.5" fill="currentColor" />}
      {props.status.mark === 'ring' && (
        <circle cx="6" cy="6" r="3.6" fill="none" stroke="currentColor" stroke-width="1.5" />
      )}
      {props.status.mark === 'cross' && (
        <path d="M3 3l6 6M9 3L3 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      )}
      {props.status.mark === 'check' && (
        <path
          d="M2.5 6.5l2.3 2.3L9.5 3.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      )}
      {props.status.mark === 'square' && (
        <rect x="2.5" y="2.5" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4" />
      )}
      {props.status.mark === 'pencil' && (
        <path d="M2.5 9.5l.5-2 4.5-4.5 1.5 1.5L4.5 9z" fill="none" stroke="currentColor" stroke-width="1.2" />
      )}
      {props.status.mark === 'stop' && (
        <>
          <circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.5" />
          <path d="M4.2 4.2l3.6 3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        </>
      )}
    </svg>
  );
}

/** Limits, cost and who is doing what, across all projects. */
export function Agents(): JSX.Element {
  // What was read last time is shown at once; it is read again behind that.
  const [summary, setSummary] = createKept<UsageSummary | null>('agents.summary', null);
  const [problem, setProblem] = createSignal<string | null>(null);
  // The box starts with the budget that was read last time: the screen opens on what it showed, and a
  // box that stood empty until the answer came would save "no budget" when it was only clicked through.
  const kept = summary()?.budget.daily;
  const [daily, setDaily] = createSignal(kept === null || kept === undefined ? '' : String(kept));
  const [rules, setRules] = createKept<{ scope: string; rules: Rule[] }[]>('agents.rules', []);
  const [ruleText, setRuleText] = createSignal('');
  const [ruleScope, setRuleScope] = createSignal(ALL_PROJECTS);
  // The clock the limits are read against; it moves twice a minute, so a window that starts again is seen to.
  const [now, setNow] = createSignal(Date.now());
  // The parts under the budget that are open, and the stopped tasks the user chose to wait for.
  const [open, setOpen] = createSignal(readList(OPEN_KEY));
  const [waited, setWaited] = createSignal(readList(WAITED_KEY));
  // The agent whose stopped tasks are being handed on, or whose question is being answered.
  const [busy, setBusy] = createSignal<string | null>(null);
  // The cards whose whole list of tasks is shown.
  const [unfolded, setUnfolded] = createSignal<string[]>([]);

  const isOpen = (part: string) => open().includes(part);
  const toggle = (part: string) => {
    const next = isOpen(part) ? open().filter((one) => one !== part) : [...open(), part];
    setOpen(next);
    keepList(OPEN_KEY, next);
  };

  const loadRules = async () => {
    try {
      setRules((await listRules()).lists);
    } catch (error) {
      setProblem(message(error));
    }
  };
  const saveRule = async () => {
    try {
      await addRule(ruleScope(), ruleText());
      setRuleText('');
      await loadRules();
    } catch (error) {
      setProblem(message(error));
    }
  };

  const load = async () => {
    try {
      const got = await usageSummary();
      setSummary(got);
      setNow(Date.now());
      setProblem(null);
      // What is being typed is left alone; otherwise the box shows what is stored.
      if (document.activeElement?.id !== 'budget-daily')
        setDaily(got.budget.daily === null ? '' : String(got.budget.daily));
    } catch (error) {
      setProblem(message(error));
    }
  };

  // A task that is not stopped any more needs no memory of being waited for.
  createEffect(() => {
    const known = summary();
    if (!known) return;
    const stopped = new Set(known.agents.flatMap((agent) => agent.stopped.map((task) => task.taskId)));
    const still = waited().filter((id) => stopped.has(id));
    if (still.length !== waited().length) {
      setWaited(still);
      keepList(WAITED_KEY, still);
    }
  });

  onMount(() => {
    void load();
    void loadRules();
    const stop = core.onEvent((event) => {
      if (event.event === 'rules.changed') void loadRules();
      if (
        event.event === 'usage.changed' ||
        event.event === 'task.created' ||
        event.event === 'task.archived' ||
        event.event === 'task.updated' ||
        event.event === 'race.changed'
      )
        void load();
      // A turn that ended may have cost something; the state says who is working, and it changes after
      // the turn's end is told.
      if (event.event === 'task.event' && (event.data.type === 'turn_end' || event.data.type === 'state')) void load();
    });
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    onCleanup(() => {
      stop();
      clearInterval(clock);
    });
  });

  const saveDaily = () => {
    const text = daily().trim();
    const amount = text === '' ? null : Number(text.replace(',', '.'));
    if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
      setProblem('A budget is a number of dollars, zero or more.');
      return;
    }
    if (amount === (summary()?.budget.daily ?? null)) return;
    void setBudget({ daily: amount })
      .then(load)
      .catch((error) => setProblem(message(error)));
  };

  const speaksOf = (id: string) => state.agents.find((agent) => agent.id === id)?.speaks ?? 'acp';
  // What each agent spent today on each task, by task.
  const costToday = createMemo(() => new Map((summary()?.tasks ?? []).map((task) => [task.taskId, task.todayBy])));
  const spentOn = (taskId: string, agentId: string) => costToday().get(taskId)?.[agentId] ?? 0;

  /** The open tasks of an agent, each with how it stands, in the order a card lists them. */
  const tasksOf = (agent: AgentUsage) => {
    const stopped = new Set(agent.stopped.map((task) => task.taskId));
    const waiting = new Set(waitingOf(agent).map((task) => task.taskId));
    return Object.values(state.tasks)
      .filter((task) => task.info.agentId === agent.id)
      .map((task) => {
        const checks = requests[task.info.id]?.request.checks.state;
        const status = taskStatus(stageOfTask(task), {
          asks: task.info.state === 'waiting_permission',
          checksFailed: checks === 'failed',
          jobsWait: checks === 'waiting',
          stopped: stopped.has(task.info.id),
          waiting: waiting.has(task.info.id),
        });
        return { task, status };
      })
      .sort((a, b) => (RANK[a.status.words] ?? 9) - (RANK[b.status.words] ?? 9) || b.task.lastAt - a.task.lastAt);
  };

  /** Who the stopped tasks of an agent can go on with: another agent that is installed, costs money and is not stopped itself. */
  const takersFor = (agent: AgentUsage) =>
    (summary()?.agents ?? []).filter(
      (other) => other.id !== agent.id && other.available && other.spendsTokens && refusedOf(other, now()).length === 0,
    );

  /** Who an agent's rule can hand its tasks to: another agent that is installed and costs money, and the one it names now. */
  const switchTo = (agent: AgentUsage) =>
    (summary()?.agents ?? []).filter(
      (other) =>
        other.id !== agent.id &&
        ((other.available && other.spendsTokens) ||
          (agent.onLimit?.then === 'switch' && agent.onLimit.to === other.id)),
    );

  /** The agents whose limit stopped tasks the user has not put off yet, and that no rule waits for. */
  const decisions = createMemo(() =>
    (summary()?.agents ?? []).filter(
      (agent) => agent.available && askedOf(agent).some((task) => !waited().includes(task.taskId)),
    ),
  );

  /** The agents whose tasks wait, by their rule, for their limit to reset. */
  const waits = createMemo(() =>
    (summary()?.agents ?? []).filter((agent) => agent.available && waitingOf(agent).length > 0),
  );

  /** A word at the top about an agent near a limit, or one that hit a limit without stopping a task here. */
  const warnings = createMemo(() =>
    (summary()?.agents ?? [])
      .filter((agent) => agent.available && !decisions().includes(agent) && !waits().includes(agent))
      .flatMap((agent) => {
        const windows = windowsOf(agent.limit);
        const refused = windows.find((one) => isRefused(one, now()));
        if (refused) return [{ agent, words: refusedWords(agent.name, refused, now()) }];
        const near = windows.filter((one) => isNear(one, now())).sort((a, b) => (b.used ?? 0) - (a.used ?? 0))[0];
        return near ? [{ agent, words: nearWords(agent.name, near, now()) }] : [];
      }),
  );

  const goOn = async (agent: AgentUsage, to: AgentUsage, tasks: readonly { taskId: string }[]) => {
    setBusy(agent.id);
    setProblem(null);
    try {
      for (const stopped of tasks) {
        await switchAgent(stopped.taskId, to.id);
        await sendPrompt(stopped.taskId, GO_ON);
      }
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(null);
      void load();
    }
  };

  const wait = (agent: AgentUsage) => {
    const next = [...new Set([...waited(), ...askedOf(agent).map((task) => task.taskId)])];
    setWaited(next);
    keepList(WAITED_KEY, next);
  };

  const setRule = (agent: AgentUsage, value: string) => {
    setProblem(null);
    void setOnLimit(agent.id, ruleOf(value))
      .catch((error) => setProblem(message(error)))
      .finally(() => void load());
  };

  const startWith = async (agent: AgentUsage) => {
    setBusy(agent.id);
    setProblem(null);
    try {
      await setSettings({ defaultAgent: agent.id });
      await reloadAgents();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(null);
    }
  };

  const ruleCount = () => rules().reduce((count, list) => count + list.rules.length, 0);

  return (
    <main class="page agents">
      <div class="page-inner agents-inner">
        <div class="agents-head">
          <h1 class="headline">{summary() ? headline(summary()!, now()) : 'Reading what the agents cost'}</h1>
          <p class="soft">Limits, cost and who is doing what, across all projects.</p>
        </div>
        <Show when={problem()}>
          <p class="banner danger flush" role="alert">
            <span class="grow">{problem()}</span>
            <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
              Dismiss
            </button>
          </p>
        </Show>

        <Show when={summary()}>
          {(known) => (
            <>
              <Show when={decisions().length > 0 || waits().length > 0 || warnings().length > 0}>
                <div class="agents-asks">
                  <For each={decisions()}>
                    {(agent) => {
                      const asked = () => askedOf(agent);
                      const resets = () => {
                        const all = asked().map((task) => task.resetsAt);
                        return all.includes(null) ? null : Math.max(...(all as number[]));
                      };
                      const words = () => stoppedWords(agent.name, asked(), resets(), now());
                      return (
                        <section class="agents-ask decide" aria-label={`${agent.name} hit its limit`}>
                          <span class="agents-ask-sign" aria-hidden="true">
                            !
                          </span>
                          <p class="agents-ask-words">
                            <strong>{words().said}</strong> <span class="soft">{words().when}</span>
                          </p>
                          <div class="agents-ask-actions">
                            <For
                              each={takersFor(agent).slice(0, 2)}
                              fallback={<span class="soft">No other agent can go on with them now.</span>}
                            >
                              {(to) => (
                                <button
                                  type="button"
                                  class="btn small"
                                  disabled={busy() !== null}
                                  onClick={() => void goOn(agent, to, asked())}
                                >
                                  {continueWords(asked().length, to.name)}
                                </button>
                              )}
                            </For>
                            <button
                              type="button"
                              class="btn small ghost"
                              disabled={busy() !== null}
                              onClick={() => wait(agent)}
                            >
                              Wait
                            </button>
                          </div>
                        </section>
                      );
                    }}
                  </For>
                  <For each={waits()}>
                    {(agent) => {
                      const words = () => waitingWords(agent.name, waitingOf(agent), now());
                      return (
                        <section class="agents-ask decide" aria-label={`${agent.name} waits for its limit to reset`}>
                          <span class="agents-ask-sign" aria-hidden="true">
                            !
                          </span>
                          <p class="agents-ask-words">
                            <strong>{words().said}</strong> <span class="soft">{words().when}</span>
                          </p>
                          <div class="agents-ask-actions">
                            <For each={takersFor(agent).slice(0, 2)}>
                              {(to) => (
                                <button
                                  type="button"
                                  class="btn small"
                                  disabled={busy() !== null}
                                  onClick={() => void goOn(agent, to, waitingOf(agent))}
                                >
                                  {continueWords(waitingOf(agent).length, to.name)} now
                                </button>
                              )}
                            </For>
                          </div>
                        </section>
                      );
                    }}
                  </For>
                  <For each={warnings()}>
                    {(warning) => {
                      const taker = () => takersFor(warning.agent)[0];
                      const starter = () => state.agents.find((agent) => agent.id === defaultAgentId());
                      return (
                        <p class="agents-ask" role="status">
                          <span class="agents-ask-sign" aria-hidden="true">
                            !
                          </span>
                          <span class="agents-ask-words">
                            <strong>{warning.words.said}</strong>{' '}
                            <span class="soft">
                              {warning.words.when}
                              <Show when={starter() && starter()!.id !== warning.agent.id}>
                                {' '}
                                New tasks start with {starter()!.name}.
                              </Show>
                            </span>
                          </span>
                          <Show when={defaultAgentId() === warning.agent.id && taker()}>
                            <button
                              type="button"
                              class="btn small"
                              disabled={busy() !== null}
                              onClick={() => void startWith(taker()!)}
                            >
                              Start new tasks with {taker()!.name}
                            </button>
                          </Show>
                        </p>
                      );
                    }}
                  </For>
                </div>
              </Show>

              <div class="agents-cards">
                <For each={known().agents.filter(hasCard)}>
                  {(agent) => {
                    const terminal = () => speaksOf(agent.id) === 'terminal';
                    const counted = () => agent.spendsTokens && !terminal();
                    const windows = () => windowsOf(agent.limit);
                    const tasks = () => tasksOf(agent);
                    const working = () =>
                      tasks().filter(
                        (one) => one.task.info.state === 'running' || one.task.info.state === 'waiting_permission',
                      );
                    const refused = () => refusedOf(agent, now()).length > 0;
                    const tag = () =>
                      agent.working > 0
                        ? { words: 'Working', tone: 'blue' }
                        : refused()
                          ? { words: 'Hit its limit', tone: 'red' }
                          : { words: 'Idle', tone: 'quiet' };
                    const shown = () => (unfolded().includes(agent.id) ? tasks() : tasks().slice(0, LISTED));
                    const races = () => racesWords(agent.racesRun, agent.racesWon);
                    const idle = () =>
                      idleWords(tasks().map((one) => ({ title: one.task.info.title, status: one.status })));
                    const rule = () => agent.onLimit ?? { then: 'ask' as const, to: null };
                    const ruleTo = () =>
                      rule().to ? (known().agents.find((one) => one.id === rule().to)?.name ?? rule().to) : null;
                    return (
                      <section class="card agents-card" aria-labelledby={`agents-${agent.id}`}>
                        <div class="agents-card-head">
                          <Chip agentId={agent.id} short={agent.short} />
                          <h2 id={`agents-${agent.id}`}>{agent.name}</h2>
                          <span class={`agents-tag tone-${tag().tone}`}>
                            <Show when={tag().tone !== 'quiet'}>
                              <span class="agents-dot" aria-hidden="true" />
                            </Show>
                            {tag().words}
                          </span>
                        </div>

                        <div class="agents-now">
                          <h3 class="agents-kicker">Now</h3>
                          <Show
                            when={working()[0]}
                            fallback={
                              <>
                                <span class="agents-now-what quiet">{idle().said}</span>
                                <span class="agents-now-more">
                                  {tasks().length > 0
                                    ? idle().when
                                    : terminal()
                                      ? 'It runs in a terminal of the task when a task picks it.'
                                      : 'It starts when a task picks it.'}
                                </span>
                              </>
                            }
                          >
                            {(first) => (
                              <>
                                <a class="agents-now-what" href={taskHref(first().task.info.id)}>
                                  {first().task.info.title}
                                </a>
                                <span class="agents-now-more">
                                  {projectName(first().task.info.projectId)} · {doing(first().task)}
                                  {working().length > 1 ? ` And ${working().length - 1} more at work.` : ''}
                                </span>
                              </>
                            )}
                          </Show>
                        </div>

                        <div class="agents-part agents-spent">
                          <div>
                            <h3 class="agents-kicker">Today</h3>
                            <div class={`agents-number ${counted() ? '' : 'none'}`}>
                              {counted() ? money(agent.today, known().currency) : '—'}
                            </div>
                          </div>
                          <div>
                            <h3 class="agents-kicker">This week</h3>
                            <div class={`agents-number week ${counted() ? '' : 'none'}`}>
                              {counted() ? money(agent.week, known().currency) : '—'}
                            </div>
                          </div>
                          <Show when={races()}>
                            <p class="agents-races">{races()}</p>
                          </Show>
                        </div>

                        <div class="agents-part agents-limits">
                          <h3 class="agents-kicker">Limits</h3>
                          <Show when={!agent.spendsTokens}>
                            <p class="agents-note">It costs nothing and has no limits: it calls no model.</p>
                          </Show>
                          <Show when={agent.spendsTokens && terminal()}>
                            <p class="agents-note">
                              A program in a terminal tells neither its limits nor what it spends.
                            </p>
                          </Show>
                          <Show when={counted() && windows().length === 0}>
                            <p class="agents-note">
                              {agent.total > 0
                                ? `${agent.name} has told no limits so far. What it spends is known from its answers.`
                                : `${agent.name} has told nothing yet. Agents tell what they spend, and some their limits, with their answers.`}
                            </p>
                          </Show>
                          <Show when={counted() && windows().length > 0}>
                            <For each={windows()}>{(one) => <LimitRow window={one} now={now()} />}</For>
                            <p class="agents-note">
                              As {agent.name} told it {ago(agent.limit!.at)}.
                            </p>
                          </Show>
                        </div>

                        <Show when={counted()}>
                          <div class="agents-part agents-rule">
                            <h3 class="agents-kicker">When it hits its limit</h3>
                            <select
                              class="select-button"
                              aria-label={`When ${agent.name} hits its limit`}
                              aria-describedby={`agents-rule-says-${agent.id}`}
                              disabled={busy() !== null}
                              onChange={(event) => setRule(agent, event.currentTarget.value)}
                            >
                              <option value="ask" selected={ruleValue(rule()) === 'ask'}>
                                Ask me
                              </option>
                              <For each={switchTo(agent)}>
                                {(to) => (
                                  <option value={`switch:${to.id}`} selected={ruleValue(rule()) === `switch:${to.id}`}>
                                    Switch by itself to {to.name}
                                  </option>
                                )}
                              </For>
                              <option value="wait" selected={ruleValue(rule()) === 'wait'}>
                                Wait for the reset
                              </option>
                            </select>
                            <p class="agents-note" id={`agents-rule-says-${agent.id}`}>
                              {ruleWords(rule(), ruleTo())}
                              {rule().then !== 'ask' && windows().length === 0
                                ? ` It acts once ${agent.name} tells it hit a limit; it has told none so far.`
                                : ''}
                            </p>
                            <Show when={(agent.ruleDid ?? []).length > 0}>
                              <ul class="agents-did" aria-label={`What the rule for ${agent.name} did`}>
                                <For each={(agent.ruleDid ?? []).slice(0, DID_LISTED)}>
                                  {(did) => (
                                    <li class={did.act === 'failed' ? 'failed' : ''}>
                                      <span>{didWords(did, now())}</span> <span class="soft">· {ago(did.at)}</span>
                                    </li>
                                  )}
                                </For>
                              </ul>
                            </Show>
                          </div>
                        </Show>

                        <div class="agents-part agents-tasks">
                          <h3 class="agents-kicker">Tasks · {tasks().length}</h3>
                          <Show when={tasks().length > 0} fallback={<p class="agents-note">No open tasks.</p>}>
                            <ul>
                              <For each={shown()}>
                                {(one) => (
                                  <li>
                                    <StatusMark status={one.status} />
                                    <a href={taskHref(one.task.info.id)}>{one.task.info.title}</a>
                                    <span class="mono soft">
                                      {counted() && spentOn(one.task.info.id, agent.id) > 0
                                        ? money(spentOn(one.task.info.id, agent.id), known().currency)
                                        : ''}
                                    </span>
                                  </li>
                                )}
                              </For>
                            </ul>
                            <Show when={tasks().length > LISTED}>
                              <button
                                type="button"
                                class="btn tiny ghost"
                                aria-expanded={unfolded().includes(agent.id)}
                                onClick={() =>
                                  setUnfolded((list) =>
                                    list.includes(agent.id)
                                      ? list.filter((id) => id !== agent.id)
                                      : [...list, agent.id],
                                  )
                                }
                              >
                                {unfolded().includes(agent.id) ? 'Show fewer' : `Show ${tasks().length - LISTED} more`}
                              </button>
                            </Show>
                          </Show>
                        </div>
                      </section>
                    );
                  }}
                </For>
              </div>

              <section class="card agents-budget" aria-labelledby="agents-budget-head">
                <h2 id="agents-budget-head">Daily budget</h2>
                <label for="budget-daily" class="soft">
                  In dollars
                </label>
                <input
                  id="budget-daily"
                  class="field mono"
                  aria-label="Daily budget, in dollars"
                  inputmode="decimal"
                  placeholder="none"
                  value={daily()}
                  onInput={(event) => setDaily(event.currentTarget.value)}
                  onBlur={saveDaily}
                  onKeyDown={(event) => event.key === 'Enter' && saveDaily()}
                />
                <label class="check">
                  <input
                    type="checkbox"
                    checked={known().budget.ask}
                    onChange={(event) => void setBudget({ ask: event.currentTarget.checked }).then(load)}
                  />
                  Ask before starting a new task once it is reached
                </label>
                <span class="agents-budget-left soft">
                  {known().budget.daily === null
                    ? `${money(known().today, known().currency)} spent today`
                    : known().today <= known().budget.daily!
                      ? `${money(known().budget.daily! - known().today, known().currency)} left today`
                      : `${money(known().today - known().budget.daily!, known().currency)} over the budget today`}
                </span>
                <span class="agents-budget-rule" aria-hidden="true" />
                <button
                  type="button"
                  class="btn tiny agents-open"
                  aria-expanded={isOpen('cost')}
                  aria-controls="agents-cost"
                  onClick={() => toggle('cost')}
                >
                  Cost by task
                </button>
                <button
                  type="button"
                  class="btn tiny agents-open"
                  aria-expanded={isOpen('rules')}
                  aria-controls="agents-rules"
                  onClick={() => toggle('rules')}
                >
                  Rules given to the agents · {ruleCount()}
                </button>
              </section>

              <Show when={isOpen('cost')}>
                <section class="stage" id="agents-cost" aria-label="Cost by task, today">
                  <div class="stage-head">
                    <h2 class="stage-title">Cost by task, today</h2>
                  </div>
                  <Show when={known().tasks.length === 0}>
                    <p class="stage-row plain">No task has cost anything today.</p>
                  </Show>
                  <For each={known().tasks}>
                    {(task) => (
                      <div class="stage-row cost-row">
                        <Show when={!task.archived} fallback={<span class="name">{task.title}</span>}>
                          <a class="name" href={taskHref(task.taskId)}>
                            {task.title}
                          </a>
                        </Show>
                        <span class="fine">
                          {projectName(task.projectId)}
                          {task.archived ? ' · archived' : ''}
                        </span>
                        <span class="cost-agents">
                          <For each={task.agents}>
                            {(id) => (
                              <Chip
                                agentId={id}
                                short={known().agents.find((one) => one.id === id)?.short ?? '··'}
                                flat
                              />
                            )}
                          </For>
                        </span>
                        <span class="mono">{money(task.today, known().currency)}</span>
                      </div>
                    )}
                  </For>
                  <Show when={known().tasks.length > 0}>
                    <div class="stage-row cost-row total">
                      <span class="name">All tasks today</span>
                      <span class="mono">{money(known().today, known().currency)}</span>
                    </div>
                  </Show>
                </section>
              </Show>

              <Show when={isOpen('rules')}>
                <section class="stage" id="agents-rules" aria-label="Rules given to the agents">
                  <div class="stage-head">
                    <h2 class="stage-title">Rules given to the agents</h2>
                    <span class="stage-note">
                      Each agent is told them with the first message of a session. Nothing is written into your
                      projects.
                    </span>
                  </div>
                  <form
                    class="stage-row rule-add"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveRule();
                    }}
                  >
                    <input
                      class="field grow"
                      aria-label="A new rule"
                      placeholder="A new rule, in one sentence"
                      value={ruleText()}
                      onInput={(event) => setRuleText(event.currentTarget.value)}
                    />
                    <select
                      class="select-button"
                      aria-label="Where the rule applies"
                      value={ruleScope()}
                      onChange={(event) => setRuleScope(event.currentTarget.value)}
                    >
                      <option value={ALL_PROJECTS}>All my projects</option>
                      <For each={state.projects}>{(project) => <option value={project.id}>{project.name}</option>}</For>
                    </select>
                    <button type="submit" class="btn small" disabled={ruleText().trim() === ''}>
                      Add the rule
                    </button>
                  </form>
                  <For each={rules()}>
                    {(list) => (
                      <For each={list.rules}>
                        {(rule) => (
                          <div class="stage-row rule-row">
                            <span class="project-tag">
                              {list.scope === ALL_PROJECTS ? 'All projects' : projectName(list.scope)}
                            </span>
                            <span class="name">{rule.text}</span>
                            <span class="fine">
                              {rule.from === 'edit' ? 'From your correction' : 'Written by hand'}, {ago(rule.at)}
                              {rule.agents.length > 0
                                ? ` · only for ${rule.agents.map((id) => known().agents.find((one) => one.id === id)?.name ?? id).join(', ')}`
                                : ''}
                            </span>
                            <button
                              type="button"
                              class="btn small ghost"
                              aria-label={`Remove the rule: ${rule.text}`}
                              onClick={() =>
                                void removeRule(list.scope, rule.id)
                                  .then(loadRules)
                                  .catch((error) => setProblem(message(error)))
                              }
                            >
                              Remove
                            </button>
                          </div>
                        )}
                      </For>
                    )}
                  </For>
                  <Show when={rules().every((list) => list.rules.length === 0)}>
                    <p class="stage-row plain">
                      No rules yet. One is offered when you rewrite a line an agent wrote, or write one above.
                    </p>
                  </Show>
                </section>
              </Show>

              <p class="fine agents-foot">
                <Show when={alsoSetUp(known().agents)}>
                  {(line) => (
                    <>
                      {line()} <a href="#/settings">Set agents up</a>.{' '}
                    </>
                  )}
                </Show>
                The numbers are what each agent reports with its answers; nothing is estimated. Inside a task the same
                numbers sit next to the agent's name.
              </p>
            </>
          )}
        </Show>
      </div>
    </main>
  );
}

/** One window of a limit: its name, when it starts again, how much is used, and a bar of that. */
function LimitRow(props: { window: Window; now: number }): JSX.Element {
  const tone = () =>
    isRefused(props.window, props.now) ? 'red' : isNear(props.window, props.now) ? 'accent' : 'plain';
  const over = () => props.window.resetsAt !== null && props.window.resetsAt <= props.now;
  return (
    <div class={`agents-window tone-${tone()}`}>
      <div class="agents-window-head">
        <span>{windowName(props.window.key)}</span>
        <Show when={props.window.resetsAt !== null}>
          <span class="soft">
            · {over() ? 'started again' : 'resets'} {resetShort(props.window.resetsAt!, props.now)}
          </span>
        </Show>
        <span class="agents-window-used mono">
          {isRefused(props.window, props.now)
            ? 'limit reached'
            : props.window.used !== null
              ? `${props.window.used}%`
              : ''}
        </span>
      </div>
      <Show when={props.window.used !== null}>
        <div
          class="agents-bar"
          role="meter"
          aria-label={windowName(props.window.key)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.min(100, props.window.used!)}
          aria-valuetext={`${props.window.used}% used`}
        >
          <span style={{ width: `${Math.min(100, props.window.used!)}%` }} />
        </div>
      </Show>
    </div>
  );
}
