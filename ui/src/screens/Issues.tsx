import { ChoiceSelects, createChoices } from '../components/AgentChoices';
import { createDetails, DetailDock, IssuePanel, RequestPanel } from '../components/DetailPanel';
import { createSentry, SentryConnect, SentryIssues } from '../components/SentryIssues';
import { requestName, type Detail } from '../core/details';
import { refreshRequests, requests, requestsLoaded } from '../core/requests';
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { createKept, remember } from '../core/kept';
import { setWork } from '../core/work';
import { go, taskHref } from '../app/router';
import { ago, Chip, StageGlyph } from '../components/bits';
import { core } from '../core/client';
import { stageOfTask } from '../core/requests';
import { stageWord } from '../core/stages';
import {
  countWords,
  CYCLE_FILTERS,
  cycleWords,
  inCycle,
  ISSUE_SORTS,
  issueSort,
  looked,
  setIssueSort,
  statesOf,
  wordsOf,
  type CycleFilter,
  type IssueSort,
  type Read,
} from '../core/issueList';
import {
  agentOf,
  defaultAgentId,
  integrationsStatus,
  issueRequests,
  linearAccount,
  listIssues,
  projectName,
  setLinearKey,
  setLinearTeam,
  startIssue,
  state,
  taskIssueRequests,
  type Integrations,
  type Issue,
  type IssueRequest,
  type LinearAccount,
  type LinearMine,
  type ProjectIssues,
  type Task,
} from '../core/store';
import { issueItems, issueRowAt } from '../menus/lists';
import { showMenu } from '../menus/show';
import { taskAt } from '../menus/tasks';
import { ToolProblem } from '../components/ToolProblem';
import { missingTool } from '../core/tools';

/** Where Linear makes personal API keys. It opens in the system's browser. */
const LINEAR_KEYS = 'https://linear.app/settings/account/security';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Which issues are shown. */
type Filter = 'open' | 'free';

/** The items of a list that read the same as before, kept as the very things they were. */
function steady<T>(before: T[], now: T[]): T[] {
  const kept = new Map(before.map((item) => [JSON.stringify(item), item]));
  return now.map((item) => kept.get(JSON.stringify(item)) ?? item);
}

/** What can be done with the issue that is open at the side: start a task on it, or go to the one it has. */
function IssueFoot(props: { taskId: string | null; busy: boolean; onStart: () => void }): JSX.Element {
  return (
    <Show
      when={props.taskId}
      fallback={
        <button
          type="button"
          class="btn"
          title="Start a task on it and open it in the editor: the agent, the code, the changes and the preview"
          disabled={props.busy}
          onClick={() => props.onStart()}
        >
          Start in editor
        </button>
      }
    >
      {(taskId) => (
        <a
          class="btn"
          href={taskHref(taskId())}
          title="Open its task in the editor: the agent, the code, the changes and the preview"
        >
          Open in editor
        </a>
      )}
    </Show>
  );
}

/**
 * Issues of every project, from wherever each project keeps them: GitHub or
 * GitLab by the project's remote, or a Linear team. An issue becomes a task
 * with one press.
 */
