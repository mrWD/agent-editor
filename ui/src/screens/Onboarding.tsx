import { createEffect, createSignal, For, Match, on, onCleanup, Show, Switch, type JSX } from 'solid-js';
import { go } from '../app/router';
import { Chip, money } from '../components/bits';
import { BitbucketForm, createBitbucketForm } from '../components/BitbucketConnect';
import { createJiraForm, JiraFields } from '../components/JiraConnect';
import { Tour, TourArrow, TourKeys, TourParts, TourWaiting } from '../components/Tour';
import { core } from '../core/client';
import {
  agentFrom,
  finishOnboarding,
  firstTurnOver,
  getFirstRun,
  glanceAt,
  issuesHints,
  lastHint,
  offersFor,
  onboardingOpen,
  partOf,
  reviewHints,
  setOnboardingOpen,
  setOnboardingWaits,
  setupCount,
  tasksHints,
  waitingWords,
  type Found,
  type Glance,
  type Offer,
  type SetupStage,
  type Stage,
} from '../core/onboarding';
import { saveAgent, tryAgent, type Tried } from '../core/settings';
import { chooseFolder, shellMark } from '../core/shell';
import {
  addProject,
  integrationsStatus,
  isByHand,
  jiraAccount,
  linearAccount,
  reloadAgents,
  setLinearKey,
  state,
  usageSummary,
  type AgentDef,
  type Integrations,
  type ToolState,
} from '../core/store';
import { PARTS } from '../core/tour';

/** The dialogs of the first run; the other stages are parts of the tour. */
const isSetup = (stage: Stage): stage is SetupStage => stage === 'agents' || stage === 'code' || stage === 'tracker';

const GROUPS: { id: Offer['preset']['group']; title: string; about?: string }[] = [
  {
    id: 'terminal',
    title: 'Programs found on this computer',
    about: 'Command-line agents you already have. Each runs in a terminal inside the task, as you use it yourself.',
  },
  {
    id: 'protocol',
    title: 'More agents that speak the protocol',
    about:
      'Their edits, questions and cost show in the conversation, as with the agents above. From the registry of the Agent Client Protocol.',
  },
  { id: 'key', title: 'With an API key' },
  {
    id: 'models',
    title: 'Models of other makers',
    about: 'DeepSeek, Kimi, GLM, Qwen, MiniMax and whatever OpenRouter passes on to, each with a key of yours.',
  },
  { id: 'local', title: 'A model of your own' },
];
/** The groups further down the agents' dialog that its foot points to, so they are not missed. */
const ALSO: Offer['preset']['group'][] = ['key', 'models', 'local'];
/** How many agents of a group are listed before "Show all". */
const SHOWN_AT_FIRST = 4;

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The first run. Agents and code are connected first, in two dialogs back to
 * back; then hints on Home show where a task starts, and pressing Start moves
 * them on. Once the first task's agent has had its first turn, hints in that
 * task show how it is reviewed. Then the tracker is connected, hints on Issues
 * show where the issues are, and the last hint shows where all of it is played
 * again. Hints about something that was not connected are left out. Closing a
 * dialog puts the whole first run aside for good; Settings brings it back.
 */
