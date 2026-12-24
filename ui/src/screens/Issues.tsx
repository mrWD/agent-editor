import { ChoiceSelects, createChoices } from '../components/AgentChoices';
import {
  createPreviews,
  HostMark,
  IssueButton,
  RequestButton,
  requestOpenedId,
  requestWords,
  setWantedIssue,
  wantedIssue,
  type IssueHost,
  type Previews,
  type Story,
  type StoryRequest,
} from '../components/Previews';
import { PreviewDock } from '../components/Story';
import { ANOTHER_FOLDER, askToMove } from '../core/moving';
import { ShownAsSwitch } from '../components/ShownAs';
import { createSentry, SentryConnect, SentryIssues } from '../components/SentryIssues';
import type { Detail } from '../core/details';
import { placeOfIssue } from '../core/issuePlace';
import { refreshRequests, requests, requestsLoaded } from '../core/requests';
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, untrack, type JSX } from 'solid-js';
import { createKept, remember } from '../core/kept';
import { setWork } from '../core/work';
import { taskHref } from '../app/router';
import { ago, Chip, StageGlyph } from '../components/bits';
import { core } from '../core/client';
import { stageOfTask } from '../core/requests';
import { stageWord } from '../core/stages';
import { shownAs } from '../core/views';
import {
  countWords,
  CYCLE_FILTERS,
  cycleWords,
  groupOf,
  inCycle,
  inGroups,
  ISSUE_GROUPS,
  ISSUE_SORTS,
  issueGroup,
  issueSort,
  looked,
  setIssueGroup,
  setIssueSort,
  statesOf,
  wordsOf,
  type CycleFilter,
  type IssueGroup,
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
  archiveTask,
  state,
  taskIssueRequests,
  unlinkIssue,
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

/** Which issues are shown: every open one, the ones nobody works on, the ones whose task has a request. */
type Filter = 'open' | 'free' | 'requested';

/** How many issues the column "No task yet" of the board shows before "Show all". */
const AT_FIRST = 12;

/** The items of a list that read the same as before, kept as the very things they were. */
function steady<T>(before: T[], now: T[]): T[] {
  const kept = new Map(before.map((item) => [JSON.stringify(item), item]));
  return now.map((item) => kept.get(JSON.stringify(item)) ?? item);
}

/** One issue as a list or a board has it: the issue, the project its task is (or would be) in, and where it lives. */
type Entry = {
  issue: Issue;
  /** The project a task on it starts in, or is in. */
  projectId: () => string;
  /** `linear` for an issue of the user's own in Linear, which may start in any project. */
  source?: 'linear';
  host: IssueHost;
  /** "Linear · APP", "shop": where it is from, for a line under its name. */
  from: string;
};

/** The small mark of a source in the list of sources: the same marks the issues have. */
function SourceMark(props: { kind: 'all' | IssueHost | 'none' | 'mine' }): JSX.Element {
  return (
    <Show
      when={props.kind === 'all' || props.kind === 'none' || props.kind === 'mine'}
      fallback={<HostMark host={props.kind as IssueHost} />}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        aria-hidden="true"
        class="host-mark"
      >
        {props.kind === 'all' && <path d="M3 4h10M3 8h10M3 12h10" />}
        {props.kind === 'none' && <path d="M3.5 2.5h9v11h-9z" stroke-dasharray="2 2" />}
        {props.kind === 'mine' && (
          <>
            <circle cx="8" cy="5.5" r="2.5" />
            <path d="M3 13.5c.8-2.4 2.7-3.5 5-3.5s4.2 1.1 5 3.5" />
          </>
        )}
      </svg>
    </Show>
  );
}

/**
 * Issues of every project, from wherever each project keeps them: GitHub or
 * GitLab by the project's remote, or a Linear team. An issue becomes a task
 * with one press. Shown as a list, with the sources at the left, or as a
 * board: no task yet, in work, has a request. The issue and the request of a
 * task open at the right, side by side.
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
  /** The card that connects a service, opened from the sources: Linear's or Sentry's. */
  const [connecting, setConnecting] = createSignal<'linear' | 'sentry' | null>(null);
  /** The board or the list, as the user chose last. */
  const [as, setAs] = shownAs('issues');
  /** The column "No task yet" shows all of its issues, not the first few. */
  const [allFree, setAllFree] = createSignal(false);

  /** The story of an issue at the right: the issue, what its task did, and where its request stands. */
  const previews: Previews = createPreviews();

  /**
   * The task that works on an issue, as the lists say now. A panel is opened from a row, and it stays
   * open while the lists are read again: a task found since then is the panel's to lead to as well,
   * or the panel would offer to start a second one.
   */
  const taskNow = (list: Issue[] | undefined, issue: Issue) =>
    (list?.find((one) => one.key === issue.key) ?? issue).taskId;
  const taskOf = (entry: Entry) =>
    entry.source === 'linear'
      ? taskNow(mine()?.issues, entry.issue)
      : taskNow(projects()?.find((one) => one.projectId === entry.projectId())?.issues, entry.issue);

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
  /** "PR" or "MR" for the repository of a project; "request" where that is not known. */
  const requestShort = (projectId: string) =>
    (projects() ?? []).find((project) => project.projectId === projectId)?.requestShort ?? 'request';
  /**
   * The request of an issue: the one of the task that works on it, or else the one its issue has on
   * another branch, to read at the right; else, for a task with a branch, the way to open one, in
   * the task's Changes.
   */
  const RequestOf = (props: { task: Task; entry: Entry }): JSX.Element => {
    const own = () => requestOf(props.task.info.id);
    const other = () => (others()[props.task.info.id] ?? [])[0];
    return (
      <Show
        when={own()}
        fallback={
          <Show when={props.task.info.branch && requestsLoaded()}>
            <Show
              when={other()}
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
              {(found) => (
                <RequestButton
                  previews={previews}
                  id={`request:${props.task.info.projectId}:${found().number}`}
                  request={found()}
                  story={() => storyOf(props.entry)}
                />
              )}
            </Show>
          </Show>
        }
      >
        {(known) => (
          <RequestButton
            previews={previews}
            id={requestOpenedId(props.task.info.id)}
            request={known()}
            story={() => storyOf(props.entry)}
          />
        )}
      </Show>
    );
  };

  /**
   * The request in the story of an issue: the one of the task that works on it, or else the one its
   * issue has on another branch, which no task here is on.
   */
  const storyRequest = (taskId: string | null, projectId: string): StoryRequest | null => {
    if (!taskId) return null;
    const own = requestOf(taskId);
    const place = state.tasks[taskId]?.info.projectId ?? projectId;
    if (own) {
      return {
        id: requestOpenedId(taskId),
        title: own.title,
        projectId: place,
        taskId,
        number: own.number,
        url: own.url,
        ask: () => core.request<Detail>('mr.detail', { taskId }),
      };
    }
    const other = state.tasks[taskId]?.info.branch ? (others()[taskId] ?? [])[0] : undefined;
    if (!other) return null;
    return {
      id: `request:${place}:${other.number}`,
      title: other.title,
      projectId: place,
      number: other.number,
      url: other.url,
      ask: () => core.request<Detail>('mr.detailOf', { projectId: place, number: other.number }),
    };
  };

  // Once the lists and the tasks' own requests are known, the issues' other requests are looked for.
  createEffect(() => {
    if (projects() !== null && mine() !== undefined && requestsLoaded()) void lookForOthers();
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

  /**
   * An issue to start from scratch (#123): the task it has lets go of it. Whether that task is
   * archived as well is the user's to say; it is, unless they say not.
   */
  const [over, setOver] = createSignal<{ entry: Entry; taskId: string; archive: boolean } | null>(null);

  /** Lets the task go of the issue, archives it when asked, and with `again` starts a new task on the issue. */
  const startOver = (again: boolean) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const asked = over();
      if (!asked) return;
      setOver(null);
      const { entry, taskId, archive } = asked;
      await unlinkIssue(taskId);
      if (archive) await archiveTask(taskId);
      // The rows say "No task yet" at once, before the lists are read again.
      const freed = <T extends Issue>(issues: T[]): T[] =>
        issues.map((one) => (one.taskId === taskId ? { ...one, taskId: null } : one));
      setMine((was) => was && { ...was, issues: freed(was.issues) });
      setProjects((was) => was?.map((one) => ({ ...one, issues: freed(one.issues) })) ?? null);
      if (!archive) void sync();
      if (again) await start(entry.projectId(), entry.issue, entry.source);
    });

  /**
   * Starts the task, on the branch of a request when one is given. The list stays on screen (#121):
   * one issue after another can be handed out, and the row, and the panel, lead to the task.
   */
  const startNow = (projectId: string, issue: Issue, source?: 'linear', request?: number) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      setUnderWay(null);
      setStarting(`${projectId}:${issue.key}`);
      try {
        const taskId = await startIssue(projectId, issue.key, chosenAgent(), source, request, choices.choices());
        // The row leads to the task at once, before the lists are read again.
        const held = <T extends Issue>(issues: T[]): T[] =>
          issues.map((one) => (one.key === issue.key && one.taskId === null ? { ...one, taskId } : one));
        if (source === 'linear') setMine((was) => was && { ...was, issues: held(was.issues) });
        setProjects(
          (was) =>
            was?.map((one) => (one.projectId === projectId ? { ...one, issues: held(one.issues) } : one)) ?? null,
        );
      } finally {
        setStarting(null);
      }
    });

  /**
   * What "Start" does: looks first whether the issue has a request open in this repository. With
   * none, which is the usual case, the task starts at once on a branch of its own.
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
   * The project a Linear issue of the user's would start in: the one picked here, else the one its
   * labels speak of ("Frontend" in the frontend's folder, #122), else the project that takes its
   * issues from the issue's team ("OPS-12" from team OPS), else the first project.
   */
  const placeFor = (issue: Issue): string => {
    const picked = placeOf()[issue.key];
    const all = projects() ?? [];
    if (picked && all.some((project) => project.projectId === picked)) return picked;
    return placeOfIssue(
      issue.key,
      issue.labels,
      all.map((project) => ({
        projectId: project.projectId,
        name: projectName(project.projectId),
        linearTeam: project.linearTeam,
      })),
    );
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

  /** What is known of Sentry: its card opens from the sources, its errors are a list of their own. */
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
  /** What the list on show is called. */
  const sectionName = () => {
    const now = sectionNow();
    if (now === 'all') return 'All open';
    if (now === 'mine') return 'Assigned to you in Linear';
    if (now === 'sentry') return 'Sentry errors';
    return projectName(now);
  };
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
    more: [
      ...issue.labels,
      issue.assignee,
      issue.project ?? null,
      issue.priority ? (issue.priorityLabel ?? null) : null,
    ],
    stateType: issue.stateType,
    project: issue.project ?? null,
    priority: issue.priority ?? 0,
    priorityLabel: issue.priorityLabel ?? '',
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
  /** True when the issue's task has a request of its own. */
  const requested = (issue: Issue) => Boolean(issue.taskId && requestOf(issue.taskId));
  /** The filter as it applies: the board shows every open issue, by what is done with it. */
  const filterNow = (): Filter => (as() === 'board' ? 'open' : filter());

  /** The issues of a list that are on show: the ones the filters leave and the search finds, in the order picked. */
  const shown = (list: Issue[]) => {
    const now = Date.now();
    const left = list.filter(
      (issue) =>
        (filterNow() !== 'free' || !issue.taskId) &&
        (filterNow() !== 'requested' || requested(issue)) &&
        (stateNow() === '' || issue.state === stateNow()) &&
        inCycle(issue.cycle, cycleNow(), now, cycles()),
    );
    return inGroups(looked(left, query(), issueSort(), readOf), groupNow(), readOf);
  };
  /**
   * What the list is put in groups by: the grouping picked, or, with none picked, the state when
   * the list is ordered by state (#120).
   */
  const groupNow = (): IssueGroup => (issueGroup() === 'none' && issueSort() === 'state' ? 'state' : issueGroup());
  /**
   * What stands over the first issue of each group: the group and how many are in it. `undefined`
   * for every other row, and when the list is not in groups.
   */
  const groupHead = (list: Issue[], at: number): string | undefined => {
    const group = groupNow();
    if (group === 'none') return undefined;
    const nameOf = (issue: Issue) => groupOf(readOf(issue), group).name;
    const name = nameOf(list[at]!);
    if (at > 0 && nameOf(list[at - 1]!) === name) return undefined;
    return `${name} · ${list.filter((one) => nameOf(one) === name).length}`;
  };
  /** Why a list that has issues shows none: the search found nothing, a filter left none, or every one has a task. */
  const noneWords = (list: Issue[], allTaken: string, none: string) => {
    if (list.length === 0) return none;
    if (searching()) return `Nothing here matches “${query().trim()}”.`;
    if (picking()) return 'Nothing here is in the state and the cycle picked above.';
    if (filterNow() === 'requested') return 'No issue here has a task with a request.';
    return filterNow() === 'free' ? allTaken : none;
  };
  const used = (kind: 'github' | 'gitlab' | 'linear') => (projects() ?? []).some((project) => project.source === kind);
  const hostOf = (project: ProjectIssues): IssueHost => (project.source === 'none' ? 'github' : project.source);
  const sourceWords: Record<ProjectIssues['source'], string> = {
    github: 'GitHub',
    gitlab: 'GitLab',
    linear: 'Linear',
    none: 'No tracker',
  };

  /** Every issue as an entry: the user's own of Linear first, then each project's. */
  const mineEntries = (issues: Issue[]): Entry[] =>
    issues.map((issue) => ({
      issue,
      projectId: () => placeFor(issue),
      source: 'linear',
      host: 'linear',
      from: `Linear · ${issue.key.split('-')[0]}`,
    }));
  const projectEntries = (project: ProjectIssues, issues: Issue[]): Entry[] =>
    issues.map((issue) => ({
      issue,
      projectId: () => project.projectId,
      host: hostOf(project),
      from: projectName(project.projectId),
    }));
  /** How many issues there are, and how many have a task, over every list on show. */
  const totals = createMemo(() => {
    const all = listed();
    return { all: all.length, held: all.filter((issue) => issue.taskId).length };
  });
  /** How many issues have a task that waits for the user. */
  const waiting = createMemo(
    () =>
      listed().filter((issue) => {
        const task = issue.taskId ? state.tasks[issue.taskId] : undefined;
        return task && ['needs', 'turn'].includes(stageOfTask(task));
      }).length,
  );

  /**
   * The story of an issue, as its row, its card and its key open it: the issue, the task that works
   * on it and its request, read anew as the lists are; for an issue nobody works on, the press that
   * starts a task with the project and the agent picked as the row picks them.
   */
  const storyOf = (entry: Entry): Story => {
    const { issue, source } = entry;
    const projectId = entry.projectId();
    const blocked = () => starting() !== null || chosenAgent() === '' || entry.projectId() === '';
    return {
      issue: {
        id: `issue:${source ?? projectId}:${issue.key}`,
        title: issue.title,
        projectId,
        key: issue.key,
        host: entry.host,
        ask: () => core.request<Detail>('issues.detail', { projectId, key: issue.key, source }),
      },
      taskId: () => taskOf(entry) ?? null,
      request: () => storyRequest(taskOf(entry) ?? null, entry.projectId()),
      from: entry.from,
      start: {
        press: () => void start(entry.projectId(), entry.issue, entry.source),
        disabled: blocked,
        starting: () => starting() === `${entry.projectId()}:${entry.issue.key}`,
        pickers: () => <StartPickers entry={entry} />,
        moves: entry.host === 'linear' && !services()?.linear.readOnly,
      },
      startOver: () => {
        const taskId = taskOf(entry);
        if (taskId) setOver({ entry, taskId, archive: true });
      },
      requestShort: () => requestShort(entry.projectId()),
    };
  };

  /** Beside "Start a task" in the story: the project the task starts in, and the agent it starts with. */
  const StartPickers = (props: { entry: Entry }) => (
    <>
      <Show
        when={props.entry.source === 'linear' && (projects() ?? []).length > 1}
        fallback={<span class="fine story-place">in {projectName(props.entry.projectId())}</span>}
      >
        <label class="story-pick">
          in
          <select
            aria-label="Project the task starts in"
            value={placeFor(props.entry.issue)}
            onChange={(event) => setPlaceOf({ ...placeOf(), [props.entry.issue.key]: event.currentTarget.value })}
          >
            <For each={projects() ?? []}>
              {(project) => <option value={project.projectId}>{projectName(project.projectId)}</option>}
            </For>
          </select>
        </label>
      </Show>
      <Show when={agents().length > 0}>
        <label class="story-pick">
          with
          <select
            aria-label="Agent the task starts with"
            value={chosenAgent()}
            onChange={(event) => setAgentId(event.currentTarget.value)}
          >
            <For each={agents()}>{(agent) => <option value={agent.id}>{agent.name}</option>}</For>
          </select>
        </label>
      </Show>
    </>
  );

  // An issue picked in the search over everything opens at the right once a list holds it. A list
  // read after it was picked that does not hold it (closed in the meantime) lets the wish go.
  createEffect(() => {
    const wish = wantedIssue();
    if (!wish) return;
    const entry =
      wish.source === 'linear'
        ? mineEntries(mine()?.issues ?? []).find((one) => one.issue.key === wish.key)
        : (projects() ?? [])
            .filter((one) => one.projectId === wish.projectId)
            .flatMap((one) => projectEntries(one, one.issues))
            .find((one) => one.issue.key === wish.key);
    if (entry) {
      setWantedIssue(null);
      untrack(() => previews.open(storyOf(entry), 'issue'));
    } else if (!syncing() && (syncedAt() ?? 0) >= wish.at) setWantedIssue(null);
  });
  onCleanup(() => setWantedIssue(null));

  /** The button of an issue's key: it opens the issue at the right, and closes it again. */
  const KeyButton = (props: { entry: Entry; long?: boolean }) => (
    <IssueButton
      previews={previews}
      id={`issue:${props.entry.source ?? props.entry.projectId()}:${props.entry.issue.key}`}
      story={() => storyOf(props.entry)}
      issueKey={props.entry.issue.key}
      host={props.entry.host}
      long={props.long}
    />
  );

  /** "Start" for an issue nobody works on: with the project it would start in, for one of the user's in Linear. */
  const StartButton = (props: { entry: Entry; quiet?: boolean }) => (
    <>
      <Show when={props.entry.source === 'linear' && (projects() ?? []).length > 1}>
        <select
          class="issue-place"
          aria-label={`Project for ${props.entry.issue.key}`}
          value={placeFor(props.entry.issue)}
          onChange={(event) => setPlaceOf({ ...placeOf(), [props.entry.issue.key]: event.currentTarget.value })}
        >
          <For each={projects() ?? []}>
            {(project) => <option value={project.projectId}>{projectName(project.projectId)}</option>}
          </For>
        </select>
      </Show>
      <button
        type="button"
        class="btn small issue-start"
        classList={{ ghost: props.quiet }}
        title="Start a task on it and open it in the editor: the agent, the code, the changes and the preview"
        disabled={starting() !== null || chosenAgent() === '' || props.entry.projectId() === ''}
        onClick={() => void start(props.entry.projectId(), props.entry.issue, props.entry.source)}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2.5 1.5l6 3.5-6 3.5z" fill="currentColor" />
        </svg>
        {starting() === `${props.entry.projectId()}:${props.entry.issue.key}` ? 'Starting' : 'Start'}
      </button>
    </>
  );

  /**
   * The folder the task of an issue works in, as the rows without a task offer theirs. Another one
   * picked asks to move the task there; the list shows where it works until it has moved.
   */
  const TaskPlace = (props: { task: Task }) => (
    <select
      class="issue-place task-place"
      aria-label={`Folder of the task ${props.task.info.title}`}
      title="The folder its task works in. Pick another to move the task there"
      value={props.task.info.projectId}
      onChange={(event) => {
        const picked = event.currentTarget.value;
        event.currentTarget.value = props.task.info.projectId;
        if (picked !== props.task.info.projectId) askToMove(props.task.info.id, picked);
      }}
    >
      <For each={state.projects}>{(project) => <option value={project.id}>{project.name}</option>}</For>
      <option value={ANOTHER_FOLDER}>Another folder…</option>
    </select>
  );

  /** Where the task of an issue stands, in a word, with its agent. */
  const TaskWord = (props: { task: Task }) => (
    <span class="issue-task">
      <Chip agentId={props.task.info.agentId} short={agentOf(props.task)?.short ?? '··'} flat />
      <span class="issue-task-agent">{agentOf(props.task)?.name ?? props.task.info.agentId}</span>
      <span aria-hidden="true">·</span>
      <StageGlyph stage={stageOfTask(props.task)} />
      <span class={`issue-task-stage stage-${stageOfTask(props.task)}`}>{stageWord(stageOfTask(props.task))}</span>
    </span>
  );

  /** What is said under the task of an issue: its request and how it stands, or that it has none yet. */
  const taskLine = (task: Task) => {
    const known = requestOf(task.info.id);
    if (!known) return task.info.branch ? 'No request yet' : 'No branch of its own';
    const parts = [requestWords(known).short];
    if (known.state !== 'open') parts.push(known.state);
    else if (known.draft) parts.push('draft');
    else if (known.checks.state === 'passed') parts.push('checks passed');
    else if (known.checks.state === 'failed') parts.push(`${known.checks.failed} failed`);
    else if (known.checks.state === 'pending') parts.push('checks running');
    return parts.join(' · ');
  };

  /** One issue as a row of the list: its key, its name, who has it, its task, and what to do. */
  const Row = (props: { entry: Entry; group?: string }) => {
    const task = () => {
      const id = taskOf(props.entry) ?? props.entry.issue.taskId;
      return id ? state.tasks[id] : undefined;
    };
    return (
      <div
        class="issue-row issues-row"
        classList={{ waits: Boolean(task() && ['needs', 'turn'].includes(stageOfTask(task()!))) }}
        data-group={props.group}
        data-key={props.entry.issue.key}
        data-url={props.entry.issue.url}
      >
        {/* The key and, under it, the request of its task: the presses that open the story at the right. */}
        <span class="issues-key">
          <KeyButton entry={props.entry} />
          <Show when={task()}>{(held) => <RequestOf task={held()} entry={props.entry} />}</Show>
        </span>
        <div class="issues-what">
          <div class="issues-name-line">
            <button
              type="button"
              class="name issue-open"
              title={`${props.entry.issue.title}\nRead it here: the description, the comments and the pictures`}
              onClick={() => previews.open(storyOf(props.entry), 'issue')}
            >
              {props.entry.issue.title}
            </button>
            <For each={props.entry.issue.labels.slice(0, 2)}>{(label) => <span class="tag">{label}</span>}</For>
          </div>
          <div class="issues-sub">
            <span>{props.entry.from}</span>
            <Show when={props.entry.issue.project}>
              {(project) => (
                <>
                  <span aria-hidden="true">·</span>
                  <span class="issue-project" title="The project it belongs to">
                    {project()}
                  </span>
                </>
              )}
            </Show>
            <Show when={(props.entry.issue.priority ?? 0) > 0}>
              <span aria-hidden="true">·</span>
              <span
                class="issue-priority"
                data-priority={props.entry.issue.priority}
                title="How urgent it is, as the tracker says"
              >
                {props.entry.issue.priorityLabel || `Priority ${props.entry.issue.priority}`}
              </span>
            </Show>
            <span aria-hidden="true">·</span>
            <span class="issue-state">
              {props.entry.issue.state}
              <Show when={props.entry.issue.cycle}>{(cycle) => <> · {cycleWords(cycle(), Date.now())}</>}</Show>
            </span>
            <Show when={props.entry.issue.updatedAt > 0}>
              <span aria-hidden="true">·</span>
              <span>{ago(props.entry.issue.updatedAt)}</span>
            </Show>
          </div>
        </div>
        <span class="issues-who" classList={{ nobody: !props.entry.issue.assignee }}>
          {props.entry.issue.assignee ?? 'No one'}
        </span>
        <Show
          when={task()}
          fallback={
            <>
              <span class="issues-task where-stopped">No task yet</span>
              <span class="issues-do">
                <StartButton entry={props.entry} quiet />
              </span>
            </>
          }
        >
          {(held) => (
            <>
              <div class="issues-task">
                <TaskWord task={held()} />
                <span class="issues-sub">{taskLine(held())}</span>
              </div>
              <span class="issues-do">
                <a
                  class="btn small"
                  classList={{ primary: ['needs', 'turn'].includes(stageOfTask(held())) }}
                  href={taskHref(held().info.id)}
                  title="Open its task in the editor: the agent, the code, the changes and the preview"
                >
                  Open task
                </a>
                <TaskPlace task={held()} />
              </span>
            </>
          )}
        </Show>
      </div>
    );
  };

  /** The panel that says how to connect Linear, or which account is connected. */
  const LinearCard = () => (
    <Show when={services()}>
      {(status) => (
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
                          It may only read: issues are not moved when a task starts or merges. A key with write access
                          changes that.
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
              <span class="soft">Linear opens in your browser: press “New API key”, copy it and paste it here.</span>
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
            <button type="button" class="btn small" disabled={key().trim() === ''} onClick={() => void saveKey()}>
              Connect
            </button>
          </Show>
          <button
            type="button"
            class="btn small ghost"
            aria-label="Done with the card of Linear"
            onClick={() => setConnecting(null)}
          >
            Done
          </button>
        </section>
      )}
    </Show>
  );

  /** What stands over the lists: what went wrong, what is not signed in, the card of the service being connected. */
  const Above = () => (
    <>
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={services()}>
        {(status) => (
          <>
            <Show when={used('github') && !status().github.signedIn}>
              <p class="banner warn flush">{status().github.hint}</p>
            </Show>
            <Show when={used('gitlab') && !status().gitlab.signedIn}>
              <p class="banner warn flush">{status().gitlab.hint}</p>
            </Show>
          </>
        )}
      </Show>
      <Show when={connecting() === 'linear'}>
        <LinearCard />
      </Show>
      {/* Sentry's card keeps what is happening with it (a sign-in on its way) while it is closed. */}
      <div class="issues-sentry-card" hidden={connecting() !== 'sentry'}>
        <SentryConnect sentry={sentry} onShow={() => setSection('sentry')} />
        <button
          type="button"
          class="btn small ghost"
          aria-label="Done with the card of Sentry"
          onClick={() => setConnecting(null)}
        >
          Done
        </button>
      </div>
    </>
  );

  /** "Synced just now", and the press that reads everything again. */
  const SyncNow = () => (
    <button
      type="button"
      class="btn small ghost"
      disabled={syncing()}
      onClick={() => {
        // What was found of the issues' requests is looked for anew as well.
        setOthers({});
        void sync();
      }}
    >
      {syncing() ? 'Syncing' : 'Sync now'}
    </button>
  );

  /** The search, the order, and the agent a task starts with. */
  const Search = () => (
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
  );
  const StartWith = () => (
    <Show when={agents().length > 0}>
      <div class="issues-agent issues-start">
        <label class="issues-agent">
          Start with
          <select value={chosenAgent()} onChange={(event) => setAgentId(event.currentTarget.value)}>
            <For each={agents()}>{(agent) => <option value={agent.id}>{agent.name}</option>}</For>
          </select>
        </label>
        <ChoiceSelects of={choices} what="the task" />
      </div>
    </Show>
  );
  const Pickers = () => (
    <>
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
          <select value={cycleNow()} onChange={(event) => setCycleFilter(event.currentTarget.value as CycleFilter)}>
            <For each={CYCLE_FILTERS}>{([value, words]) => <option value={value}>{words}</option>}</For>
          </select>
        </label>
      </Show>
    </>
  );

  // ----- the list, with the sources at the left -----

  /** The sources fold to a rail while a preview is open, unless the user unfolds them; they unfold with the last preview. */
  const [unfolded, setUnfolded] = createSignal(false);
  createEffect(() => {
    if (!previews.any()) setUnfolded(false);
  });
  const sourcesFolded = () => previews.any() && !unfolded();

  /** The sources there are: every open issue, each project, the user's own in Linear, the errors of Sentry. */
  const sources = createMemo(() => {
    const found: {
      id: string;
      name: string;
      kind: 'all' | IssueHost | 'none' | 'mine';
      from?: string;
      count: number;
    }[] = [
      {
        id: 'all',
        name: 'All open',
        kind: 'all',
        count:
          (projects() ?? []).reduce((sum, project) => sum + project.issues.length, 0) + (mine()?.issues.length ?? 0),
      },
    ];
    for (const project of projects() ?? []) {
      found.push({
        id: project.projectId,
        name: projectName(project.projectId),
        kind: project.source === 'none' ? 'none' : project.source,
        from: project.source === 'linear' ? `Linear ${project.linearTeam ?? ''}`.trim() : sourceWords[project.source],
        count: project.issues.length,
      });
    }
    if (mine())
      found.push({ id: 'mine', name: 'Assigned to you', kind: 'mine', from: 'Linear', count: mine()!.issues.length });
    if (sentryOn()) found.push({ id: 'sentry', name: 'Sentry errors', kind: 'sentry', count: sentry.count() });
    return found;
  });
  /** How many issues of every list are without a task, and how many have a task with a request. */
  const filterCounts = createMemo(() => {
    const all = [...(mine()?.issues ?? []), ...(projects() ?? []).flatMap((project) => project.issues)];
    return { free: all.filter((issue) => !issue.taskId).length, requested: all.filter(requested).length };
  });

  const Sources = () => (
    <Show
      when={!sourcesFolded()}
      fallback={
        <nav class="issues-side folded" aria-label="Sources, folded">
          <button
            type="button"
            class="btn small ghost issues-unfold"
            aria-label="Unfold the sources and filters"
            title="Unfold the sources and filters"
            onClick={() => setUnfolded(true)}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              aria-hidden="true"
            >
              <rect x="2" y="2.5" width="12" height="11" rx="2" />
              <path d="M6 2.5v11M8.5 6.5L10 8l-1.5 1.5" />
            </svg>
          </button>
          <For each={sources()}>
            {(one) => (
              <button
                type="button"
                class="issues-rail-source"
                aria-pressed={sectionNow() === one.id}
                aria-label={`${one.name}${one.from ? ` · ${one.from}` : ''}: ${one.count}`}
                title={one.name}
                onClick={() => setSection(one.id)}
              >
                <SourceMark kind={one.kind} />
                <span class="count">{one.count}</span>
              </button>
            )}
          </For>
        </nav>
      }
    >
      <aside class="issues-side" aria-label="Sources and filters">
        <h2 class="issues-side-title">Sources</h2>
        <div class="issues-sources" role="group" aria-label="Which list to show">
          <For each={sources()}>
            {(one) => (
              <button
                type="button"
                class="issues-source"
                aria-pressed={sectionNow() === one.id}
                onClick={() => setSection(one.id)}
              >
                <SourceMark kind={one.kind} />
                <span class="issues-source-name">{one.name}</span>
                <Show when={one.from}>
                  <span class="issues-source-from">{one.from}</span>
                </Show>
                <span class="count">{one.count}</span>
              </button>
            )}
          </For>
        </div>
        {/* What is not connected yet, each with the way to connect it; what is, with the way to change it. */}
        <Show when={services()}>
          {(status) => (
            <div class="issues-connects">
              <div class="issues-connect-line host-linear">
                <HostMark host="linear" />
                <span class="grow">Linear</span>
                <button
                  type="button"
                  class="btn tiny"
                  classList={{ ghost: status().linear.hasKey }}
                  aria-expanded={connecting() === 'linear'}
                  aria-label={status().linear.hasKey ? 'Linear settings' : 'Show how to connect Linear'}
                  onClick={() => setConnecting(connecting() === 'linear' ? null : 'linear')}
                >
                  {status().linear.hasKey ? 'Settings' : 'Connect'}
                </button>
              </div>
              <Show when={!status().linear.hasKey}>
                <p class="issues-connect-note">Not connected. The issues assigned to you come from it.</p>
              </Show>
              <div class="issues-connect-line host-sentry">
                <HostMark host="sentry" />
                <span class="grow">Sentry</span>
                <button
                  type="button"
                  class="btn tiny"
                  classList={{ ghost: sentryOn() }}
                  aria-expanded={connecting() === 'sentry'}
                  aria-label={sentryOn() ? 'Sentry settings' : 'Show how to connect Sentry'}
                  onClick={() => setConnecting(connecting() === 'sentry' ? null : 'sentry')}
                >
                  {sentryOn() ? 'Settings' : 'Connect'}
                </button>
              </div>
              <Show when={!sentryOn()}>
                <p class="issues-connect-note">
                  Not connected. Its errors become tasks, stack trace and all. Sentry is only read.
                </p>
              </Show>
            </div>
          )}
        </Show>

        <h2 class="issues-side-title">Filters</h2>
        <div class="issues-sources" role="group" aria-label="Which issues to show">
          <button
            type="button"
            class="issues-source"
            aria-pressed={filter() === 'free'}
            onClick={() => setFilter(filter() === 'free' ? 'open' : 'free')}
          >
            <SourceMark kind="none" />
            <span class="issues-source-name">Without a task</span>
            <span class="count">{filterCounts().free}</span>
          </button>
          <button
            type="button"
            class="issues-source"
            aria-pressed={filter() === 'requested'}
            onClick={() => setFilter(filter() === 'requested' ? 'open' : 'requested')}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              aria-hidden="true"
              class="host-mark"
            >
              <circle cx="4.5" cy="3.5" r="1.5" />
              <circle cx="4.5" cy="12.5" r="1.5" />
              <circle cx="11.5" cy="12.5" r="1.5" />
              <path d="M4.5 5v6M11.5 11V7a2 2 0 0 0-2-2H7" />
            </svg>
            <span class="issues-source-name">Has a request</span>
            <span class="count">{filterCounts().requested}</span>
          </button>
        </div>

        <div class="issues-side-foot issues-status">
          <div class="issues-synced">
            <span class="soft grow">
              {projects() === null ? 'Reading the issues' : connected()}
              <Show when={syncedAt()}>{(at) => <> Synced {ago(at())}.</>}</Show>
            </span>
            <SyncNow />
          </div>
          <p class="fine">
            Starting a task from a Linear issue moves the issue to In progress; merging its request moves it to Done.
          </p>
        </div>
      </aside>
    </Show>
  );

  /** The issues of the user's own in Linear, as a group of the list. */
  const MineGroup = (props: { linear: NonNullable<LinearMine> }) => (
    <section class="issues-group" aria-label="Assigned to you in Linear">
      <div class="issues-group-head">
        <h2 class="issues-group-title">Assigned to you in Linear</h2>
        <span class="stage-note">
          {countWords(shown(props.linear.issues).length, props.linear.issues.length, query(), 'open', picking())} ·
          every team
        </span>
      </div>
      <Show when={props.linear.problem}>
        <p class="stage-row plain danger">{props.linear.problem}</p>
      </Show>
      <Show when={!props.linear.problem && shown(props.linear.issues).length === 0}>
        <p class="stage-row plain">
          {noneWords(props.linear.issues, 'Every issue assigned to you has a task.', 'Nothing is assigned to you.')}
        </p>
      </Show>
      <For each={mineEntries(shown(props.linear.issues))}>
        {(entry, at) => <Row entry={entry} group={groupHead(shown(props.linear.issues), at())} />}
      </For>
    </section>
  );

  /** The issues of one project, as a group of the list, with the way to pick its Linear team. */
  const ProjectGroup = (props: { project: ProjectIssues }) => (
    <section class="issues-group">
      <div class="issues-group-head">
        <h2 class="issues-group-title">{projectName(props.project.projectId)}</h2>
        <span class="stage-note">
          {props.project.source === 'none'
            ? 'No tracker: its remote is not on GitHub or GitLab, and no Linear team is set'
            : `${props.project.label} · ${countWords(shown(props.project.issues).length, props.project.issues.length, query(), 'open', picking())}`}
        </span>
        <span class="grow" />
        <Show
          when={teamOf() === props.project.projectId}
          fallback={
            <button
              type="button"
              class="btn tiny ghost"
              onClick={() => {
                setTeam(props.project.linearTeam ?? '');
                setTeamOf(props.project.projectId);
              }}
            >
              {props.project.linearTeam ? 'Change the Linear team' : 'Use a Linear team'}
            </button>
          }
        >
          <Show
            when={account()?.teams.length}
            fallback={
              <input
                class="field narrow"
                aria-label={`Linear team key for ${projectName(props.project.projectId)}`}
                placeholder="Team key, such as APP"
                value={team()}
                onInput={(event) => setTeam(event.currentTarget.value)}
                onKeyDown={(event) => event.key === 'Enter' && void saveTeam(props.project.projectId)}
              />
            }
          >
            <select
              class="issue-place"
              aria-label={`Linear team for ${projectName(props.project.projectId)}`}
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
          <button type="button" class="btn tiny" onClick={() => void saveTeam(props.project.projectId)}>
            {team().trim() === '' ? 'Use the code host' : 'Save'}
          </button>
          <button type="button" class="btn tiny ghost" onClick={() => setTeamOf(null)}>
            Cancel
          </button>
        </Show>
      </div>

      <Show when={props.project.problem}>
        {(said) => (
          <Show when={missingTool(said())} fallback={<p class="stage-row plain danger">{said()}</p>}>
            <div class="stage-row plain">
              <ToolProblem said={said()} />
            </div>
          </Show>
        )}
      </Show>
      <Show when={!props.project.problem && shown(props.project.issues).length === 0}>
        <p class="stage-row plain">
          {props.project.source === 'none'
            ? 'Nothing to list.'
            : noneWords(props.project.issues, 'Every open issue has a task.', 'No open issues.')}
        </p>
      </Show>
      <For each={projectEntries(props.project, shown(props.project.issues))}>
        {(entry, at) => <Row entry={entry} group={groupHead(shown(props.project.issues), at())} />}
      </For>
    </section>
  );

  const ListView = () => (
    <div class="issues-a" classList={{ folded: sourcesFolded() }}>
      <Sources />
      <main
        class="page issues-main"
        // On an issue: what its row offers. A link to its task is left to the task's own menu.
        onContextMenu={(event) => {
          const issue = taskAt(event.target) ? null : issueRowAt(event.target);
          if (issue) showMenu(event, issueItems(issue), `${issue.key} ${issue.title}`);
        }}
      >
        <div class="issues-inner">
          <div class="issues-head">
            <h1 class="issues-title">Issues</h1>
            <span class="issues-sum">
              {sectionName()} · {totals().all} {totals().all === 1 ? 'issue' : 'issues'} · {totals().held}{' '}
              {totals().held === 1 ? 'has' : 'have'} a task
            </span>
            <span class="grow" />
            <ShownAsSwitch value={as()} onChange={setAs} what="issues" />
          </div>
          <div class="issues-tools">
            <Search />
            <label class="issues-agent">
              Sort
              <select value={issueSort()} onChange={(event) => setIssueSort(event.currentTarget.value as IssueSort)}>
                <For each={ISSUE_SORTS}>{([sort, words]) => <option value={sort}>{words}</option>}</For>
              </select>
            </label>
            <label class="issues-agent">
              Group
              <select value={issueGroup()} onChange={(event) => setIssueGroup(event.currentTarget.value as IssueGroup)}>
                <For each={ISSUE_GROUPS}>{([group, words]) => <option value={group}>{words}</option>}</For>
              </select>
            </label>
            <Pickers />
            <span class="grow" />
            <StartWith />
          </div>
          <Show when={sourcesFolded()}>
            <p class="issues-folded-note">
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.4"
                aria-hidden="true"
              >
                <circle cx="8" cy="8" r="6" />
                <path d="M8 7.2v3.6M8 5h.01" />
              </svg>
              <span class="grow">The sources fold to a rail while the previews are open.</span>
              <button type="button" class="btn tiny ghost" onClick={() => setUnfolded(true)}>
                Unfold
              </button>
            </p>
          </Show>
          <Above />

          <div class="issues-table">
            <div class="issues-row issues-table-head" aria-hidden="true">
              <span class="issues-key">Key</span>
              <span class="issues-what">Issue</span>
              <span class="issues-who">Assignee</span>
              <span class="issues-task">Task</span>
              <span class="issues-do" />
            </div>
            <Show when={shows('mine') && mine()}>{(linear) => <MineGroup linear={linear()} />}</Show>
            <Show when={projects() !== null && projects()!.length === 0}>
              <p class="soft">No projects yet. Start a task from Home and its folder becomes a project.</p>
            </Show>
            <For each={(projects() ?? []).filter((project) => shows(project.projectId))}>
              {(project) => <ProjectGroup project={project} />}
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
        </div>
      </main>
    </div>
  );

  // ----- the board: no task yet, in work, has a request -----

  /** Every issue of the lists on show, once: one that is in two lists (the user's own and a team's) is the team's. */
  const boardEntries = createMemo(() => {
    const projectsOn = (projects() ?? []).filter((project) => shows(project.projectId));
    const ofProjects = projectsOn.flatMap((project) => projectEntries(project, shown(project.issues)));
    const keys = new Set(ofProjects.map((entry) => entry.issue.key));
    const ofMine = shows('mine')
      ? mineEntries(shown(mine()?.issues ?? [])).filter((entry) => !keys.has(entry.issue.key))
      : [];
    return { mine: ofMine, projects: ofProjects };
  });
  const heldTask = (entry: Entry) => {
    const id = taskOf(entry) ?? entry.issue.taskId;
    return id ? state.tasks[id] : undefined;
  };
  const free = createMemo(() => ({
    mine: boardEntries().mine.filter((entry) => !heldTask(entry)),
    rest: boardEntries().projects.filter((entry) => !heldTask(entry)),
  }));
  const inWork = createMemo(() =>
    [...boardEntries().mine, ...boardEntries().projects].filter(
      (entry) => heldTask(entry) && !requestOf(heldTask(entry)!.info.id),
    ),
  );
  const withRequest = createMemo(() =>
    [...boardEntries().mine, ...boardEntries().projects].filter(
      (entry) => heldTask(entry) && requestOf(heldTask(entry)!.info.id),
    ),
  );

  /** The first column of the board folds to a rail while a preview is open, unless the user unfolds it. */
  const [freeUnfolded, setFreeUnfolded] = createSignal(false);
  createEffect(() => {
    if (!previews.any()) setFreeUnfolded(false);
  });
  const freeFolded = () => previews.any() && !freeUnfolded();

  /** An issue nobody works on, as a line of the board's first column. */
  const FreeLine = (props: { entry: Entry }) => (
    <div class="issue-row issues-free" data-key={props.entry.issue.key} data-url={props.entry.issue.url}>
      <div class="issues-what">
        <div class="issues-name-line">
          <button
            type="button"
            class="name issue-open"
            title={`${props.entry.issue.title}\nRead it here: the description, the comments and the pictures`}
            onClick={() => previews.open(storyOf(props.entry), 'issue')}
          >
            {props.entry.issue.title}
          </button>
          <For each={props.entry.issue.labels.slice(0, 1)}>{(label) => <span class="tag">{label}</span>}</For>
        </div>
        <div class="issues-sub">
          <span class="issue-state">
            {props.entry.from} · {props.entry.issue.state}
          </span>
          <Show when={props.entry.issue.assignee}>
            <span aria-hidden="true">·</span>
            <span>{props.entry.issue.assignee}</span>
          </Show>
        </div>
      </div>
      <KeyButton entry={props.entry} />
      <StartButton entry={props.entry} />
    </div>
  );

  /** What a task's agent said last, or asks: the line a card of the board quotes. */
  const lastWords = (task: Task) => {
    for (let i = task.feed.length - 1; i >= 0; i--) {
      const entry = task.feed[i]!;
      if (entry.kind === 'permission' && !entry.answered)
        return `${agentOf(task)?.name ?? 'The agent'} asks: ${entry.title}`;
      if (entry.kind === 'agent') {
        const said = entry.text.replace(/\s+/g, ' ').trim();
        return said.length > 160 ? `${said.slice(0, 159)}…` : said;
      }
      if (entry.kind === 'user') break;
    }
    return task.info.state === 'running' ? `Working. Last sign of life ${ago(task.lastAt)}.` : '';
  };

  /** An issue in work, or with a request, as a card of the board. */
  const Card = (props: { entry: Entry }) => (
    <Show when={heldTask(props.entry)}>{(task) => <CardOf entry={props.entry} task={task()} />}</Show>
  );
  const CardOf = (props: { entry: Entry; task: Task }) => {
    const task = () => props.task;
    const known = () => requestOf(task().info.id);
    const stage = () => stageOfTask(task());
    const total = () => {
      const checks = known()?.checks;
      return checks ? checks.passed + checks.failed + checks.pending : 0;
    };
    return (
      <article
        class="issues-card"
        classList={{ waits: ['needs', 'turn'].includes(stage()) }}
        data-key={props.entry.issue.key}
        aria-label={props.entry.issue.title}
      >
        <div class="issues-card-from">
          <span class="mono">{props.entry.issue.key}</span> · {props.entry.from}
          <Show when={props.entry.issue.assignee}> · {props.entry.issue.assignee}</Show>
        </div>
        <button
          type="button"
          class="issues-card-name issue-open"
          title={`${props.entry.issue.title}\nRead it here: the description, the comments and the pictures`}
          onClick={() => previews.open(storyOf(props.entry), 'issue')}
        >
          {props.entry.issue.title}
        </button>
        <div class="issues-card-task">
          <TaskWord task={task()} />
          <span class="grow" />
          <span class="home-age">{ago(task().lastAt)}</span>
        </div>
        <div class="home-links">
          <KeyButton entry={props.entry} long />
          <RequestOf task={task()} entry={props.entry} />
        </div>
        <Show when={known()}>
          {(request) => (
            <Show when={total() > 0}>
              <div class="home-progress">
                <div
                  class="home-bar"
                  role="img"
                  aria-label={`${request().checks.passed} passed, ${request().checks.failed} failed, ${request().checks.pending} running`}
                >
                  <span class="home-bar-part part-green" style={{ flex: `${request().checks.passed} 1 0` }} />
                  <Show when={request().checks.failed > 0}>
                    <span class="home-bar-part part-red" style={{ flex: `${request().checks.failed} 1 0` }} />
                  </Show>
                  <Show when={request().checks.pending > 0}>
                    <span class="home-bar-part part-empty" style={{ flex: `${request().checks.pending} 1 0` }} />
                  </Show>
                </div>
                <span class="home-bar-words">
                  {request().draft ? 'Draft · ' : ''}
                  {request().checks.passed} of {total()} {total() === 1 ? 'check' : 'checks'} passed
                  {request().checks.failed > 0 ? ` · ${request().checks.failed} failed` : ''}
                </span>
              </div>
            </Show>
          )}
        </Show>
        <Show when={lastWords(task())}>
          <p class="issues-card-said">
            <span>{lastWords(task())}</span>
          </p>
        </Show>
        <div class="home-card-do">
          <a
            class="btn small"
            classList={{ primary: ['needs', 'turn'].includes(stage()) }}
            href={taskHref(task().info.id)}
            title="Open its task in the editor: the agent, the code, the changes and the preview"
          >
            {stage() === 'needs' && task().info.state === 'waiting_permission' ? 'Answer' : 'Open task'}
          </a>
        </div>
      </article>
    );
  };

  const BoardView = () => (
    <main
      class="page issues-board-page"
      onContextMenu={(event) => {
        const issue = taskAt(event.target) ? null : issueRowAt(event.target);
        if (issue) showMenu(event, issueItems(issue), `${issue.key} ${issue.title}`);
      }}
    >
      <div class="issues-inner">
        {/* What is connected, in one line over the board, with the way to connect what is not. */}
        <div class="issues-strip" role="group" aria-label="Sources">
          <For each={(['github', 'gitlab', 'linear'] as const).filter(used)}>
            {(host) => (
              <span class={`issues-strip-one host-${host}`}>
                <span
                  class="issues-dot"
                  classList={{
                    on: host === 'linear' ? Boolean(services()?.linear.hasKey) : Boolean(services()?.[host].signedIn),
                  }}
                  aria-hidden="true"
                />
                <strong>{sourceWords[host]}</strong>
                <span class="soft">
                  {(projects() ?? [])
                    .filter((project) => project.source === host)
                    .map((project) => projectName(project.projectId))
                    .join(', ')}
                </span>
              </span>
            )}
          </For>
          <Show when={!used('linear')}>
            <span class="issues-strip-one host-linear">
              <span class="issues-dot" classList={{ on: Boolean(services()?.linear.hasKey) }} aria-hidden="true" />
              <strong>Linear</strong>
              <span class="soft">
                {services()?.linear.hasKey
                  ? account()?.name
                    ? `as ${account()!.name}`
                    : 'connected'
                  : 'not connected'}
              </span>
              <button
                type="button"
                class="btn tiny"
                classList={{ ghost: Boolean(services()?.linear.hasKey) }}
                aria-expanded={connecting() === 'linear'}
                aria-label={services()?.linear.hasKey ? 'Linear settings' : 'Show how to connect Linear'}
                onClick={() => setConnecting(connecting() === 'linear' ? null : 'linear')}
              >
                {services()?.linear.hasKey ? 'Settings' : 'Connect'}
              </button>
            </span>
          </Show>
          <span class="issues-strip-one host-sentry">
            <span class="issues-dot" classList={{ on: sentryOn() }} aria-hidden="true" />
            <strong>Sentry</strong>
            <span class="soft">{sentryOn() ? sentry.status()?.org : 'not connected'}</span>
            <button
              type="button"
              class="btn tiny"
              classList={{ ghost: sentryOn() }}
              aria-expanded={connecting() === 'sentry'}
              aria-label={sentryOn() ? 'Sentry settings' : 'Show how to connect Sentry'}
              onClick={() => setConnecting(connecting() === 'sentry' ? null : 'sentry')}
            >
              {sentryOn() ? 'Settings' : 'Connect'}
            </button>
          </span>
          <span class="grow" />
          <span class="soft">
            <Show when={syncedAt()} fallback="Reading the issues">
              {(at) => <>Synced {ago(at())}</>}
            </Show>
          </span>
          <SyncNow />
        </div>

        <div class="issues-head">
          <h1 class="issues-title">Issues</h1>
          <span class="issues-sum">
            <Show when={waiting() > 0}>
              <span class="issues-waits">
                {waiting()} {waiting() === 1 ? 'waits' : 'wait'} for you
              </span>{' '}
              ·{' '}
            </Show>
            {totals().all} open · {totals().held} {totals().held === 1 ? 'has' : 'have'} a task
          </span>
          <span class="grow" />
          <Search />
          <label class="issues-agent">
            Source
            <select value={sectionNow()} onChange={(event) => setSection(event.currentTarget.value)}>
              <For each={sources()}>
                {(one) => <option value={one.id}>{one.id === 'all' ? 'Every source' : one.name}</option>}
              </For>
            </select>
          </label>
          <Pickers />
          <ShownAsSwitch value={as()} onChange={setAs} what="issues" />
        </div>
        <Above />
        <Show when={(projects() ?? []).filter((project) => shows(project.projectId) && project.problem).length > 0}>
          <For each={(projects() ?? []).filter((project) => shows(project.projectId) && project.problem)}>
            {(project) => (
              <Show
                when={missingTool(project.problem!)}
                fallback={
                  <p class="banner danger flush">
                    {projectName(project.projectId)}: {project.problem}
                  </p>
                }
              >
                <ToolProblem said={project.problem!} />
              </Show>
            )}
          </For>
        </Show>

        <div class="issues-board" classList={{ folded: freeFolded() }}>
          <Show
            when={!freeFolded()}
            fallback={
              <section class="issues-col folded" aria-label="No task yet, folded">
                <button
                  type="button"
                  class="home-rail"
                  aria-expanded="false"
                  aria-label={`Unfold No task yet: ${free().mine.length + free().rest.length} ${free().mine.length + free().rest.length === 1 ? 'issue' : 'issues'}`}
                  onClick={() => setFreeUnfolded(true)}
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      d="M6 4l4 4-4 4"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.6"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                  <span class="count">{free().mine.length + free().rest.length}</span>
                  <span class="home-rail-name">No task yet</span>
                </button>
              </section>
            }
          >
            <section class="issues-col" aria-labelledby="issues-col-free">
              <div class="issues-col-head">
                <h2 class="issues-col-title" id="issues-col-free">
                  No task yet <span class="count">{free().mine.length + free().rest.length}</span>
                </h2>
                <span class="grow" />
                <StartWith />
              </div>
              <div class="issues-col-body">
                <Show when={free().mine.length > 0}>
                  <h3 class="home-sub">Assigned to you · {free().mine.length}</h3>
                  <For each={allFree() ? free().mine : free().mine.slice(0, AT_FIRST)}>
                    {(entry) => <FreeLine entry={entry} />}
                  </For>
                </Show>
                <Show when={free().rest.length > 0}>
                  <Show when={free().mine.length > 0}>
                    <h3 class="home-sub">Everyone else · {free().rest.length}</h3>
                  </Show>
                  <For
                    each={allFree() ? free().rest : free().rest.slice(0, Math.max(0, AT_FIRST - free().mine.length))}
                  >
                    {(entry) => <FreeLine entry={entry} />}
                  </For>
                </Show>
                <Show when={!allFree() && free().mine.length + free().rest.length > AT_FIRST}>
                  <div class="issues-more">
                    <span class="soft grow">
                      {free().mine.length + free().rest.length - AT_FIRST} more without a task
                    </span>
                    <button type="button" class="btn tiny ghost" onClick={() => setAllFree(true)}>
                      Show all
                    </button>
                  </div>
                </Show>
                <Show when={free().mine.length + free().rest.length === 0}>
                  <p class="home-col-empty">
                    {searching() ? `Nothing here matches “${query().trim()}”.` : 'Every open issue here has a task.'}
                  </p>
                </Show>
                <Show when={shows('sentry') && sentryOn()}>
                  <SentryIssues
                    sentry={sentry}
                    agentId={chosenAgent()}
                    options={choices.choices()}
                    onlyFree
                    query={query()}
                    sort={issueSort()}
                  />
                </Show>
              </div>
            </section>
          </Show>
          <section class="issues-col" aria-labelledby="issues-col-work">
            <div class="issues-col-head">
              <h2 class="issues-col-title" id="issues-col-work">
                In work <span class="count">{inWork().length}</span>
              </h2>
              <span class="grow" />
              <span class="fine">an agent has it</span>
            </div>
            <div class="issues-col-body">
              <For each={inWork()} fallback={<p class="home-col-empty">No issue is in work without a request.</p>}>
                {(entry) => <Card entry={entry} />}
              </For>
              <p class="home-col-note issues-col-foot">
                Starting a task from a Linear issue moves the issue to In progress; merging its request moves it to
                Done.
              </p>
            </div>
          </section>
          <section class="issues-col" aria-labelledby="issues-col-request">
            <div class="issues-col-head">
              <h2 class="issues-col-title" id="issues-col-request">
                Has a request <span class="count">{withRequest().length}</span>
              </h2>
              <span class="grow" />
              <span class="fine">waits to be merged</span>
            </div>
            <div class="issues-col-body">
              <For each={withRequest()} fallback={<p class="home-col-empty">No task of an issue has a request yet.</p>}>
                {(entry) => <Card entry={entry} />}
              </For>
            </div>
          </section>
        </div>
      </div>
    </main>
  );

  return (
    <div class="page-with-side issues-screen">
      <Show when={as() === 'board'} fallback={<ListView />}>
        <BoardView />
      </Show>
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
      <Show when={over()}>
        {(asked) => (
          <>
            <div class="scrim" onClick={() => setOver(null)} />
            <section
              class="ask-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={`Start ${asked().entry.issue.key} over`}
              onKeyDown={(event) => event.key === 'Escape' && (event.stopPropagation(), setOver(null))}
            >
              <h2 class="ask-title">Start {asked().entry.issue.key} over</h2>
              <p class="soft">
                Its task lets go of the issue. What the task did stays where it is: its conversation, its folder and its
                branch. The issue can then get a new task, from scratch.
              </p>
              <label class="ask-check">
                <input
                  type="checkbox"
                  checked={asked().archive}
                  onChange={(event) => setOver({ ...asked(), archive: event.currentTarget.checked })}
                />
                Archive the old task: its agent stops, and it leaves Home
              </label>
              <div class="actions">
                <button
                  type="button"
                  class="btn small primary"
                  ref={(el) => queueMicrotask(() => el.focus())}
                  disabled={starting() !== null || chosenAgent() === '' || asked().entry.projectId() === ''}
                  title="Start a new task on the issue at once, with the agent chosen above"
                  onClick={() => void startOver(true)}
                >
                  Start a new task
                </button>
                <button
                  type="button"
                  class="btn small"
                  title="Only let go: the issue shows no task, and Start makes one when you want it"
                  onClick={() => void startOver(false)}
                >
                  Only let go
                </button>
                <button type="button" class="btn small ghost" onClick={() => setOver(null)}>
                  Cancel
                </button>
              </div>
            </section>
          </>
        )}
      </Show>
      {/* Two panels, each of its own thing: the issue, and the request of the task that works on it. */}
      <PreviewDock previews={previews} />
    </div>
  );
}