export function Issues(): JSX.Element {
  // What was read last time is shown at once; it is read again behind that.
  const [projects, setProjects] = createKept<ProjectIssues[] | null>('issues.projects', null);
  const [mine, setMine] = createKept<LinearMine>('issues.mine', null);
  const [account, setAccount] = createKept<LinearAccount | null>('issues.account', null);
  const [accountProblem, setAccountProblem] = createSignal<string | null>(null);
  /** For each of the user's Linear issues, the project its task would start in. */
  const [placeOf, setPlaceOf] = createKept<Record<string, string>>('issues.placeOf', {});
  const [services, setServices] = createKept<Integrations | null>('issues.services', null);
  const [syncedAt, setSyncedAt] = createKept<number | null>('issues.syncedAt', null);
  const [syncing, setSyncing] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [filter, setFilter] = createSignal<Filter>('open');
  /** Which of the lists is on show: "all" of them, the user's own in Linear ("mine"), or one project's, by its id. */
  const [section, setSection] = createKept<string>('issues.section', 'all');
  /** The one state whose issues are on show. Empty for every state. */
  const [stateFilter, setStateFilter] = createKept<string>('issues.state', '');
  /** Which issues are on show by the cycle they are planned for. */
  const [cycleFilter, setCycleFilter] = createKept<CycleFilter>('issues.cycle', 'all');
  // What is typed into the search stays while the window does: coming back from a task, the list is as it was left.
  const [query, setQuery] = createKept('issues.search', '');
  const searching = () => wordsOf(query()).length > 0;
  const [agentId, setAgentId] = createSignal('');
  const [starting, setStarting] = createSignal<string | null>(null);
  const [key, setKey] = createSignal('');
  const [teamOf, setTeamOf] = createSignal<string | null>(null);
  const [team, setTeam] = createSignal('');

  /** The issue that is open at the side of the screen, whole. */
  const details = createDetails();
  const openIssue = (projectId: string, issue: Issue, source: 'linear' | undefined, foot: () => JSX.Element) =>
    details.open({
      id: `issue:${source ?? projectId}:${issue.key}`,
      title: issue.title,
      projectId,
      ask: () => core.request<Detail>('issues.detail', { projectId, key: issue.key, source }),
      foot,
    });

  /**
   * The task that works on an issue, as the lists say now. A panel is opened from a row, and it stays
   * open while the lists are read again: a task found since then is the panel's to lead to as well,
   * or the panel would offer to start a second one.
   */
  const taskNow = (list: Issue[] | undefined, issue: Issue) =>
    (list?.find((one) => one.key === issue.key) ?? issue).taskId;
  const taskOfMine = (issue: Issue) => taskNow(mine()?.issues, issue);
  const taskIn = (projectId: string, issue: Issue) =>
    taskNow(projects()?.find((one) => one.projectId === projectId)?.issues, issue);

  /** The request of a task that works on an issue, whole, in a panel of its own beside the issue's. */
  const requestDetails = createDetails();
  const requestOf = (taskId: string | null) => (taskId ? requests[taskId]?.request : undefined);
  /**
   * For a task that has no request of its own: the open requests of its issue that are on another
   * branch. Looked for once per task while the window lives, one task after another, and anew on
   * "Sync now". Until one is known the row offers to create a request.
   */
  const [others, setOthers] = createKept<Record<string, IssueRequest[]>>('issues.others', {});
  let lookingForOthers = false;
  const lookForOthers = async () => {
    if (lookingForOthers) return;
    lookingForOthers = true;
    try {
      const rows = [...(mine()?.issues ?? []), ...(projects() ?? []).flatMap((project) => project.issues)];
      const wanted = [...new Set(rows.map((issue) => issue.taskId).filter((id): id is string => id !== null))];
      for (const taskId of wanted) {
        if (taskId in others() || requests[taskId] || !state.tasks[taskId]?.info.branch) continue;
        let found: IssueRequest[] = [];
        try {
          found = await taskIssueRequests(taskId);
        } catch {
          // Not knowing leaves the row with the way to create one.
        }
        setOthers({ ...others(), [taskId]: found });
      }
    } finally {
      lookingForOthers = false;
    }
  };
  /** A request no task is on, whole, in the panel of requests. */
  const openOther = (projectId: string, other: IssueRequest) =>
    requestDetails.open({
      id: `request:${projectId}:${other.number}`,
      title: other.title,
      projectId,
      ask: () => core.request<Detail>('mr.detailOf', { projectId, number: other.number }),
    });
  /** "PR" or "MR" for the repository of a project; "request" where that is not known. */
  const requestShort = (projectId: string) =>
    (projects() ?? []).find((project) => project.projectId === projectId)?.requestShort ?? 'request';
  /**
   * What stands in the row of a task that has no request: the request its issue has on another
   * branch, to read; else the way to open one, in the task's Changes.
   */
  const NoRequestYet = (props: { task: Task }): JSX.Element => (
    <Show when={props.task.info.branch && requestsLoaded()}>
      <Show
        when={(others()[props.task.info.id] ?? [])[0]}
        fallback={
          <a
            class="btn small ghost"
            href={taskHref(props.task.info.id, 'changes')}
            title="Open the task's Changes where its branch is pushed and its request is opened"
            onClick={() => {
              remember(`task:${props.task.info.id}:request.create`, true);
              setWork(props.task.info.id, { changes: 'request' });
            }}
          >
            Create {requestShort(props.task.info.projectId)}
          </a>
        }
      >
        {(other) => (
          <button
            type="button"
            class="btn small ghost"
            title={`${other().title}. The issue's request, on another branch than the task: read it here. The task can go over to it from its Changes.`}
            onClick={() => openOther(props.task.info.projectId, other())}
          >
            {other().name}
          </button>
        )}
      </Show>
    </Show>
  );

  // Once the lists and the tasks' own requests are known, the issues' other requests are looked for.
  createEffect(() => {
    if (projects() !== null && mine() !== undefined && requestsLoaded()) void lookForOthers();
  });

  const openRequest = (taskId: string, projectId: string) =>
    requestDetails.open({
      id: `request:${taskId}`,
      title: requestOf(taskId)?.title ?? 'Request',
      projectId,
      taskId,
      ask: () => core.request<Detail>('mr.detail', { taskId }),
    });

  const agents = () => state.agents.filter((agent) => agent.available);
  const chosenAgent = () => agentId() || defaultAgentId();
  /** The model and the rest the agent offers to set: a task started here starts with what is picked. */
  const choices = createChoices(chosenAgent);

  // One reading at a time. A reading asked for while one is on its way is not dropped: what the one
  // on its way brings may be older than what it was asked for (a key that was just saved), so another
  // follows it.
  let again = false;
  const sync = async () => {
    if (syncing()) {
      again = true;
      return;
    }
    setSyncing(true);
    setProblem(null);
    try {
      const [listed, status] = await Promise.all([listIssues(), integrationsStatus()]);
      // What reads the same as before stays the same thing, so its row stays as drawn: a press
      // that lands while the list is read again is not lost.
      const before = projects() ?? [];
      setProjects(
        steady(
          before,
          listed.projects.map((project) => {
            const was = before.find((one) => one.projectId === project.projectId);
            return { ...project, issues: steady(was?.issues ?? [], project.issues) };
          }),
        ),
      );
      const mineBefore = mine();
      setMine(listed.linear && { ...listed.linear, issues: steady(mineBefore?.issues ?? [], listed.linear.issues) });
      setServices(status);
      setSyncedAt(Date.now());
      // Who the key belongs to, said back so the user sees the right account is connected, and its teams.
      if (status.linear.hasKey) {
        try {
          setAccount(await linearAccount());
          setAccountProblem(null);
        } catch (error) {
          setAccount(null);
          setAccountProblem(message(error));
        }
      } else {
        setAccount(null);
        setAccountProblem(null);
      }
    } catch (error) {
      setProblem(message(error));
    } finally {
      setSyncing(false);
      if (again) {
        again = false;
        void sync();
      }
    }
  };

  onMount(() => {
    // Which tasks have a request is known to Home; this screen asks too, for the ones opened straight here.
    void refreshRequests();
    void sync();
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler
    const stop = core.onEvent((event) => {
      if (
        ['integrations.changed', 'task.created', 'task.archived', 'projects.changed', 'tools.changed'].includes(
          event.event,
        )
      )
        void sync();
    });
    onCleanup(stop);
  });

  const act = async (work: () => Promise<unknown>) => {
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(message(error));
    }
  };

  /**
   * An issue somebody works on already: the open requests attached to it, found when a task was
   * about to start. The user says whether the task goes on with one of them or starts anew.
   */
  const [underWay, setUnderWay] = createSignal<{
    projectId: string;
    issue: Issue;
    source?: 'linear';
    requests: IssueRequest[];
  } | null>(null);

  /** Starts the task, on the branch of a request when one is given, and opens it. */
  const startNow = (projectId: string, issue: Issue, source?: 'linear', request?: number) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      setUnderWay(null);
      setStarting(`${projectId}:${issue.key}`);
      try {
        go(taskHref(await startIssue(projectId, issue.key, chosenAgent(), source, request, choices.choices())));
      } finally {
        setStarting(null);
      }
    });

  /**
   * What "Start in editor" does: looks first whether the issue has a request open in this
   * repository. With none, which is the usual case, the task starts at once on a branch of its own.
   */
  const start = async (projectId: string, issue: Issue, source?: 'linear') => {
    setProblem(null);
    setStarting(`${projectId}:${issue.key}`);
    let requests: IssueRequest[] = [];
    try {
      requests = await issueRequests(projectId, issue.key, source);
    } catch {
      // Not knowing is no reason not to start: the task gets a branch of its own, as ever.
    }
    if (requests.length > 0) {
      setStarting(null);
      setUnderWay({ projectId, issue, source, requests });
      return;
    }
    await startNow(projectId, issue, source);
  };

  /**
   * The project a Linear issue of the user's would start in: the one picked here, else the project that takes
   * its issues from the issue's team ("OPS-12" from team OPS), else the first project.
   */
  const placeFor = (key: string): string => {
    const picked = placeOf()[key];
    const all = projects() ?? [];
    if (picked && all.some((project) => project.projectId === picked)) return picked;
    const team = key.split('-')[0];
    return all.find((project) => project.linearTeam === team)?.projectId ?? all[0]?.projectId ?? '';
  };

  const saveKey = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      await setLinearKey(key().trim() || null);
      setKey('');
    });

  const saveTeam = (projectId: string) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      await setLinearTeam(projectId, team().trim() || null);
      setTeamOf(null);
    });

  /** What is known of Sentry: its card stands at the head of the screen, its errors are a list of their own. */
  const sentry = createSentry();
  const sentryOn = () => sentry.status()?.connected === true;

  /** One line on what is connected, so nothing has to be guessed. */
  const connected = createMemo(() => {
    const status = services();
    if (!status) return '';
    const parts: string[] = [];
    if (status.github.signedIn) parts.push('GitHub');
    if (status.gitlab.signedIn) parts.push('GitLab');
    if (status.linear.hasKey) parts.push('Linear');
    if (sentryOn()) parts.push('Sentry');
    if (parts.length === 0) return 'Nothing is connected yet.';
    return `${parts.join(', ')} ${parts.length === 1 ? 'is' : 'are'} connected.`;
  });

  /** The list on show, as it can be shown now: one that is gone from the screen is all of them. */
  const sectionNow = () => {
    if (section() === 'mine') return mine() ? 'mine' : 'all';
    if (section() === 'sentry') return sentryOn() ? 'sentry' : 'all';
    return (projects() ?? []).some((project) => project.projectId === section()) ? section() : 'all';
  };
  const shows = (id: string) => sectionNow() === 'all' || sectionNow() === id;
  /** How many lists the screen has to pick among: one for each project, what is assigned in Linear, the errors of Sentry. */
  const lists = () => (projects() ?? []).length + (mine() ? 1 : 0) + (sentryOn() ? 1 : 0);
  /** Every issue of the lists that are on show, for what the filters offer. */
  const listed = (): Issue[] => [
    ...(shows('mine') ? (mine()?.issues ?? []) : []),
    ...(projects() ?? []).filter((project) => shows(project.projectId)).flatMap((project) => project.issues),
  ];
  const readOf = (issue: Issue): Read => ({
    key: issue.key,
    title: issue.title,
    state: issue.state,
    changedAt: issue.updatedAt,
    more: [...issue.labels, issue.assignee],
    stateType: issue.stateType,
  });
  /** The states the lists on show have issues in, in the order of the work. */
  const states = createMemo(() => statesOf(listed().map(readOf)));
  /** The state picked, while some issue on show is still in it. */
  const stateNow = () => (states().some((one) => one.state === stateFilter()) ? stateFilter() : '');
  /** Every cycle some issue is planned for: with none, there is nothing to pick by. */
  const cycles = createMemo(() =>
    [...(mine()?.issues ?? []), ...(projects() ?? []).flatMap((one) => one.issues)].flatMap((issue) =>
      issue.cycle ? [issue.cycle] : [],
    ),
  );
  const cycleNow = (): CycleFilter => (cycles().length > 0 ? cycleFilter() : 'all');
  /** True while a state or a cycle is picked: fewer issues are on show than there are. */
  const picking = () => stateNow() !== '' || cycleNow() !== 'all';

  /** The issues of a list that are on show: the ones the filters leave and the search finds, in the order picked. */
  const shown = (list: Issue[]) => {
    const now = Date.now();
    const left = list.filter(
      (issue) =>
        (filter() !== 'free' || !issue.taskId) &&
        (stateNow() === '' || issue.state === stateNow()) &&
        inCycle(issue.cycle, cycleNow(), now, cycles()),
    );
    return looked(left, query(), issueSort(), readOf);
  };
  /**
   * What stands over the first issue of each state when the list is ordered by state: the state
   * and how many are in it. `null` for every other row, and in every other order.
   */
  const groupHead = (list: Issue[], at: number): string | undefined => {
    if (issueSort() !== 'state' || (at > 0 && list[at - 1]!.state === list[at]!.state)) return undefined;
    return `${list[at]!.state} · ${list.filter((one) => one.state === list[at]!.state).length}`;
  };
  /** Why a list that has issues shows none: the search found nothing, a filter left none, or every one has a task. */
  const noneWords = (list: Issue[], allTaken: string, none: string) => {
    if (list.length === 0) return none;
    if (searching()) return `Nothing here matches “${query().trim()}”.`;
    if (picking()) return 'Nothing here is in the state and the cycle picked above.';
    return filter() === 'free' ? allTaken : none;
  };
  const used = (kind: 'github' | 'gitlab' | 'linear') => (projects() ?? []).some((project) => project.source === kind);

  return (
    <div class="page-with-side">
      <main
        class="page"
        // On an issue: what its row offers. A link to its task is left to the task's own menu.
        onContextMenu={(event) => {
          const issue = taskAt(event.target) ? null : issueRowAt(event.target);
          if (issue) showMenu(event, issueItems(issue), `${issue.key} ${issue.title}`);
        }}
      >
        <div class="page-inner wide">
          <div class="issues-status">
            <span class="soft">
              {projects() === null ? 'Reading the issues' : connected()}
              <Show when={syncedAt()}>{(at) => <> Synced {ago(at())}.</>}</Show>
            </span>
            <button
              type="button"
              class="btn small"
              disabled={syncing()}
              onClick={() => {
                // What was found of the issues' requests is looked for anew as well.
                setOthers({});
                void sync();
              }}
            >
              {syncing() ? 'Syncing' : 'Sync now'}
            </button>
          </div>

          <div class="issues-top">
            <h1 class="headline">Issues</h1>
            <div class="switcher" role="group" aria-label="Which issues to show">
              <button type="button" aria-pressed={filter() === 'open'} onClick={() => setFilter('open')}>
                Open
              </button>
              <button type="button" aria-pressed={filter() === 'free'} onClick={() => setFilter('free')}>
                Without a task
              </button>
            </div>
            <input
              class="field issues-search"
              type="search"
              aria-label="Search the issues"
              title="Finds by name, key, state, label and who has it; every word has to be there"
              placeholder="Search by name, key or label"
              spellcheck={false}
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || query() === '') return;
                // Escape empties the search first; the panels at the side are closed by the next one.
                event.preventDefault();
                setQuery('');
              }}
            />
            <label class="issues-agent">
              Sort
              <select value={issueSort()} onChange={(event) => setIssueSort(event.currentTarget.value as IssueSort)}>
                <For each={ISSUE_SORTS}>{([sort, words]) => <option value={sort}>{words}</option>}</For>
              </select>
            </label>
            <span class="grow" />
            <Show when={agents().length > 0}>
              <div class="issues-agent">
                <label class="issues-agent">
                  Start with
                  <select value={chosenAgent()} onChange={(event) => setAgentId(event.currentTarget.value)}>
                    <For each={agents()}>{(agent) => <option value={agent.id}>{agent.name}</option>}</For>
                  </select>
                </label>
                <ChoiceSelects of={choices} what="the task" />
              </div>
            </Show>
          </div>
          {/* Which list is on show, and which of its issues: one list at a time reads better than three one under another. */}
          <Show when={lists() > 1 || states().length > 1 || cycles().length > 0}>
            <div class="issues-pick">
              <Show when={lists() > 1}>
                <div class="switcher" role="group" aria-label="Which list to show">
                  <button type="button" aria-pressed={sectionNow() === 'all'} onClick={() => setSection('all')}>
                    All
                  </button>
                  <Show when={mine()}>
                    {(linear) => (
                      <button type="button" aria-pressed={sectionNow() === 'mine'} onClick={() => setSection('mine')}>
                        Assigned to you <span class="count">{linear().issues.length}</span>
                      </button>
                    )}
                  </Show>
                  <For each={projects() ?? []}>
                    {(project) => (
                      <button
                        type="button"
                        aria-pressed={sectionNow() === project.projectId}
                        onClick={() => setSection(project.projectId)}
                      >
                        {projectName(project.projectId)} <span class="count">{project.issues.length}</span>
                      </button>
                    )}
                  </For>
                  {/* The errors of Sentry come after a hundred issues in "All": here they are one press away. */}
                  <Show when={sentryOn()}>
                    <button type="button" aria-pressed={sectionNow() === 'sentry'} onClick={() => setSection('sentry')}>
                      Sentry errors <span class="count">{sentry.count()}</span>
                    </button>
                  </Show>
                </div>
              </Show>
              <span class="grow" />
              <Show when={states().length > 1}>
                <label class="issues-agent">
                  State
                  <select value={stateNow()} onChange={(event) => setStateFilter(event.currentTarget.value)}>
                    <option value="">Every state</option>
                    <For each={states()}>
                      {(one) => (
                        <option value={one.state}>
                          {one.state} ({one.count})
                        </option>
                      )}
                    </For>
                  </select>
                </label>
              </Show>
              <Show when={cycles().length > 0}>
                <label class="issues-agent" title="The cycle an issue of Linear is planned for">
                  Cycle
                  <select
                    value={cycleNow()}
                    onChange={(event) => setCycleFilter(event.currentTarget.value as CycleFilter)}
                  >
                    <For each={CYCLE_FILTERS}>{([value, words]) => <option value={value}>{words}</option>}</For>
                  </select>
                </label>
              </Show>
            </div>
          </Show>
          <p class="fine">
            Starting a task from a Linear issue moves the issue to In progress; merging its request moves it to Done.
          </p>

          <Show when={problem()}>
            <p class="banner danger flush" role="alert">
              <span class="grow">{problem()}</span>
              <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
                Dismiss
              </button>
            </p>
          </Show>

          {/* What is not connected says how to connect it, once, above the lists. */}
          <Show when={services()}>
            {(status) => (
              <>
                <Show when={used('github') && !status().github.signedIn}>
                  <p class="banner warn flush">{status().github.hint}</p>
                </Show>
                <Show when={used('gitlab') && !status().gitlab.signedIn}>
                  <p class="banner warn flush">{status().gitlab.hint}</p>
                </Show>
                <section class="issues-linear" aria-label="Linear">
                  <Show
                    when={!status().linear.hasKey}
                    fallback={
                      <>
                        <span class="grow soft">
                          <Show
                            when={account()}
                            fallback={accountProblem() ?? 'Linear is connected with a key kept on this computer.'}
                          >
                            {(who) => (
                              <>
                                Connected to Linear
                                {who().name ? ` as ${who().name}` : ''}
                                {who().workspace ? ` in ${who().workspace}` : ''}. The key is kept on this computer.
                                <Show when={status().linear.readOnly}>
                                  {' '}
                                  It may only read: issues are not moved when a task starts or merges. A key with write
                                  access changes that.
                                </Show>
                              </>
                            )}
                          </Show>
                        </span>
                        <button type="button" class="btn small ghost" onClick={() => act(() => setLinearKey(null))}>
                          Forget the key
                        </button>
                      </>
                    }
                  >
                    <div class="issues-linear-how grow">
                      <strong>Connect Linear</strong> to see the issues assigned to you.{' '}
                      <span class="soft">
                        Linear opens in your browser: press “New API key”, copy it and paste it here.
                      </span>
                    </div>
                    <a class="btn small" href={LINEAR_KEYS} target="_blank" rel="noreferrer">
                      Open Linear
                    </a>
                    <label class="sr-only" for="linear-key">
                      Linear API key
                    </label>
                    <input
                      id="linear-key"
                      class="field"
                      type="password"
                      autocomplete="off"
                      placeholder="lin_api_…"
                      value={key()}
                      onInput={(event) => setKey(event.currentTarget.value)}
                      onKeyDown={(event) => event.key === 'Enter' && void saveKey()}
                    />
                    <button
                      type="button"
                      class="btn small"
                      disabled={key().trim() === ''}
                      onClick={() => void saveKey()}
                    >
                      Connect
                    </button>
                  </Show>
                </section>
              </>
            )}
          </Show>

          {/* Sentry is not found by hunting: its card is here whether it is connected or not. */}
          <SentryConnect sentry={sentry} onShow={() => setSection('sentry')} />

          <Show when={shows('mine') && mine()}>
            {(linear) => (
              <section class="stage" aria-label="Assigned to you in Linear">
                <div class="stage-head">
                  <h2 class="stage-title">Assigned to you in Linear</h2>
                  <span class="stage-note">
                    {countWords(shown(linear().issues).length, linear().issues.length, query(), 'open', picking())} ·
                    every team
                  </span>
                </div>
                <Show when={linear().problem}>
                  <p class="stage-row plain danger">{linear().problem}</p>
                </Show>
                <Show when={!linear().problem && shown(linear().issues).length === 0}>
                  <p class="stage-row plain">
                    {noneWords(
                      linear().issues,
                      'Every issue assigned to you has a task.',
                      'Nothing is assigned to you.',
                    )}
                  </p>
                </Show>
                <For each={shown(linear().issues)}>
                  {(issue, at) => {
                    const task = () => (issue.taskId ? state.tasks[issue.taskId] : undefined);
                    return (
                      <div class="stage-row issue-row" data-group={groupHead(shown(linear().issues), at())}>
                        <a class="issue-key" href={issue.url} target="_blank" rel="noreferrer">
                          {issue.key}
                        </a>
                        <button
                          type="button"
                          class="name issue-open"
                          title={`${issue.title}\nRead it here: the description, the comments and the pictures`}
                          onClick={() =>
                            openIssue(placeFor(issue.key), issue, 'linear', () => (
                              <IssueFoot
                                taskId={taskOfMine(issue)}
                                busy={starting() !== null || chosenAgent() === '' || placeFor(issue.key) === ''}
                                onStart={() => void start(placeFor(issue.key), issue, 'linear')}
                              />
                            ))
                          }
                        >
                          {issue.title}
                        </button>
                        <span class="issue-state">
                          {issue.state}
                          <Show when={issue.cycle}>{(cycle) => <> · {cycleWords(cycle(), Date.now())}</>}</Show>
                        </span>
                        <Show
                          when={task()}
                          fallback={
                            <>
                              <select
                                class="issue-place"
                                aria-label={`Project for ${issue.key}`}
                                value={placeFor(issue.key)}
                                onChange={(event) =>
                                  setPlaceOf({ ...placeOf(), [issue.key]: event.currentTarget.value })
                                }
                              >
                                <For each={projects() ?? []}>
                                  {(project) => (
                                    <option value={project.projectId}>{projectName(project.projectId)}</option>
                                  )}
                                </For>
                              </select>
                              <button
                                type="button"
                                class="btn small"
                                title="Start a task on it and open it in the editor: the agent, the code, the changes and the preview"
                                disabled={starting() !== null || chosenAgent() === '' || placeFor(issue.key) === ''}
                                onClick={() => void start(placeFor(issue.key), issue, 'linear')}
                              >
                                {starting() === `${placeFor(issue.key)}:${issue.key}` ? 'Starting' : 'Start in editor'}
                              </button>
                            </>
                          }
                        >
                          {(held) => (
                            <>
                              <span class="where-stopped issue-task">
                                <Chip agentId={held().info.agentId} short={agentOf(held())?.short ?? '··'} flat />
                                <StageGlyph stage={stageOfTask(held())} />
                                {stageWord(stageOfTask(held()))} · {projectName(held().info.projectId)}
                              </span>
                              <Show when={requestOf(held().info.id)} fallback={<NoRequestYet task={held()} />}>
                                {(request) => (
                                  <button
                                    type="button"
                                    class="btn small ghost"
                                    title="Read the request here: what it says, its comments, its changes and its checks"
                                    onClick={() => openRequest(held().info.id, held().info.projectId)}
                                  >
                                    {requestName(request())}
                                  </button>
                                )}
                              </Show>
                              <a
                                class="btn small"
                                href={taskHref(held().info.id)}
                                title="Open its task in the editor: the agent, the code, the changes and the preview"
                              >
                                Open in editor
                              </a>
                            </>
                          )}
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </section>
            )}
          </Show>

          <Show when={projects() !== null && projects()!.length === 0}>
            <p class="soft">No projects yet. Start a task from Home and its folder becomes a project.</p>
          </Show>

          <For each={(projects() ?? []).filter((project) => shows(project.projectId))}>
            {(project) => (
              <section class="stage">
                <div class="stage-head">
                  <h2 class="stage-title">{projectName(project.projectId)}</h2>
                  <span class="stage-note">
                    {project.source === 'none'
                      ? 'No tracker: its remote is not on GitHub or GitLab, and no Linear team is set'
                      : `${project.label} · ${countWords(shown(project.issues).length, project.issues.length, query(), 'open', picking())}`}
                  </span>
                  <span class="grow" />
                  <Show
                    when={teamOf() === project.projectId}
                    fallback={
                      <button
                        type="button"
                        class="btn tiny ghost"
                        onClick={() => {
                          setTeam(project.linearTeam ?? '');
                          setTeamOf(project.projectId);
                        }}
                      >
                        {project.linearTeam ? 'Change the Linear team' : 'Use a Linear team'}
                      </button>
                    }
                  >
                    <Show
                      when={account()?.teams.length}
                      fallback={
                        <input
                          class="field narrow"
                          aria-label={`Linear team key for ${projectName(project.projectId)}`}
                          placeholder="Team key, such as APP"
                          value={team()}
                          onInput={(event) => setTeam(event.currentTarget.value)}
                          onKeyDown={(event) => event.key === 'Enter' && void saveTeam(project.projectId)}
                        />
                      }
                    >
                      <select
                        class="issue-place"
                        aria-label={`Linear team for ${projectName(project.projectId)}`}
                        value={team()}
                        onChange={(event) => setTeam(event.currentTarget.value)}
                      >
                        <option value="">The code host</option>
                        <For each={account()!.teams}>
                          {(one) => (
                            <option value={one.key}>
                              {one.name} ({one.key})
                            </option>
                          )}
                        </For>
                      </select>
                    </Show>
                    <button type="button" class="btn tiny" onClick={() => void saveTeam(project.projectId)}>
                      {team().trim() === '' ? 'Use the code host' : 'Save'}
                    </button>
                    <button type="button" class="btn tiny ghost" onClick={() => setTeamOf(null)}>
                      Cancel
                    </button>
                  </Show>
                </div>

                <Show when={project.problem}>
                  {(said) => (
                    <Show when={missingTool(said())} fallback={<p class="stage-row plain danger">{said()}</p>}>
                      <div class="stage-row plain">
                        <ToolProblem said={said()} />
                      </div>
                    </Show>
                  )}
                </Show>
                <Show when={!project.problem && shown(project.issues).length === 0}>
                  <p class="stage-row plain">
                    {project.source === 'none'
                      ? 'Nothing to list.'
                      : noneWords(project.issues, 'Every open issue has a task.', 'No open issues.')}
                  </p>
                </Show>
                <For each={shown(project.issues)}>
                  {(issue, at) => {
                    const task = () => (issue.taskId ? state.tasks[issue.taskId] : undefined);
                    return (
                      <div class="stage-row issue-row" data-group={groupHead(shown(project.issues), at())}>
                        <a class="issue-key" href={issue.url} target="_blank" rel="noreferrer">
                          {issue.key}
                        </a>
                        <button
                          type="button"
                          class="name issue-open"
                          title={`${issue.title}\nRead it here: the description, the comments and the pictures`}
                          onClick={() =>
                            openIssue(project.projectId, issue, undefined, () => (
                              <IssueFoot
                                taskId={taskIn(project.projectId, issue)}
                                busy={starting() !== null || chosenAgent() === ''}
                                onStart={() => void start(project.projectId, issue)}
                              />
                            ))
                          }
                        >
                          {issue.title}
                        </button>
                        <For each={issue.labels.slice(0, 3)}>{(label) => <span class="tag">{label}</span>}</For>
                        <span class="issue-state">
                          {issue.state}
                          <Show when={issue.cycle}>{(cycle) => <> · {cycleWords(cycle(), Date.now())}</>}</Show>
                        </span>
                        <Show
                          when={task()}
                          fallback={
                            <>
                              <span class="where-stopped">No task yet</span>
                              <button
                                type="button"
                                class="btn small"
                                title="Start a task on it and open it in the editor: the agent, the code, the changes and the preview"
                                disabled={starting() !== null || chosenAgent() === ''}
                                onClick={() => void start(project.projectId, issue)}
                              >
                                {starting() === `${project.projectId}:${issue.key}` ? 'Starting' : 'Start in editor'}
                              </button>
                            </>
                          }
                        >
                          {(held) => (
                            <>
                              <span class="where-stopped issue-task">
                                <Chip agentId={held().info.agentId} short={agentOf(held())?.short ?? '··'} flat />
                                <StageGlyph stage={stageOfTask(held())} />
                                {stageWord(stageOfTask(held()))}
                              </span>
                              <Show when={requestOf(held().info.id)} fallback={<NoRequestYet task={held()} />}>
                                {(request) => (
                                  <button
                                    type="button"
                                    class="btn small ghost"
                                    title="Read the request here: what it says, its comments, its changes and its checks"
                                    onClick={() => openRequest(held().info.id, held().info.projectId)}
                                  >
                                    {requestName(request())}
                                  </button>
                                )}
                              </Show>
                              <a
                                class="btn small"
                                href={taskHref(held().info.id)}
                                title="Open its task in the editor: the agent, the code, the changes and the preview"
                              >
                                Open in editor
                              </a>
                            </>
                          )}
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </section>
            )}
          </For>

          {/* The errors of Sentry are a list of their own: on show with all of them, not under one project's. */}
          <Show when={shows('sentry')}>
            <SentryIssues
              sentry={sentry}
              agentId={chosenAgent()}
              options={choices.choices()}
              onlyFree={filter() === 'free'}
              query={query()}
              sort={issueSort()}
            />
          </Show>
        </div>
      </main>
      <Show when={underWay()}>
        {(found) => (
          <>
            <div class="scrim" onClick={() => setUnderWay(null)} />
            <section
              class="ask-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={`${found().issue.key} has work under way`}
              onKeyDown={(event) => event.key === 'Escape' && (event.stopPropagation(), setUnderWay(null))}
            >
              <h2 class="ask-title">{found().issue.key} has work under way</h2>
              <p class="soft">
                {found().requests.length === 1
                  ? 'A request for it is open in this repository.'
                  : 'Requests for it are open in this repository.'}{' '}
                The task can go on with that work, on its branch, or start on a new branch of its own.
              </p>
              <For each={found().requests}>
                {(request, index) => (
                  <div class="ask-row">
                    <div class="ask-what">
                      <a href={request.url} target="_blank" rel="noreferrer">
                        {request.name}
                      </a>{' '}
                      {request.title}
                      <span class="fine">
                        {request.draft ? 'Draft · ' : ''}
                        <span class="mono">{request.branch}</span> into <span class="mono">{request.base}</span>
                      </span>
                    </div>
                    <button
                      type="button"
                      class="btn small"
                      classList={{ primary: index() === 0 }}
                      ref={(el) => index() === 0 && queueMicrotask(() => el.focus())}
                      title={`The task works on ${request.branch}: what is committed there is where it begins, and what it pushes goes to ${request.name}`}
                      onClick={() => void startNow(found().projectId, found().issue, found().source, request.number)}
                    >
                      Go on with {request.name}
                    </button>
                  </div>
                )}
              </For>
              <div class="actions">
                <button
                  type="button"
                  class="btn small"
                  title="A branch of the task's own, from what the project's folder has checked out now"
                  onClick={() => void startNow(found().projectId, found().issue, found().source)}
                >
                  Start on a new branch
                </button>
                <button type="button" class="btn small ghost" onClick={() => setUnderWay(null)}>
                  Cancel
                </button>
              </div>
            </section>
          </>
        )}
      </Show>
      {/* Two panels, each of its own thing: the issue, and the request of the task that works on it. */}
      <DetailDock beside>
        <IssuePanel details={details} />
        <RequestPanel details={requestDetails} />
      </DetailDock>
    </div>
  );
}