export function Onboarding(): JSX.Element {
  const [stage, setStage] = createSignal<Stage>('agents');
  /** Set by "Skip the tour": no more hints in this run, only the dialog of the setup that is left. */
  const [hintsOff, setHintsOff] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  let dialog: HTMLElement | undefined;

  // The first time the editor is opened, the first run starts by itself.
  createEffect(() => {
    if (state.ready && state.app && state.app.onboarded === false) setOnboardingOpen(true);
  });
  // Another window finished it, or brought it back.
  const stop = core.onEvent((event) => {
    if (event.event === 'onboarding.changed') setOnboardingOpen(event.data.done !== true);
  });
  onCleanup(stop);

  /** Does one thing at a time and says what went wrong. */
  const act = async (work: () => Promise<void>) => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(false);
    }
  };

  // ----- trackers and code hosts -----

  const [services, setServices] = createSignal<Integrations | null>(null);
  const [linearKey, setLinearKeyText] = createSignal('');
  const [linearName, setLinearName] = createSignal<string | null>(null);
  const [jiraName, setJiraName] = createSignal<string | null>(null);
  /** The form for Jira asks for three things: it opens when asked for, so the step stays short. */
  const [jiraOpen, setJiraOpen] = createSignal(false);
  const lookAtServices = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const now = await integrationsStatus();
      setServices(now);
      if (now.linear.hasKey && linearName() === null) {
        // Says whose key it is, which is also the proof that the key works.
        const account = await linearAccount().catch(() => null);
        setLinearName(account?.name ?? account?.workspace ?? null);
      }
      if (now.jira.connected && jiraName() === null) {
        setJiraName((await jiraAccount().catch(() => null))?.name ?? null);
      }
    });

  // A Jira that does not take what was typed is not kept: the core asks it first.
  const jira = createJiraForm((connect) =>
    act(async () => {
      await connect();
      setServices(await integrationsStatus());
      setJiraName((await jiraAccount().catch(() => null))?.name ?? null);
    }),
  );

  /** Bitbucket has no program of its own to sign in with: it is connected here, once its form is asked for. */
  const [bitbucketOpen, setBitbucketOpen] = createSignal(false);
  const bitbucket = createBitbucketForm((connect) =>
    act(async () => {
      await connect();
      setServices(await integrationsStatus());
    }),
  );

  const connectLinear = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const key = linearKey().trim();
      if (key === '') throw new Error('Paste a Linear API key first');
      await setLinearKey(key);
      try {
        const account = await linearAccount();
        setLinearName(account.name ?? account.workspace ?? 'your account');
      } catch (error) {
        // A key Linear does not take is not kept.
        await setLinearKey(null);
        throw new Error(`Linear did not take the key: ${said(error)}`, { cause: error });
      }
      setLinearKeyText('');
      setServices(await integrationsStatus());
    });

  const connected = (tool: ToolState) => tool.installed && tool.signedIn;
  const hosts = () => {
    const known = services();
    if (!known) return [];
    return [connected(known.github) ? 'GitHub' : null, connected(known.gitlab) ? 'GitLab' : null].filter(
      (name): name is string => name !== null,
    );
  };

  // ----- agents -----

  const [found, setFound] = createSignal<Found | null>(null);
  /** The ready-made agent whose form is open. */
  const [adding, setAdding] = createSignal<string | null>(null);
  const [typed, setTyped] = createSignal<Record<string, string>>({});
  const [tried, setTried] = createSignal<Record<string, Tried | 'trying'>>({});
  /** The agents added here, by the ready-made one they came from. */
  const [added, setAdded] = createSignal<Record<string, string>>({});
  const offers = () => (found() ? offersFor(found()!) : []);
  /** The groups whose every agent is listed, not only the first few. */
  const [unfolded, setUnfolded] = createSignal<string[]>([]);
  const inGroup = (group: string) => offers().filter((offer) => offer.preset.group === group);
  const listed = (group: string) => {
    const all = inGroup(group);
    // One that was added, or whose form is open, stays in view whatever the fold.
    return unfolded().includes(group)
      ? all
      : all.filter(
          (offer, index) => index < SHOWN_AT_FIRST || added()[offer.preset.id] || adding() === offer.preset.id,
        );
  };
  const agents = () => state.agents;

  const openForm = (offer: Offer) => {
    setProblem(null);
    setTyped(Object.fromEntries(offer.preset.asks.map((ask) => [ask.id, ask.value ?? ''])));
    setAdding(offer.preset.id);
  };

  const add = (offer: Offer) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const made = agentFrom(offer.preset, typed(), offer.program ?? undefined);
      if ('problem' in made) throw new Error(made.problem);
      const saved = await saveAgent(made.agent);
      await reloadAgents();
      setAdded((now) => ({ ...now, [offer.preset.id]: saved.saved }));
      setAdding(null);
    });

  const tryIt = async (agent: AgentDef) => {
    setTried((now) => ({ ...now, [agent.id]: 'trying' }));
    try {
      const result = await tryAgent(agent.id);
      setTried((now) => ({ ...now, [agent.id]: result }));
    } catch (error) {
      setTried((now) => ({ ...now, [agent.id]: { ok: false, problem: said(error) } }));
    }
  };

  const agentTag = (agent: AgentDef) => {
    if (!agent.available) return 'Not installed';
    if (agent.speaks === 'terminal') return 'In a terminal';
    // That its program is here does not say that it answers: only a try does.
    const result = tried()[agent.id];
    return result && result !== 'trying' && result.ok ? 'Works' : 'Installed';
  };

  // ----- a project -----

  const [folder, setFolder] = createSignal('');
  const [glance, setGlance] = createSignal<Glance | null>(null);
  const inApp = () => shellMark() !== null;

  const lookAtProject = (projectId: string) => glanceAt(projectId).then(setGlance, () => setGlance(null));

  const addFolder = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const path = folder().trim();
      if (path === '') throw new Error('Give the folder of a project');
      const project = await addProject(path);
      setFolder('');
      await lookAtProject(project.id);
    });

  const pick = () =>
    act(async () => {
      const path = await chooseFolder();
      if (path) setFolder(path);
    });

  // ----- what each part of the tour has to show -----

  const ready = () => agents().filter((agent) => agent.available);
  /** Something on Home to point at: an agent that is ready, or a project. */
  const hasTasks = () => ready().length > 0 || state.projects.length > 0;
  /** The trackers of the user's own that are connected. */
  const trackers = () => [
    ...(services()?.linear.hasKey ? ['Linear'] : []),
    ...(services()?.jira.connected ? ['Jira'] : []),
  ];
  /** Something on Issues to point at: Linear, Jira, or a code host whose issues are listed there. */
  const hasIssues = () => trackers().length > 0 || hosts().length > 0;

  /** The day's budget in words, read as the hints on Home begin: `null` with none set, `undefined` until known. */
  const [budget, setBudget] = createSignal<string | null | undefined>(undefined);
  const tasksSteps = () =>
    tasksHints({ agents: agents(), projects: state.projects.length, glance: glance(), budget: budget() });

  /** The task the hints on Home started: the review is played in it. */
  const [firstTask, setFirstTask] = createSignal<string | null>(null);
  /** True once that task's first turn is over: from then on the review is under way, whatever the agent does next. */
  const [reviewing, setReviewing] = createSignal(false);
  /** How long the first turn took from Start, and whether it stopped to ask rather than ended. */
  const [took, setTook] = createSignal<number | null>(null);
  const [asked, setAsked] = createSignal(false);
  /** What the folder of the task's project holds. */
  const [reviewGlance, setReviewGlance] = createSignal<Glance | null>(null);
  /** The tasks there were when the hints on Home began: a new one is the one Start started. */
  let before = new Set<string>();

  const reviewed = () => {
    const id = firstTask();
    return id ? state.tasks[id] : undefined;
  };
  const agentName = (agentId: string) => agents().find((agent) => agent.id === agentId)?.name ?? agentId;
  const reviewSteps = () => {
    const task = reviewed();
    if (!task) return [];
    return reviewHints({
      taskId: task.info.id,
      agent: isByHand(task) ? null : agentName(task.info.agentId),
      project: state.projects.find((project) => project.id === task.info.projectId)?.name ?? 'The project',
      glance: reviewGlance(),
      changed: task.changed.length,
      took: took(),
      asked: asked(),
      waits: task.info.state === 'idle' || task.info.state === 'waiting_permission',
    });
  };

  /** Whether the hints on Issues come before the last hint, or are left out. */
  const [issueHints, setIssueHints] = createSignal(true);
  const issuesSteps = () => [
    ...(issueHints() ? issuesHints({ trackers: trackers(), hosts: hosts() }) : []),
    lastHint(),
  ];

  // ----- moving through the first run -----

  const close = () => void finishOnboarding().catch((error) => setProblem(said(error)));
  /** The end of the first run: the editor is there to work in. */
  const finish = () => {
    go('#/');
    close();
  };

  /** From the code's dialog to the hints on Home, when there is something to point at. */
  const toTasks = () => {
    if (hintsOff() || tasksSteps().length === 0) return setStage('tracker');
    before = new Set(Object.keys(state.tasks).filter((id) => state.tasks[id]));
    setBudget(undefined);
    void usageSummary().then(
      (usage) => setBudget(usage.budget.daily === null ? null : money(usage.budget.daily, usage.currency)),
      () => setBudget(undefined),
    );
    setStage('tasks');
  };
  /** From the tracker's dialog to the hints on Issues (or only the last hint), or out when the hints are off. */
  const toIssues = (withHints: boolean) => {
    if (hintsOff()) return finish();
    setIssueHints(withHints && hasIssues());
    setStage('issues');
  };
  /** "Skip the tour": no more hints. The tracker's dialog still comes if it is ahead; else the first run is over. */
  const skipTour = () => {
    setHintsOff(true);
    if (stage() === 'issues') finish();
    else setStage('tracker');
  };

  // Pressing Start on Home starts a task: the tour goes on to the review of it, whichever hint was up.
  createEffect(() => {
    if (!onboardingOpen() || stage() !== 'tasks') return;
    const fresh = Object.keys(state.tasks).find((id) => state.tasks[id] && !before.has(id));
    if (!fresh) return;
    setFirstTask(fresh);
    setReviewing(false);
    setTook(null);
    setStage('review');
  });
  // While the review waits for the first turn, the task behind it is the user's, keys and all.
  createEffect(() => setOnboardingWaits(onboardingOpen() && stage() === 'review' && !reviewing()));
  onCleanup(() => setOnboardingWaits(false));
  // With nothing left on Home to point at, the hints there have nothing to say.
  createEffect(() => {
    if (onboardingOpen() && stage() === 'tasks' && tasksSteps().length === 0) setStage('tracker');
  });
  // The review waits for the task's first turn to end; a task that is gone has nothing to review.
  createEffect(() => {
    if (!onboardingOpen() || stage() !== 'review' || reviewing()) return;
    const task = reviewed();
    if (!task) {
      setStage('tracker');
      return;
    }
    if (!firstTurnOver(task)) return;
    setTook(Date.now() - task.info.createdAt);
    setAsked((task.turnsOver ?? 0) === 0 && task.info.state === 'waiting_permission');
    setReviewing(true);
    void glanceAt(task.info.projectId).then(setReviewGlance, () => setReviewGlance(null));
  });

  // What a dialog shows is read as it opens, and again when the first run is opened anew.
  createEffect(
    on([onboardingOpen, stage], ([open, at]) => {
      if (!open || !isSetup(at)) return;
      setProblem(null);
      if (at === 'tracker' || at === 'code') void lookAtServices();
      if (at === 'agents') {
        void getFirstRun().then(
          (first) => setFound(first.programs),
          (error) => setProblem(said(error)),
        );
      }
      if (at === 'code' && glance() === null && state.projects[0]) void lookAtProject(state.projects[0].id);
      // Each dialog starts at its heading, for the eye and for a screen reader alike.
      queueMicrotask(() => dialog?.querySelector<HTMLElement>('[data-step-title]')?.focus());
    }),
  );
  createEffect(
    on(onboardingOpen, (open) => {
      if (!open) return;
      setStage('agents');
      setHintsOff(false);
      setFirstTask(null);
      setReviewing(false);
      setIssueHints(true);
    }),
  );

  /** Keeps the keyboard inside the dialog, and lets Escape put the first run aside. */
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab' || !dialog) return;
    const inside = [...dialog.querySelectorAll<HTMLElement>('button, [href], input, select, textarea')].filter(
      (element) => !element.hasAttribute('disabled') && element.tabIndex !== -1,
    );
    const [first, last] = [inside[0], inside[inside.length - 1]];
    if (!first || !last) return;
    const at = document.activeElement;
    if (event.shiftKey && (at === first || !dialog.contains(at))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (at === last || !dialog.contains(at))) {
      event.preventDefault();
      first.focus();
    }
  };

  // A press beside the dialog leaves the keyboard on nothing at all: Escape and Tab still mean the dialog.
  // While the hints are up the dialog is not there, and they look after their own keys.
  const outside = (event: KeyboardEvent) => {
    // A key the hints or the dialog itself already took is not taken twice: Escape that ended the hints
    // has just brought the dialog back, and must not put it aside in the same breath.
    if (event.defaultPrevented) return;
    if (!onboardingOpen() || !isSetup(stage()) || !dialog || dialog.contains(event.target as Node)) return;
    onKeyDown(event);
  };
  document.addEventListener('keydown', outside);
  onCleanup(() => document.removeEventListener('keydown', outside));

  /** Brings a group of agents further down the dialog into view, and the keyboard with it. */
  const jumpTo = (group: string) => {
    const heading = dialog?.querySelector<HTMLElement>(`#first-group-${group}`);
    heading?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    heading?.focus({ preventScroll: true });
  };

  const service = (name: string, tool: ToolState, gives: string) => (
    <div class="first-row" role="group" aria-label={name}>
      <div class="first-what">
        <span class="first-name">
          <span class="name">{name}</span>
          <span class="tag" classList={{ good: connected(tool) }}>
            {connected(tool) ? 'Connected' : 'Not connected'}
          </span>
        </span>
        <span class="fine">{connected(tool) ? gives : (tool.hint ?? gives)}</span>
      </div>
    </div>
  );

  const waiting = () => waitingWords(reviewed() ? agentName(reviewed()!.info.agentId) : 'The agent');

  return (
    <Show when={onboardingOpen()}>
      <Switch>
        <Match when={stage() === 'tasks' && tasksSteps().length > 0}>
          <Tour steps={tasksSteps()} lastLabel="Next" onDone={() => setStage('tracker')} onSkip={skipTour} />
        </Match>
        <Match when={stage() === 'review' && !reviewing()}>
          <TourWaiting
            part="Review"
            behind={['Tasks']}
            title={waiting().title}
            text={waiting().text}
            skipPart="Skip the review"
            onSkipPart={() => setStage('tracker')}
            onSkip={skipTour}
          />
        </Match>
        <Match when={stage() === 'review' && reviewSteps().length > 0}>
          <Tour steps={reviewSteps()} lastLabel="Next" onDone={() => setStage('tracker')} onSkip={skipTour} />
        </Match>
        <Match when={stage() === 'issues'}>
          <Tour steps={issuesSteps()} lastLabel="Start using the editor" onDone={finish} onSkip={finish} />
        </Match>
        <Match when={isSetup(stage())}>
          <div class="scrim first-scrim" />
          <section
            class="first-run"
            role="dialog"
            aria-modal="true"
            aria-labelledby="first-run-title"
            ref={dialog}
            onKeyDown={onKeyDown}
          >
            <header class="first-head">
              <TourParts current={partOf(stage())} behind={PARTS.slice(0, PARTS.indexOf(partOf(stage())))} />
              <span class="grow" />
              <span class="fine first-count">{setupCount(stage() as SetupStage)}</span>
              <button type="button" class="btn small ghost" onClick={close}>
                Skip the setup
              </button>
            </header>

            <div class="first-body">
              <Show when={problem()}>
                <p class="banner danger flush" role="alert">
                  <span class="grow">{problem()}</span>
                  <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
                    Dismiss
                  </button>
                </p>
              </Show>

              <Switch>
                <Match when={stage() === 'tracker'}>
                  <h2 id="first-run-title" class="first-title" tabindex="-1" data-step-title>
                    Connect your tracker
                  </h2>
                  <p class="soft">
                    A task can start from an issue: its title names the task and its text is what the agent is told.
                    Linear and Jira are connected here.{' '}
                    {hosts().length > 0
                      ? `The issues of your projects on ${hosts().join(' and ')} are in already.`
                      : 'Issues on GitHub and GitLab come with your code, once you are signed in to them.'}
                  </p>
                  <Show when={services()} fallback={<p class="soft">Looking at what is connected</p>}>
                    {(known) => (
                      <div class="first-list">
                        <div class="first-row" role="group" aria-label="Linear">
                          <div class="first-what">
                            <span class="first-name">
                              <span class="name">Linear</span>
                              <span class="tag" classList={{ good: known().linear.hasKey }}>
                                {known().linear.hasKey ? 'Connected' : 'Not connected'}
                              </span>
                            </span>
                            <span class="fine">
                              <Show
                                when={known().linear.hasKey}
                                fallback="Paste an API key of your own: Linear, Settings, Security and access, Personal API keys."
                              >
                                {linearName() ? `Signed in as ${linearName()}.` : 'A key is kept.'} Issues assigned to
                                you start tasks.
                                <Show when={known().linear.readOnly}>
                                  {' '}
                                  The key may only read, so issues are not moved when a task starts or merges.
                                </Show>
                              </Show>
                            </span>
                          </div>
                          <Show when={!known().linear.hasKey}>
                            <form
                              class="first-form"
                              aria-label="Linear"
                              onSubmit={(event) => {
                                event.preventDefault();
                                void connectLinear();
                              }}
                            >
                              <label for="first-linear-key">Linear API key</label>
                              <input
                                id="first-linear-key"
                                class="field mono"
                                type="password"
                                autocomplete="off"
                                spellcheck={false}
                                placeholder="lin_api_…"
                                value={linearKey()}
                                onInput={(event) => setLinearKeyText(event.currentTarget.value)}
                              />
                              <span class="fine">
                                The key is kept by the core on this computer, in its own database, as it was typed.
                              </span>
                              <div class="actions">
                                <button type="submit" class="btn primary" disabled={busy()}>
                                  Connect Linear
                                </button>
                              </div>
                            </form>
                          </Show>
                        </div>
                        <div class="first-row" role="group" aria-label="Jira">
                          <div class="first-what">
                            <span class="first-name">
                              <span class="name">Jira</span>
                              <span class="tag" classList={{ good: known().jira.connected }}>
                                {known().jira.connected ? 'Connected' : 'Not connected'}
                              </span>
                            </span>
                            <span class="fine">
                              <Show
                                when={known().jira.connected}
                                fallback="Jira Cloud, or a Jira on your company’s own server."
                              >
                                {jiraName() ? `Signed in as ${jiraName()}.` : 'A token is kept.'} Issues assigned to you
                                start tasks.
                              </Show>
                            </span>
                          </div>
                          <Show when={!known().jira.connected}>
                            <Show
                              when={jiraOpen()}
                              fallback={
                                <button type="button" class="btn small" onClick={() => setJiraOpen(true)}>
                                  Connect Jira
                                </button>
                              }
                            >
                              <form
                                class="first-form"
                                aria-label="Jira"
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  void jira.connect();
                                }}
                              >
                                <JiraFields form={jira} id="first-jira" />
                                <div class="actions">
                                  <button type="submit" class="btn primary" disabled={busy()}>
                                    Connect Jira
                                  </button>
                                  <button type="button" class="btn ghost" onClick={() => setJiraOpen(false)}>
                                    Cancel
                                  </button>
                                </div>
                              </form>
                            </Show>
                          </Show>
                        </div>
                      </div>
                    )}
                  </Show>
                </Match>

                <Match when={stage() === 'agents'}>
                  <h2 id="first-run-title" class="first-title" tabindex="-1" data-step-title>
                    Connect your agents
                  </h2>
                  <p class="soft">
                    The editor writes no code itself: agents do, and it gives each task to one of them. An agent is a
                    program on this computer. It signs in, or takes a key, in its own way; the editor only starts it.
                  </p>
                  <h3 class="first-group">Agents the editor knows</h3>
                  <div class="first-list" role="group" aria-label="Agents the editor knows">
                    <For each={agents()}>
                      {(agent) => (
                        <div class="first-row" role="group" aria-label={agent.name}>
                          <div class="first-what">
                            <span class="first-name">
                              <Chip agentId={agent.id} short={agent.short} flat />
                              <span class="name">{agent.name}</span>
                              <span class="tag" classList={{ good: agent.available }}>
                                {agentTag(agent)}
                              </span>
                            </span>
                            <Show when={agent.note}>
                              <span class="fine">{agent.note}</span>
                            </Show>
                            <Show when={tried()[agent.id]}>
                              {(result) => (
                                <span
                                  class="fine"
                                  role="status"
                                  classList={{ 'text-bad': result() !== 'trying' && !(result() as Tried).ok }}
                                >
                                  {result() === 'trying'
                                    ? `Starting ${agent.name}. An agent that is downloaded first takes a while.`
                                    : (result() as Tried).ok
                                      ? (result() as Extract<Tried, { ok: true }>).says
                                      : (result() as Extract<Tried, { ok: false }>).problem}
                                </span>
                              )}
                            </Show>
                          </div>
                          <Show when={agent.available && agent.spendsTokens}>
                            <button
                              type="button"
                              class="btn small"
                              disabled={tried()[agent.id] === 'trying'}
                              onClick={() => void tryIt(agent)}
                            >
                              Try it
                            </button>
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>

                  <For each={GROUPS}>
                    {(group) => (
                      <Show when={inGroup(group.id).length > 0}>
                        <h3 class="first-group" id={`first-group-${group.id}`} tabindex="-1">
                          {group.title}
                        </h3>
                        <Show when={group.about}>
                          <p class="fine first-about">{group.about}</p>
                        </Show>
                        <div class="first-list" role="group" aria-label={group.title}>
                          <For each={listed(group.id)}>
                            {(offer) => (
                              <div class="first-row" role="group" aria-label={offer.preset.title}>
                                <div class="first-what">
                                  <span class="first-name">
                                    <span class="name">{offer.preset.title}</span>
                                    <Show when={added()[offer.preset.id]}>
                                      <span class="tag good">Added</span>
                                    </Show>
                                  </span>
                                  <span class="fine">{offer.missing ?? offer.preset.about}</span>
                                </div>
                                <Show when={!added()[offer.preset.id]}>
                                  <button
                                    type="button"
                                    class="btn small"
                                    disabled={!offer.ready || busy()}
                                    aria-expanded={
                                      offer.preset.asks.length > 0 ? adding() === offer.preset.id : undefined
                                    }
                                    onClick={() => (offer.preset.asks.length === 0 ? void add(offer) : openForm(offer))}
                                  >
                                    {offer.preset.asks.length === 0 ? 'Add' : 'Set up'}
                                  </button>
                                </Show>
                                <Show when={adding() === offer.preset.id}>
                                  <form
                                    class="first-form"
                                    aria-label={offer.preset.title}
                                    onSubmit={(event) => {
                                      event.preventDefault();
                                      void add(offer);
                                    }}
                                  >
                                    <For each={offer.preset.asks}>
                                      {(ask) => (
                                        <>
                                          <label for={`first-${offer.preset.id}-${ask.id}`}>{ask.label}</label>
                                          <input
                                            id={`first-${offer.preset.id}-${ask.id}`}
                                            class="field mono"
                                            type={ask.secret ? 'password' : 'text'}
                                            autocomplete="off"
                                            spellcheck={false}
                                            placeholder={ask.placeholder}
                                            value={typed()[ask.id] ?? ''}
                                            onInput={(event) =>
                                              setTyped((now) => ({ ...now, [ask.id]: event.currentTarget.value }))
                                            }
                                          />
                                        </>
                                      )}
                                    </For>
                                    <Show when={offer.preset.asks.some((ask) => ask.secret)}>
                                      <span class="fine">
                                        The key is kept by the core on this computer, in its own database, as it was
                                        typed. It is given to this agent and to nothing else.
                                      </span>
                                    </Show>
                                    <div class="actions">
                                      <button type="submit" class="btn primary" disabled={busy()}>
                                        Add the agent
                                      </button>
                                      <button type="button" class="btn ghost" onClick={() => setAdding(null)}>
                                        Cancel
                                      </button>
                                    </div>
                                  </form>
                                </Show>
                              </div>
                            )}
                          </For>
                          <Show when={inGroup(group.id).length > listed(group.id).length}>
                            <div class="first-row">
                              <button
                                type="button"
                                class="btn small ghost"
                                onClick={() => setUnfolded((now) => [...now, group.id])}
                              >
                                Show all {inGroup(group.id).length}
                              </button>
                            </div>
                          </Show>
                        </div>
                      </Show>
                    )}
                  </For>
                </Match>

                <Match when={stage() === 'code'}>
                  <h2 id="first-run-title" class="first-title" tabindex="-1" data-step-title>
                    Connect your code
                  </h2>
                  <p class="soft">
                    The editor reaches GitHub and GitLab through their own programs, so it keeps no password of yours:
                    you sign in once, in a terminal, and it uses that. Bitbucket is connected here, with a token. Then
                    add a project: a folder with your code.
                  </p>
                  <Show when={services()} fallback={<p class="soft">Looking at what is connected</p>}>
                    {(known) => (
                      <>
                        <div class="first-list">
                          {service('GitHub', known().github, 'Issues, pull requests and their checks.')}
                          {service('GitLab', known().gitlab, 'Issues, merge requests and their pipelines.')}
                          <div class="first-row" role="group" aria-label="Bitbucket">
                            <div class="first-what">
                              <span class="first-name">
                                <span class="name">Bitbucket</span>
                                <span class="tag" classList={{ good: known().bitbucket.connected }}>
                                  {known().bitbucket.connected ? 'Connected' : 'Not connected'}
                                </span>
                              </span>
                              <span class="fine">
                                <Show
                                  when={known().bitbucket.connected}
                                  fallback="Bitbucket Cloud, or a Bitbucket on your company’s own server."
                                >
                                  {known().bitbucket.name
                                    ? `Signed in as ${known().bitbucket.name}.`
                                    : 'A token is kept.'}{' '}
                                  Pull requests and their pipelines.
                                </Show>
                              </span>
                            </div>
                            <Show when={!known().bitbucket.connected}>
                              <Show
                                when={bitbucketOpen()}
                                fallback={
                                  <button type="button" class="btn small" onClick={() => setBitbucketOpen(true)}>
                                    Connect Bitbucket
                                  </button>
                                }
                              >
                                <BitbucketForm
                                  form={bitbucket}
                                  id="first-bitbucket"
                                  class="first-form"
                                  cancel="Cancel"
                                  onCancel={() => setBitbucketOpen(false)}
                                />
                              </Show>
                            </Show>
                          </div>
                          {service('Docker', known().docker, 'Services of a compose file, started for each task.')}
                        </div>
                        <p>
                          <button
                            type="button"
                            class="btn small"
                            disabled={busy()}
                            onClick={() => void lookAtServices()}
                          >
                            Check again
                          </button>{' '}
                          <span class="fine">After you signed in or started Docker in another window.</span>
                        </p>
                      </>
                    )}
                  </Show>
                  <form
                    class="first-form plain"
                    aria-label="A new project"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void addFolder();
                    }}
                  >
                    <label for="first-folder">Folder of a project</label>
                    <div class="first-inline">
                      <input
                        id="first-folder"
                        class="field mono grow"
                        spellcheck={false}
                        placeholder={state.app?.cwd ?? '/path/to/your/project'}
                        value={folder()}
                        onInput={(event) => setFolder(event.currentTarget.value)}
                      />
                      <Show when={inApp()}>
                        <button type="button" class="btn" disabled={busy()} onClick={() => void pick()}>
                          Choose a folder
                        </button>
                      </Show>
                      <button type="submit" class="btn" disabled={busy()}>
                        Add the project
                      </button>
                    </div>
                  </form>
                  <Show when={state.projects.length > 0}>
                    <div class="first-list" role="group" aria-label="Your projects">
                      <For each={state.projects}>
                        {(project) => (
                          <div class="first-row" role="group" aria-label={project.name}>
                            <div class="first-what">
                              <span class="first-name">
                                <span class="name">{project.name}</span>
                                <span class="tag good">Added</span>
                              </span>
                              <span class="fine mono">{project.path}</span>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </Match>
              </Switch>
            </div>

            <footer class="first-foot">
              <Switch>
                <Match when={stage() === 'agents'}>
                  <Show when={ALSO.some((group) => inGroup(group).length > 0)}>
                    <span class="fine">Also:</span>
                    <For each={GROUPS.filter((group) => ALSO.includes(group.id) && inGroup(group.id).length > 0)}>
                      {(group) => (
                        <button type="button" class="btn small ghost" onClick={() => jumpTo(group.id)}>
                          {group.title}
                          {inGroup(group.id).length > 1 ? ` · ${inGroup(group.id).length}` : ''}
                        </button>
                      )}
                    </For>
                  </Show>
                  <span class="grow" />
                  <button type="button" class="btn primary" onClick={() => setStage('code')}>
                    Next: your code
                    <TourArrow />
                  </button>
                </Match>
                <Match when={stage() === 'code'}>
                  <button type="button" class="btn ghost" onClick={() => setStage('agents')}>
                    Back
                  </button>
                  <span class="grow" />
                  <Show when={hasTasks()}>
                    <button type="button" class="btn ghost" onClick={() => setStage('tracker')}>
                      Skip the hints
                    </button>
                  </Show>
                  <button type="button" class="btn primary" onClick={toTasks}>
                    {hasTasks() ? 'Show me where it is' : 'Not now'}
                    <Show when={hasTasks()}>
                      <TourArrow />
                    </Show>
                  </button>
                </Match>
                <Match when={stage() === 'tracker'}>
                  <Show when={hosts().length > 0 && services() && trackers().length === 0}>
                    <span class="fine first-foot-note">
                      They can wait: your {hosts().join(' and ')} issues are there either way.
                    </span>
                  </Show>
                  <span class="grow" />
                  <Show when={hasIssues() && !hintsOff()}>
                    <button type="button" class="btn ghost" onClick={() => toIssues(false)}>
                      Skip the hints
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="btn"
                    classList={{ primary: !hasIssues() || hintsOff() || trackers().length > 0 }}
                    onClick={() => toIssues(true)}
                  >
                    {hintsOff() ? 'Finish' : hasIssues() ? 'Show me Issues' : 'Not now'}
                    <Show when={hasIssues() && !hintsOff()}>
                      <TourArrow />
                    </Show>
                  </button>
                </Match>
              </Switch>
            </footer>
          </section>
          <TourKeys
            what="First run of Agent Editor"
            keys={[['Esc', 'puts it aside']]}
            again="Settings opens it again"
          />
        </Match>
      </Switch>
    </Show>
  );
}
