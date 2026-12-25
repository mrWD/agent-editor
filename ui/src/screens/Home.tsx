import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from 'solid-js';
import { createKept, recall, remember } from '../core/kept';
import { kindOf, optionText } from '../components/AgentChoices';
import { askToMove, canMove } from '../core/moving';
import { TASK_DRAFT } from '../components/PreviewApi';
import {
  createPreviews,
  IssueButton,
  issueOpenedId,
  PreviewDock,
  projectIssue,
  RequestButton,
  requestOpenedId,
  taskIssue,
  TaskPreviewButtons,
  taskRequest,
  type Previews,
} from '../components/Previews';
import { ShownAsSwitch } from '../components/ShownAs';
import { go, RACE_VIEW, taskHref } from '../app/router';
import { ago, Chip, clock, money, whenLabel } from '../components/bits';
import {
  COLUMNS,
  foldedColumns,
  inColumn,
  planStep,
  projectsWords,
  startOfDay,
  startOfWeek,
  type Column,
} from '../core/board';
import { core } from '../core/client';
import { getPipeline } from '../core/ci';
import { fixChecksPrompt } from '../core/details';
import { failedNote, setRaceNotice } from '../core/race';
import { byFolder } from '../core/rail';
import { refreshRequests, requests, stageOfTask } from '../core/requests';
import { chooseFolder, shellMark } from '../core/shell';
import type { Stage } from '../core/stages';
import { shownAs } from '../core/views';
import {
  addProject,
  agentOf,
  agentOffers,
  BY_HAND,
  openByHand,
  placesOf,
  type Places,
  answerPermission,
  archiveTask,
  cancelTurn,
  cleanUpTask,
  createTask,
  defaultAgentId,
  finishedSince,
  mergeRequest,
  projectFilter,
  projectName,
  sendPrompt,
  setProjectFilter,
  startRace,
  state,
  tasksNewestFirst,
  type ConfigOption,
  type FeedItem,
  type Finished,
  type Project,
  type Task,
  usageSummary,
} from '../core/store';
import { BringIn } from './BringIn';
import { SetUp } from './SetUp';
import { StartFromPicker, titleOf } from './StartFrom';
import { blockedWhy, startFromOf, type Branch, type OpenRequest, type StartKind } from '../core/startFrom';
import { showMenu } from '../menus/show';
import { listItems } from '../menus/tasks';

/** The open permission question of a task, if it has one. */
function openQuestion(task: Task) {
  for (let i = task.feed.length - 1; i >= 0; i--) {
    const entry = task.feed[i];
    if (entry.kind === 'permission' && !entry.answered) return entry;
  }
  return null;
}

/** One line on where a task stands: the last thing the agent said, or what it is doing. */
function whereItStands(task: Task): string {
  const lastSaid = [...task.feed]
    .reverse()
    .find((entry): entry is Extract<FeedItem, { kind: 'agent' }> => entry.kind === 'agent');
  const when = ago(task.lastAt);
  if (task.info.state === 'running') return `Working. Last sign of life ${when}.`;
  if (lastSaid) {
    const said = lastSaid.text.replace(/\s+/g, ' ').trim();
    return `${when}: ${said.length > 140 ? `${said.slice(0, 139)}…` : said}`;
  }
  return `Nothing said yet. Last change ${when}.`;
}

/** The value of the project picker that means "a folder that is not a project yet". */
const NEW_FOLDER = '__new__';

/**
 * What a measurement in the API view left for the next task: its line, its text, and the task it
 * was measured in. `more` are the other tasks written from the same measurement, one for each
 * thing it found: they wait behind this one. `what` is 'found' for a task that was written from
 * what a check found on a page, where nothing was measured.
 */
type FromMeasure = {
  title: string;
  text: string;
  taskId: string;
  more?: { title: string; text: string }[];
  what?: 'found';
};

function NewTask(): JSX.Element {
  // A task written from a measurement: its numbers come along as the text of the task, under the
  // line it is called by. Picked up once; what the user does with it from here is theirs.
  const waiting = recall<FromMeasure>(TASK_DRAFT);
  if (waiting) remember(TASK_DRAFT, null);
  const [measured, setMeasured] = createSignal<FromMeasure | null>(waiting);
  /** The tasks that wait behind the one in the box. */
  const behind = () => measured()?.more ?? [];
  /** Puts the next of them in the box, with the rest behind it. With none left, the box is empty. */
  const takeNext = () => {
    const [from, [next, ...rest]] = [measured(), behind()];
    setMeasured(from && next ? { ...next, taskId: from.taskId, more: rest } : null);
    setWhat(next?.title ?? '');
  };
  const [what, setWhat] = createSignal(waiting?.title ?? '');
  const [projectId, setProjectId] = createSignal((waiting && state.tasks[waiting.taskId]?.info.projectId) || '');
  const [folder, setFolder] = createSignal('');
  const [agentId, setAgentId] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);

  // What the task starts from: a branch of its own as ever, or the branch of an open request or a
  // branch that is there already, which it then goes on with. Picked again for each project.
  const [kind, setKind] = createSignal<StartKind>('new');
  const [fromRequest, setFromRequest] = createSignal<OpenRequest | null>(null);
  const [fromBranch, setFromBranch] = createSignal<Branch | null>(null);
  const forgetPicked = () => {
    setFromRequest(null);
    setFromBranch(null);
  };
  createEffect(on(projectId, forgetPicked, { defer: true }));

  /** True once "Another folder" was picked by hand, not only offered because there was no project. */
  let folderPicked = false;
  // Fill in the defaults once the core has told us what it has.
  createEffect(() => {
    if (!agentId()) {
      const first = defaultAgentId();
      if (first) setAgentId(first);
    }
    if (!state.ready) return;
    const known = state.projects.some((project) => project.id === projectId());
    // A project added elsewhere (the first run adds one) takes the place of "Another folder" that stood alone.
    const stoodAlone = projectId() === NEW_FOLDER && !folderPicked && state.projects.length > 0;
    if ((!known && projectId() !== NEW_FOLDER) || stoodAlone) {
      setProjectId(projectFilter() ?? state.projects[0]?.id ?? NEW_FOLDER);
    }
  });
  // Picking a project at the top of Home also picks it for the next task.
  createEffect(() => {
    const filtered = projectFilter();
    if (filtered) setProjectId(filtered);
  });

  const chosen = () => state.agents.find((agent) => agent.id === agentId());

  // "No agent": the task is opened to be worked on by hand. Nothing is started and nothing is
  // spent; what is asked instead is where to work.
  const byHand = () => agentId() === BY_HAND;
  /** Where the project's work can be done: its folder, and for a git project a new branch or a working copy it has. */
  const [places, setPlaces] = createSignal<Places | null>(null);
  /** The place picked: "folder", "branch", or the folder of a working copy. */
  const [place, setPlace] = createSignal('folder');
  const [branchName, setBranchName] = createSignal('');
  createEffect(
    on([byHand, projectId], ([wanted, id]) => {
      setPlaces(null);
      setPlace('folder');
      if (!wanted || !id || id === NEW_FOLDER) return;
      placesOf(id)
        // Only if the answer is still about the project on show.
        .then((found) => projectId() === id && setPlaces(found))
        .catch(() => {
          // Without it the folder itself can still be opened.
        });
    }),
  );

  // What each agent offered to set in its last session: its model, how hard it thinks. A task can
  // be given these before its agent starts. What was read last is shown at once and read again.
  const [offers, setOffers] = createKept<Record<string, ConfigOption[]>>('home.offers', {});
  /** What was picked here for the next task, by agent and setting. What is not picked stays as the agent has it. */
  const [picked, setPicked] = createSignal<Record<string, Record<string, string>>>({});
  createEffect(
    on(agentId, (id) => {
      // "No agent" offers nothing to set.
      if (!id || id === BY_HAND) return;
      agentOffers(id)
        .then((found) => setOffers({ ...offers(), [id]: found }))
        .catch(() => {
          // Without them the task starts as the agent has it: nothing is lost but the choice.
        });
    }),
  );
  const offered = () => (racing() || byHand() ? [] : (offers()[agentId()] ?? []));
  const valueOf = (option: ConfigOption) => picked()[agentId()]?.[option.id] ?? option.currentValue;
  /** Every setting on show with the value it shows: the task gets what is seen. */
  const choices = () => Object.fromEntries(offered().map((option) => [option.id, valueOf(option)]));
  /** True for an agent that speaks the protocol, is here, and has offered nothing yet: it has not run a task. */
  const nothingOffered = () =>
    !racing() &&
    chosen()?.available === true &&
    chosen()?.speaks !== 'terminal' &&
    offers()[agentId()] !== undefined &&
    offers()[agentId()]!.length === 0;
  // A race: the same task goes to several agents at once. Offered only when there is more than one to send it to.
  const available = () => state.agents.filter((agent) => agent.available);
  const [racing, setRacing] = createSignal(false);
  const [ticked, setTicked] = createSignal<string[]>([]);
  const racers = () => available().filter((agent) => ticked().includes(agent.id));
  const turnRace = () => {
    // The agent picked for one task is the first one in; the others are ticked by hand, since some cost money.
    if (!racing() && racers().length === 0 && chosen()?.available) setTicked([agentId()]);
    setRacing(!racing());
    setProblem(null);
  };
  const tick = (id: string, on: boolean) => setTicked(on ? [...ticked(), id] : ticked().filter((one) => one !== id));
  const spends = () => (racing() ? racers().some((agent) => agent.spendsTokens) : Boolean(chosen()?.spendsTokens));
  /** Set when the day's budget is spent: what to tell the user before the second press. */
  const [overBudget, setOverBudget] = createSignal<string | null>(null);
  const addingFolder = () => projectId() === NEW_FOLDER;
  /** Whether "start from" is offered: for an agent's task or a race in a project that is there. */
  const startsFromChoice = () => !byHand() && !addingFolder() && projectId() !== '';
  /** What the core is told the task starts from; `null` for a branch of its own. */
  const from = () => (startsFromChoice() ? startFromOf(kind(), fromRequest(), fromBranch()) : null);
  /** Set when the pick cannot be opened for one task: an open task works on it, or a folder has it checked out. */
  const blocked = () =>
    startsFromChoice() && kind() !== 'new'
      ? blockedWhy({ request: fromRequest(), branch: fromBranch() }, racing(), null, titleOf)
      : null;

  // Only the desktop app has a folder dialog. In a browser the path is typed, and typing works in the app too.
  const hasFolderDialog = shellMark() !== null;
  const [choosing, setChoosing] = createSignal(false);
  const choose = async () => {
    if (choosing()) return;
    setChoosing(true);
    try {
      const picked = await chooseFolder();
      // Closing the dialog changes nothing: what was typed stays.
      if (picked) {
        setFolder(picked);
        setProblem(null);
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setChoosing(false);
    }
  };

  const submit = async (event: Event) => {
    event.preventDefault();
    if (busy() || blocked()) return;
    if (startsFromChoice() && kind() !== 'new' && !from()) {
      setProblem(kind() === 'request' ? 'Pick the merge request to start from.' : 'Pick the branch to start from.');
      return;
    }
    if (what().trim() === '' && !byHand() && !from()) {
      setProblem('Describe the task first.');
      return;
    }
    if (addingFolder() && folder().trim() === '') {
      setProblem('Give the folder of the project, for example /Users/you/code/app.');
      return;
    }
    if (byHand()) {
      // No agent, no model, no budget to ask about: the place is opened and that is all.
      setProblem(null);
      setBusy(true);
      try {
        let target = projectId();
        if (addingFolder()) {
          target = (await addProject(folder().trim())).id;
          setProjectId(target);
          setFolder('');
        }
        const where =
          place() === 'folder'
            ? ({ place: 'folder' } as const)
            : place() === 'branch'
              ? ({ place: 'branch', branch: branchName().trim() || undefined } as const)
              : ({ place: 'worktree', path: place() } as const);
        const id = await openByHand(target, what().trim(), where);
        setWhat('');
        setBranchName('');
        go(taskHref(id));
      } catch (error) {
        setProblem(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!racing() && !chosen()?.available) {
      setProblem(chosen()?.note ?? 'Pick an agent that is installed.');
      return;
    }
    if (racing() && (racers().length < 2 || racers().length > 4)) {
      setProblem(racers().length < 2 ? 'Tick at least two agents for a race.' : 'A race takes four agents at most.');
      return;
    }
    setProblem(null);
    setBusy(true);
    try {
      // Once the day's budget is spent, a task that costs money is started only on a second, knowing press.
      if (spends() && overBudget() === null) {
        const usage = await usageSummary().catch(() => null);
        const daily = usage?.budget.daily ?? null;
        if (usage && usage.budget.ask && daily !== null && usage.today >= daily) {
          setOverBudget(
            `You have spent ${money(usage.today, usage.currency)} today; your daily budget is ${money(daily, usage.currency)}.`,
          );
          return;
        }
      }
      setOverBudget(null);
      let target = projectId();
      if (addingFolder()) {
        target = (await addProject(folder().trim())).id;
        setProjectId(target);
        setFolder('');
      }
      const startedFrom = from();
      if (racing()) {
        const started = await startRace(
          target,
          racers().map((agent) => agent.id),
          what().trim(),
          startedFrom,
        );
        const note = failedNote(started);
        setWhat('');
        setKind('new');
        forgetPicked();
        if (started.race) {
          setRaceNotice(started.race.id, note);
          setRacing(false);
          go(taskHref(started.tasks[0]!.id, RACE_VIEW));
        } else {
          // One agent alone is no race: its task is on the lists below, and why the others did not start is said here.
          setProblem(note);
        }
        return;
      }
      // The numbers a measurement left go with the task, under the line it is called by.
      const text = measured() ? `${what().trim()}\n\n${measured()!.text}` : what().trim();
      const id = await createTask(target, agentId(), text, choices(), startedFrom);
      // The next task starts on a branch of its own again, unless the user picks otherwise.
      setKind('new');
      forgetPicked();
      // With more tasks of the same measurement waiting, the next comes into the box and Home
      // stays: the one that was started is on the lists below.
      if (behind().length > 0) {
        takeNext();
        return;
      }
      setMeasured(null);
      setWhat('');
      go(taskHref(id));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="new-task" onSubmit={submit}>
      <label class="title" for="task-what">
        New task
      </label>
      <input
        id="task-what"
        class="field what"
        type="text"
        placeholder={
          byHand()
            ? 'What you are going to do (it can be left empty)'
            : from()
              ? 'Describe what the agent should do, or leave it empty'
              : 'Describe what the agent should do'
        }
        value={what()}
        onInput={(event) => setWhat(event.currentTarget.value)}
      />
      <select
        class="select-button icon-folder"
        aria-label="Project"
        value={projectId()}
        onChange={(event) => {
          folderPicked = event.currentTarget.value === NEW_FOLDER;
          setProjectId(event.currentTarget.value);
        }}
      >
        <For each={state.projects}>{(project) => <option value={project.id}>{project.name}</option>}</For>
        <option value={NEW_FOLDER}>Another folder</option>
      </select>
      <Show when={startsFromChoice()}>
        <select
          class="select-button icon-branch"
          aria-label="Start from"
          title="What the task starts from: a branch of its own, or work that is under way"
          value={kind()}
          onChange={(event) => {
            setKind(event.currentTarget.value as StartKind);
            forgetPicked();
            setProblem(null);
          }}
        >
          <option value="new">New branch</option>
          <option value="request">A merge request</option>
          <option value="branch">A branch</option>
        </select>
      </Show>
      <Show when={addingFolder()}>
        <input
          class="field where"
          type="text"
          aria-label="Folder of the new project"
          placeholder={state.app?.cwd ?? 'Folder of the project'}
          value={folder()}
          onInput={(event) => setFolder(event.currentTarget.value)}
        />
        <Show when={hasFolderDialog}>
          <button type="button" class="btn tall" disabled={choosing()} onClick={() => void choose()}>
            Choose folder
          </button>
        </Show>
      </Show>
      <select
        class="select-button icon-agent"
        aria-label="Agent"
        value={agentId()}
        style={{ display: racing() ? 'none' : undefined }}
        onChange={(event) => setAgentId(event.currentTarget.value)}
      >
        <For each={state.agents}>
          {(agent) => (
            <option value={agent.id} disabled={!agent.available}>
              {agent.name}
              {agent.available ? '' : ' (not installed)'}
              {agent.available && agent.speaks === 'terminal' ? ' (in a terminal)' : ''}
            </option>
          )}
        </For>
        <option value={BY_HAND}>No agent: I work by hand</option>
      </select>
      {/* By hand in a git project there is a choice of where: the folder as it is, a branch of its own, a working copy it has. */}
      <Show when={byHand() && places()?.git}>
        <select
          class="select-button"
          aria-label="Where to work"
          value={place()}
          onChange={(event) => setPlace(event.currentTarget.value)}
        >
          <option value="folder">In the project's folder{places()!.branch ? `, on ${places()!.branch}` : ''}</option>
          <option value="branch">On a new branch, in a working copy of its own</option>
          <For each={places()!.worktrees}>
            {(copy) => (
              <option value={copy.path}>
                In {copy.path}
                {copy.branch ? `, on ${copy.branch}` : ''}
              </option>
            )}
          </For>
        </select>
        <Show when={place() === 'branch'}>
          <input
            class="field where"
            type="text"
            aria-label="Name of the new branch"
            placeholder="Name of the branch (or it is named after the task)"
            value={branchName()}
            onInput={(event) => setBranchName(event.currentTarget.value)}
          />
        </Show>
      </Show>
      <For each={offered()}>
        {(option) => (
          <select
            class={`select-button task-option icon-${kindOf(option)}`}
            aria-label={option.name}
            title={`${option.name}: ${option.description ?? `${option.name} of the new task`}`}
            value={valueOf(option)}
            onChange={(event) =>
              setPicked({
                ...picked(),
                [agentId()]: { ...picked()[agentId()], [option.id]: event.currentTarget.value },
              })
            }
          >
            <For each={option.options}>
              {(one) => (
                <option value={one.value} title={one.description ?? undefined}>
                  {optionText(option, one)}
                </option>
              )}
            </For>
          </select>
        )}
      </For>
      <Show when={available().length > 1 && !byHand()}>
        <button
          type="button"
          class="btn tall race-toggle"
          aria-pressed={racing()}
          title="Send this task to several agents at once, each in its own copy of the code, and pick the best result"
          onClick={turnRace}
        >
          Race
        </button>
        <Show when={racing()}>
          <div class="race-ticks" role="group" aria-label="Agents in the race">
            <For each={available()}>
              {(agent) => (
                <label class="race-tick">
                  <input
                    type="checkbox"
                    checked={ticked().includes(agent.id)}
                    onChange={(event) => tick(agent.id, event.currentTarget.checked)}
                  />
                  <Chip agentId={agent.id} short={agent.short} />
                  {agent.name}
                </label>
              )}
            </For>
          </div>
        </Show>
      </Show>
      <button type="submit" class="btn primary tall" disabled={busy() || blocked() !== null}>
        {byHand()
          ? busy()
            ? 'Opening'
            : 'Open'
          : busy()
            ? 'Starting'
            : overBudget()
              ? 'Start anyway'
              : racing()
                ? 'Start the race'
                : 'Start'}
      </button>
      <Show when={startsFromChoice() && kind() !== 'new'}>
        <StartFromPicker
          kind={kind() as 'request' | 'branch'}
          projectId={projectId()}
          racing={racing()}
          request={fromRequest()}
          branch={fromBranch()}
          onRequest={(request) => {
            setFromRequest(request);
            setProblem(null);
          }}
          onBranch={(branch) => {
            setFromBranch(branch);
            setProblem(null);
          }}
        />
      </Show>
      <Show when={overBudget()}>
        <p class="form-note" role="status">
          {overBudget()} The budget is set under Agents.
        </p>
      </Show>
      <Show when={problem()}>
        <p class="form-error" role="alert">
          {problem()}
        </p>
      </Show>
      <Show when={!problem() && racing()}>
        <p class="form-note">
          Each agent works in its own copy of the code. You compare what they did and pick one result.
          <Show when={spends()}>
            {' '}
            {racers()
              .filter((agent) => agent.spendsTokens)
              .map((agent) => agent.name)
              .join(', ')}{' '}
            {racers().filter((agent) => agent.spendsTokens).length === 1 ? 'spends' : 'spend'} tokens on your account.
          </Show>
        </p>
      </Show>
      <Show when={!problem() && byHand()}>
        <p class="form-note">
          No agent is started and nothing is sent to a model. You get the files, the editor, the terminal and the
          changes of{' '}
          {place() === 'folder'
            ? 'the folder as it is'
            : place() === 'branch'
              ? 'a new working copy on a branch of its own'
              : 'that working copy'}
          , and can hand the task to an agent later.
        </p>
      </Show>
      <Show when={!problem() && !racing() && chosen()?.spendsTokens}>
        <p class="form-note">
          {chosen()!.name} spends tokens on your account. {chosen()!.note}
        </p>
      </Show>
      <Show when={!problem() && nothingOffered()}>
        <p class="form-note">
          What {chosen()!.name} offers to set, such as its model, can be picked here once it has run a task.
        </p>
      </Show>
      <Show when={measured()}>
        {(from) => (
          <section class="new-task-measured" aria-label="What goes with the task">
            <span class="fine grow">
              {from().what === 'found'
                ? 'What was found goes to the agent with the task, under the line above. Every line of it was read off the page.'
                : 'What was measured goes to the agent with the task, under the line above. Every number in it came from the measurement.'}
            </span>
            <button type="button" class="btn tiny ghost" onClick={() => setMeasured(null)}>
              Leave it out
            </button>
            <Show when={behind().length > 0}>
              <p class="new-task-behind" role="status">
                {behind().length === 1 ? '1 more task was' : `${behind().length} more tasks were`} written from the same
                measurement. Starting this one brings up the next:{' '}
                {behind()
                  .map((one) => one.title)
                  .join('; ')}
                .{' '}
                <button type="button" class="btn tiny ghost" onClick={takeNext}>
                  Skip this one
                </button>
              </p>
            </Show>
            <details>
              <summary>Read it</summary>
              <pre
                class="api-body mono"
                tabindex="0"
                aria-label={from().what === 'found' ? 'What was found' : 'What was measured'}
              >
                {from().text}
              </pre>
            </details>
          </section>
        )}
      </Show>
    </form>
  );
}

/** Up to this many projects get a button each in the switch at the head of Home; more go into one list. */
const PROJECT_BUTTONS = 5;

/** Which project's tasks Home shows: all of them, or one project's. A new task goes to the project picked here. */
function ProjectSwitch(): JSX.Element {
  const taskCount = (projectId: string | null) =>
    Object.values(state.tasks).filter((task) => projectId === null || task.info.projectId === projectId).length;
  const option = (project: Project) => (
    <option value={project.id} selected={projectFilter() === project.id}>
      {project.name} ({taskCount(project.id)})
    </option>
  );
  return (
    <Show when={state.projects.length > 1}>
      <div class="switcher home-projects" role="group" aria-label="Show tasks of">
        <button type="button" aria-pressed={projectFilter() === null} onClick={() => setProjectFilter(null)}>
          All <span class="mono">{taskCount(null)}</span>
        </button>
        <Show
          when={state.projects.length <= PROJECT_BUTTONS}
          fallback={
            // Too many projects for a button each: one list, by folder, so the head stays one row.
            <select
              aria-label="One project"
              classList={{ picked: projectFilter() !== null }}
              onChange={(event) => setProjectFilter(event.currentTarget.value || null)}
            >
              <option value="" selected={projectFilter() === null}>
                One project…
              </option>
              <For each={byFolder(state.projects).folders}>
                {(folder) => (
                  <optgroup label={folder.name}>
                    <For each={folder.projects}>{option}</For>
                  </optgroup>
                )}
              </For>
              <For each={byFolder(state.projects).loose}>{option}</For>
            </select>
          }
        >
          <For each={state.projects}>
            {(project) => (
              <button
                type="button"
                aria-pressed={projectFilter() === project.id}
                onClick={() => setProjectFilter(project.id)}
              >
                {project.name} <span class="mono">{taskCount(project.id)}</span>
              </button>
            )}
          </For>
        </Show>
      </div>
    </Show>
  );
}

/** The four columns of the board and groups of the list: their names, and what each says when it is empty. */
const COLUMN_NAMES: Record<Column, { title: string; empty: string; note?: string }> = {
  needs: { title: 'Needs you', empty: 'Nothing waits for you.' },
  working: { title: 'Working', empty: 'No agent is at work.' },
  ready: {
    title: 'Ready to merge',
    empty: 'Nothing is ready yet.',
    note: 'A task comes here once its merge request has passed its checks and nothing stands in its way.',
  },
  merged: {
    title: 'Done today',
    empty: 'Nothing was finished today.',
    note: 'Merged, and not cleaned up yet: the task, its working copy and its branch are still here.',
  },
};

/** What was finished today and earlier this week: tasks archived after the editor merged their request. */
type Done = { today: Finished[]; earlier: Finished[] };

/** Who worked on a task that is finished: the agent's chip and name. */
function AgentOf(props: { agentId: string }): JSX.Element {
  const agent = () => state.agents.find((one) => one.id === props.agentId);
  return (
    <span class="home-who">
      <Chip agentId={props.agentId} short={agent()?.short ?? '··'} flat />
      <span class="home-who-name">{agent()?.name ?? props.agentId}</span>
    </span>
  );
}

/** "Pull request 128 was merged": what was merged, as the conversation of the task says it. */
const mergedWords = (done: Finished) =>
  `${done.request ? done.request.charAt(0).toUpperCase() + done.request.slice(1) : 'Its request'} was merged, and the task archived.`;

/** "PR #128" for "pull request 128", "MR !48" for "merge request 48". */
const requestShortOf = (request: string) => {
  const number = /\d+/.exec(request)?.[0] ?? '';
  return request.startsWith('merge') ? `MR !${number}` : `PR #${number}`;
};

/** When a finished task was merged: at a time today, on a day before. */
const mergedWhen = (done: Finished) =>
  done.mergedAt >= startOfDay(Date.now()) ? `Merged at ${clock(done.mergedAt)}` : `Merged ${whenLabel(done.mergedAt)}`;

/** A task that is finished, on the board: when it was merged, its name, where it was, its issue. It opens no more. */
function FinishedCard(props: { done: Finished; previews: Previews }): JSX.Element {
  return (
    <article class="home-task home-card finished" aria-label={props.done.title}>
      <div class="home-card-top">
        <StatusTag status={{ words: mergedWhen(props.done), tone: 'quiet', mark: 'square' }} />
      </div>
      <span class="home-task-name">{props.done.title}</span>
      <div class="home-card-meta">
        <span>{projectName(props.done.projectId)}</span>
        <span aria-hidden="true">·</span>
        <AgentOf agentId={props.done.agentId} />
      </div>
      <Show when={props.done.issue}>
        {(issue) => (
          <div class="home-links">
            <IssueButton
              previews={props.previews}
              id={issueOpenedId(props.done.projectId, issue())}
              open={() => projectIssue(props.done.projectId, issue())}
              issueKey={issue().key}
              host={issue().source}
            />
          </div>
        )}
      </Show>
      <p class="home-where">{mergedWords(props.done)}</p>
    </article>
  );
}

/** A task that is finished, in the list. */
function FinishedRow(props: { done: Finished; previews: Previews }): JSX.Element {
  return (
    <li class="home-task home-row finished">
      <StatusTag status={{ words: mergedWhen(props.done), tone: 'quiet', mark: 'square' }} />
      <span class="home-row-name">
        <span class="home-task-name" title={props.done.title}>
          {props.done.title}
        </span>
        <span class="home-row-sub">{mergedWords(props.done)}</span>
      </span>
      <span class="home-where" title={mergedWords(props.done)}>
        {mergedWords(props.done)}
      </span>
      <span class="home-row-project">{projectName(props.done.projectId)}</span>
      <AgentOf agentId={props.done.agentId} />
      <Show
        when={props.done.issue}
        fallback={
          <span class="home-none">
            —<span class="sr-only">no issue</span>
          </span>
        }
      >
        {(issue) => (
          <span class="home-row-link">
            <IssueButton
              previews={props.previews}
              id={issueOpenedId(props.done.projectId, issue())}
              open={() => projectIssue(props.done.projectId, issue())}
              issueKey={issue().key}
              host={issue().source}
            />
          </span>
        )}
      </Show>
      <span class="home-none mono">{requestShortOf(props.done.request)}</span>
      <span class="home-age">{clock(props.done.mergedAt)}</span>
      <span class="home-row-do" />
    </li>
  );
}

/** What was finished, under the tasks that are merged and not cleaned up: today's, and the rest of the week behind a press. */
function FinishedOf(props: { done: Done; previews: Previews; list?: boolean }): JSX.Element {
  const [earlier, setEarlier] = createSignal(false);
  const shown = () => (earlier() ? [...props.done.today, ...props.done.earlier] : props.done.today);
  return (
    <>
      <Show when={shown().length > 0}>
        <Show
          when={props.list}
          fallback={<For each={shown()}>{(done) => <FinishedCard done={done} previews={props.previews} />}</For>}
        >
          <ul class="home-rows">
            <For each={shown()}>{(done) => <FinishedRow done={done} previews={props.previews} />}</For>
          </ul>
        </Show>
      </Show>
      <Show when={props.done.earlier.length > 0}>
        <button
          type="button"
          class="btn tiny ghost home-earlier"
          aria-expanded={earlier()}
          onClick={() => setEarlier(!earlier())}
        >
          {earlier() ? 'Today only' : `Earlier this week: ${props.done.earlier.length} more`}
        </button>
      </Show>
    </>
  );
}

/** The groups inside the column "Working": what others are at, and what the user works on alone. */
const AFTER_WORKING: Partial<Record<Stage, string>> = { checks: 'Waits for others', hand: 'By hand' };

/** How a task stands, in a word or three, with the tone it is drawn in. */
type Status = {
  words: string;
  tone: 'accent' | 'red' | 'blue' | 'green' | 'quiet';
  mark: 'dot' | 'ring' | 'cross' | 'check' | 'square' | 'pencil';
};

/** A bar of how far something is: the parts in their tones, and what it says in words. */
type Bar = { label: string; parts: { tone: 'green' | 'red' | 'blue' | 'blue-soft' | 'empty'; size: number }[] };

/** What a card or a row says of one task: how it stands, the line on where it stands, and the bar under it. */
type Facts = { stage: Stage; status: Status; where: string; bar: Bar | null; barWords: string | null };

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The bar of the checks of a request: passed, failed and still running, in that order. */
function checksBar(checks: { passed: number; failed: number; pending: number }): Bar | null {
  const total = checks.passed + checks.failed + checks.pending;
  if (total === 0) return null;
  return {
    label: `${checks.passed} passed, ${checks.failed} failed, ${checks.pending} running`,
    parts: [
      { tone: 'green', size: checks.passed },
      { tone: 'red', size: checks.failed },
      { tone: 'empty', size: checks.pending },
    ],
  };
}

/** The plan an agent made for the turn it is in, if it made one since the user last wrote. */
function planOfTurn(task: Task) {
  for (let i = task.feed.length - 1; i >= 0; i--) {
    const entry = task.feed[i]!;
    if (entry.kind === 'plan') return planStep(entry.entries);
    if (entry.kind === 'user') return null;
  }
  return null;
}

function factsOf(task: Task): Facts {
  const stage = stageOfTask(task);
  const known = requests[task.info.id]?.request;
  const number = known?.number;
  switch (stage) {
    case 'needs': {
      const question = openQuestion(task);
      if (task.info.state === 'waiting_permission' || !known) {
        return {
          stage,
          status: { words: 'Asks you', tone: 'accent', mark: 'dot' },
          where: `${agentOf(task)?.name ?? 'The agent'} asks before it acts: ${question?.title ?? 'it waits for an answer.'}`,
          bar: null,
          barWords: null,
        };
      }
      if (known.checks.state === 'waiting') {
        return {
          stage,
          status: { words: 'Jobs wait for you', tone: 'accent', mark: 'ring' },
          where: `Request ${number}: some jobs of its pipeline wait for someone to start or approve them.`,
          bar: checksBar(known.checks),
          barWords: null,
        };
      }
      const total = known.checks.passed + known.checks.failed + known.checks.pending;
      return {
        stage,
        status: { words: 'Checks failed', tone: 'red', mark: 'cross' },
        where: `Request ${number}: ${known.checks.failed} failed`,
        bar: checksBar(known.checks),
        barWords: total > 0 ? `${known.checks.passed} of ${plural(total, 'check', 'checks')} passed` : null,
      };
    }
    case 'turn':
      return {
        stage,
        status: { words: 'Your turn', tone: 'accent', mark: 'ring' },
        where: whereItStands(task),
        bar: null,
        barWords: null,
      };
    case 'running': {
      const step = planOfTurn(task);
      return {
        stage,
        status: { words: 'Working', tone: 'blue', mark: 'dot' },
        where: whereItStands(task),
        bar: step
          ? {
              label: `Step ${step.at} of ${step.of}`,
              parts: Array.from({ length: step.of }, (_, at) => ({
                tone: at < step.done ? 'blue' : at === step.at - 1 ? 'blue-soft' : 'empty',
                size: 1,
              })),
            }
          : null,
        barWords: step ? `Step ${step.at} of ${step.of}: ${step.now}` : null,
      };
    }
    case 'checks': {
      const checks = known?.checks;
      return {
        stage,
        status: { words: 'Checks running', tone: 'quiet', mark: 'ring' },
        where: checks ? `${checks.passed} of ${checks.passed + checks.pending + checks.failed} checks done.` : '',
        bar: checks ? checksBar(checks) : null,
        barWords: null,
      };
    }
    case 'hand':
      return {
        stage,
        status: { words: 'By hand', tone: 'quiet', mark: 'pencil' },
        where: `${task.info.branch ? `On ${task.info.branch}, in` : 'In'} ${task.info.cwd}. Last change ${ago(task.lastAt)}.`,
        bar: null,
        barWords: null,
      };
    case 'ready':
      return {
        stage,
        status: { words: 'Nothing in its way', tone: 'green', mark: 'check' },
        where: `Request ${number} is open and nothing stands in its way.`,
        bar: null,
        barWords: known && known.checks.passed > 0 ? `${plural(known.checks.passed, 'check', 'checks')} passed` : null,
      };
    case 'merged':
      return {
        stage,
        status: { words: 'Merged', tone: 'quiet', mark: 'square' },
        where: `Request ${number} is merged.`,
        bar: null,
        barWords: null,
      };
  }
}

/** The small mark before the words of a status. */
function StatusMark(props: { mark: Status['mark'] }): JSX.Element {
  return (
    <svg class="home-status-mark" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      {props.mark === 'dot' && <circle cx="5" cy="5" r="3.5" fill="currentColor" />}
      {props.mark === 'ring' && <circle cx="5" cy="5" r="3.6" fill="none" stroke="currentColor" stroke-width="1.5" />}
      {props.mark === 'cross' && (
        <path d="M2 2l6 6M8 2L2 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      )}
      {props.mark === 'check' && (
        <path
          d="M1.5 5.5l2.3 2.3L8.5 2.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      )}
      {props.mark === 'square' && (
        <rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4" />
      )}
      {props.mark === 'pencil' && (
        <path d="M1.5 8.5l.5-2 4.5-4.5 1.5 1.5L3.5 8z" fill="none" stroke="currentColor" stroke-width="1.2" />
      )}
    </svg>
  );
}

function StatusTag(props: { status: Status }): JSX.Element {
  return (
    <span class={`home-status tone-${props.status.tone}`}>
      <StatusMark mark={props.status.mark} />
      <span class="home-status-words">{props.status.words}</span>
    </span>
  );
}

function BarOf(props: { bar: Bar }): JSX.Element {
  return (
    <div class="home-bar" role="img" aria-label={props.bar.label}>
      <For each={props.bar.parts.filter((part) => part.size > 0)}>
        {(part) => <span class={`home-bar-part part-${part.tone}`} style={{ flex: `${part.size} 1 0` }} />}
      </For>
    </div>
  );
}

/** What can be done with a task from Home: what its stage asks for. The task itself opens by its name. */
type Doings = {
  finish: (task: Task) => void;
  cleanUp: (task: Task) => void;
  fix: (task: Task) => void;
  busy: () => string | null;
};

function TaskActions(props: { task: Task; facts: Facts; does: Doings; compact?: boolean }): JSX.Element {
  const id = () => props.task.info.id;
  const question = () => openQuestion(props.task);
  const open = (
    <a class="btn small ghost" href={taskHref(props.task.info.id)}>
      Open
    </a>
  );
  return (
    <Switch fallback={open}>
      <Match when={props.facts.stage === 'needs' && question()}>
        {(asked) => (
          <>
            {/* In a row there is room for the first answer and the one that refuses; the task has them all. */}
            <For
              each={
                props.compact
                  ? asked()
                      .options.filter((option, at) => at === 0 || option.kind.startsWith('reject'))
                      .slice(0, 2)
                  : asked().options
              }
            >
              {(option, index) => (
                <button
                  type="button"
                  class="btn small"
                  classList={{ primary: index() === 0 && option.kind.startsWith('allow') }}
                  onClick={() => answerPermission(id(), asked().requestId, option.optionId)}
                >
                  {option.name}
                </button>
              )}
            </For>
            <Show when={!props.compact}>{open}</Show>
          </>
        )}
      </Match>
      <Match when={props.facts.status.words === 'Checks failed'}>
        <button
          type="button"
          class="btn small primary"
          disabled={props.does.busy() !== null}
          title="Tell the agent which jobs failed and ask it to fix them and push"
          onClick={() => props.does.fix(props.task)}
        >
          {props.does.busy() === `fix:${id()}` ? 'Asking' : 'Ask agent to fix'}
        </button>
        <Show when={!props.compact}>{open}</Show>
      </Match>
      <Match when={props.facts.stage === 'turn'}>
        <a class="btn small primary" href={taskHref(props.task.info.id)}>
          Reply
        </a>
        <Show when={canMove(id())}>
          <button
            type="button"
            class="btn small ghost"
            title="Move this task to another project's folder"
            onClick={() => askToMove(id())}
          >
            Move…
          </button>
        </Show>
        <button type="button" class="btn small ghost" onClick={() => archiveTask(id())}>
          Archive
        </button>
      </Match>
      <Match when={props.facts.stage === 'running'}>
        <button type="button" class="btn small" onClick={() => cancelTurn(id())}>
          Stop this turn
        </button>
        <Show when={!props.compact}>{open}</Show>
      </Match>
      <Match when={props.facts.stage === 'hand'}>
        <Show when={canMove(id())}>
          <button
            type="button"
            class="btn small ghost"
            title="Move this task to another project's folder"
            onClick={() => askToMove(id())}
          >
            Move…
          </button>
        </Show>
        <button type="button" class="btn small ghost" onClick={() => archiveTask(id())}>
          Archive
        </button>
        <Show when={!props.compact}>{open}</Show>
      </Match>
      <Match when={props.facts.stage === 'ready'}>
        <button
          type="button"
          class="btn small"
          classList={{ primary: !props.compact }}
          disabled={props.does.busy() !== null}
          onClick={() => props.does.finish(props.task)}
        >
          {props.does.busy() === `finish:${id()}` ? 'Finishing' : 'Merge and finish'}
        </button>
        <Show when={!props.compact}>{open}</Show>
      </Match>
      <Match when={props.facts.stage === 'merged'}>
        <button
          type="button"
          class="btn small"
          disabled={props.does.busy() !== null}
          onClick={() => props.does.cleanUp(props.task)}
        >
          {props.does.busy() === `clean:${id()}` ? 'Cleaning up' : 'Clean up'}
        </button>
        <Show when={!props.compact}>{open}</Show>
      </Match>
    </Switch>
  );
}

/** Who works on a task: the agent's chip and name; for an entrant of a race, a link to the race in place of the name. */
function Who(props: { task: Task }): JSX.Element {
  const agent = () => agentOf(props.task);
  const name = () => agent()?.name ?? props.task.info.agentId;
  return (
    <span class="home-who">
      <Chip agentId={props.task.info.agentId} short={agent()?.short ?? '··'} flat />
      <Show when={props.task.info.race} fallback={<span class="home-who-name">{name()}</span>}>
        <a
          class="tag race-tag"
          href={taskHref(props.task.info.id, RACE_VIEW)}
          title="One of several agents racing on the same task. Opens the results side by side."
        >
          Race · {name()}
        </a>
      </Show>
    </span>
  );
}

/** One task on the board: how it stands, its name, where it is from, its issue and request, where it stands, what to do. */
function TaskCard(props: { task: Task; previews: Previews; does: Doings }): JSX.Element {
  const facts = createMemo(() => factsOf(props.task));
  const hasLinks = () => Boolean(props.task.info.issue || requests[props.task.info.id]);
  return (
    <article
      class={`home-task home-card tone-${facts().status.tone}`}
      data-menu-task={props.task.info.id}
      data-stage={facts().stage}
      aria-label={props.task.info.title}
    >
      <div class="home-card-top">
        <StatusTag status={facts().status} />
        <span class="grow" />
        <span class="home-age">{ago(props.task.lastAt)}</span>
      </div>
      <a class="home-task-name" href={taskHref(props.task.info.id)}>
        {props.task.info.title}
      </a>
      <div class="home-card-meta">
        <span>{projectName(props.task.info.projectId)}</span>
        <span aria-hidden="true">·</span>
        <Who task={props.task} />
      </div>
      <Show when={hasLinks()}>
        <div class="home-links">
          <TaskPreviewButtons previews={props.previews} task={props.task} />
        </div>
      </Show>
      <Show when={facts().where}>
        <p class="home-where">{facts().where}</p>
      </Show>
      <Show when={facts().bar}>
        {(bar) => (
          <div class="home-progress">
            <BarOf bar={bar()} />
            <Show when={facts().barWords}>
              <span class="home-bar-words">{facts().barWords}</span>
            </Show>
          </div>
        )}
      </Show>
      <Show when={!facts().bar && facts().barWords}>
        <span class="home-bar-words">{facts().barWords}</span>
      </Show>
      <div class="home-card-do">
        <TaskActions task={props.task} facts={facts()} does={props.does} />
      </div>
    </article>
  );
}

/** One task in the list: the same as its card, on one row. */
function TaskRow(props: { task: Task; previews: Previews; does: Doings }): JSX.Element {
  const facts = createMemo(() => factsOf(props.task));
  const request = () => requests[props.task.info.id]?.request;
  const previewsOf = (what: 'issue' | 'request') => (
    <Show
      when={what === 'issue' ? props.task.info.issue : request()}
      fallback={
        <span class="home-none">
          —<span class="sr-only">{what === 'issue' ? 'no issue' : 'no merge request'}</span>
        </span>
      }
    >
      <span class="home-row-link">
        <Show when={what === 'issue' && props.task.info.issue}>
          {(issue) => (
            <IssueButton
              previews={props.previews}
              id={issueOpenedId(props.task.info.projectId, issue())}
              open={() => taskIssue(props.task, issue())}
              issueKey={issue().key}
              host={issue().source}
            />
          )}
        </Show>
        <Show when={what === 'request' && request()}>
          {(known) => (
            <RequestButton
              previews={props.previews}
              id={requestOpenedId(props.task.info.id)}
              open={() => taskRequest(props.task)}
              request={known()}
            />
          )}
        </Show>
      </span>
    </Show>
  );
  return (
    <li
      class={`home-task home-row tone-${facts().status.tone}`}
      data-menu-task={props.task.info.id}
      data-stage={facts().stage}
    >
      <StatusTag status={facts().status} />
      <span class="home-row-name">
        <a class="home-task-name" href={taskHref(props.task.info.id)} title={props.task.info.title}>
          {props.task.info.title}
        </a>
        <span class="home-row-sub">{facts().barWords ?? facts().where}</span>
      </span>
      <span class="home-where" title={facts().where}>
        {facts().where}
      </span>
      <span class="home-row-project">{projectName(props.task.info.projectId)}</span>
      <Who task={props.task} />
      {previewsOf('issue')}
      {previewsOf('request')}
      <span class="home-age">{ago(props.task.lastAt)}</span>
      <span class="home-row-do">
        <TaskActions task={props.task} facts={facts()} does={props.does} compact />
      </span>
    </li>
  );
}

/** What stands at the right of a column's name: the one press for every task in it, where there are several. */
function ColumnHead(props: {
  column: Column;
  tasks: Task[];
  does: Doings;
  all: (column: Column) => void;
}): JSX.Element {
  return (
    <Switch>
      <Match when={props.column === 'ready' && props.tasks.length > 1}>
        <button
          type="button"
          class="btn tiny primary"
          disabled={props.does.busy() !== null}
          onClick={() => props.all('ready')}
        >
          {props.does.busy() === 'finish' ? 'Finishing' : `Merge and finish all ${props.tasks.length}`}
        </button>
      </Match>
      <Match when={props.column === 'merged' && props.tasks.length > 1}>
        <button
          type="button"
          class="btn tiny"
          disabled={props.does.busy() !== null}
          onClick={() => props.all('merged')}
        >
          {props.does.busy() === 'clean' ? 'Cleaning up' : `Clean up all ${props.tasks.length}`}
        </button>
      </Match>
    </Switch>
  );
}

/** The mark before the name of a column: the same marks as the statuses in it. */
function ColumnMark(props: { column: Column }): JSX.Element {
  const marks: Record<Column, Status['mark']> = { needs: 'dot', working: 'dot', ready: 'check', merged: 'square' };
  return (
    <span class={`home-col-mark col-${props.column}`}>
      <StatusMark mark={marks[props.column]} />
    </span>
  );
}

type Grouped = Record<Column, Task[]>;

/** The tasks of a column as they stand under its name, with a heading over the work of others and the work by hand. */
function Runs(props: { tasks: Task[]; item: (task: Task) => JSX.Element; list?: boolean }): JSX.Element {
  /** The runs of tasks of one group, in order: the first has no heading. */
  const runs = createMemo(() => {
    const found: { title: string | null; tasks: Task[] }[] = [];
    for (const task of props.tasks) {
      const title = AFTER_WORKING[stageOfTask(task)] ?? null;
      const last = found[found.length - 1];
      if (last && last.title === title) last.tasks.push(task);
      else found.push({ title, tasks: [task] });
    }
    return found;
  });
  return (
    <For each={runs()}>
      {(run) => (
        <>
          <Show when={run.title}>
            <h3 class="home-sub">{run.title}</h3>
          </Show>
          <Show when={props.list} fallback={<For each={run.tasks}>{props.item}</For>}>
            <ul class="home-rows">
              <For each={run.tasks}>{props.item}</For>
            </ul>
          </Show>
        </>
      )}
    </For>
  );
}

/** Home as a board: a column for each of the four, the emptier ones folded to a rail where room is short. */
function Board(props: {
  grouped: Grouped;
  done: Done;
  previews: Previews;
  does: Doings;
  all: (column: Column) => void;
}): JSX.Element {
  /** How many a column counts: for "Done today", what was finished today besides what waits to be cleaned up. */
  const countOf = (column: Column) =>
    props.grouped[column].length + (column === 'merged' ? props.done.today.length : 0);
  const [width, setWidth] = createSignal(Infinity);
  /** The columns the user unfolded, the latest first: they stay open before any other. */
  const [pinned, setPinned] = createSignal<string[]>([]);
  let board: HTMLDivElement | undefined;
  onMount(() => {
    // The columns are folded one frame later: folding them changes the height of the board being
    // watched, and a change to it in the same turn makes browsers report a loop.
    let waiting = 0;
    const watch = new ResizeObserver(() => {
      cancelAnimationFrame(waiting);
      waiting = requestAnimationFrame(() => setWidth(board!.clientWidth));
    });
    watch.observe(board!);
    onCleanup(() => {
      cancelAnimationFrame(waiting);
      watch.disconnect();
    });
  });
  const counted = () => COLUMNS.map((id) => ({ id, count: countOf(id) }));
  const folded = createMemo(() => foldedColumns(width(), counted(), pinned()));
  // Once every column has its room again, what the user unfolded is forgotten: the next squeeze starts anew.
  createEffect(() => {
    if (pinned().length > 0 && foldedColumns(width(), counted()).length === 0) setPinned([]);
  });
  return (
    <div class="home-board" ref={board}>
      <For each={COLUMNS}>
        {(column) => (
          <Show
            when={!folded().includes(column)}
            fallback={
              <section class="home-col folded" aria-label={`${COLUMN_NAMES[column].title}, folded`}>
                <button
                  type="button"
                  class="home-rail"
                  aria-expanded="false"
                  aria-label={`Unfold ${COLUMN_NAMES[column].title}: ${plural(countOf(column), 'task', 'tasks')}`}
                  onClick={() => setPinned([column, ...pinned().filter((one) => one !== column)])}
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
                  <ColumnMark column={column} />
                  <span class="count">{countOf(column)}</span>
                  <span class="home-rail-name">{COLUMN_NAMES[column].title}</span>
                </button>
              </section>
            }
          >
            <section class={`home-col col-${column}`} aria-labelledby={`home-col-${column}`}>
              <div class="home-col-head">
                <ColumnMark column={column} />
                <h2 class="home-col-title" id={`home-col-${column}`}>
                  {COLUMN_NAMES[column].title} <span class="count">{countOf(column)}</span>
                </h2>
                <span class="grow" />
                <ColumnHead column={column} tasks={props.grouped[column]} does={props.does} all={props.all} />
              </div>
              <div class="home-col-body">
                <Show when={countOf(column) > 0} fallback={<p class="home-col-empty">{COLUMN_NAMES[column].empty}</p>}>
                  <Runs
                    tasks={props.grouped[column]}
                    item={(task) => <TaskCard task={task} previews={props.previews} does={props.does} />}
                  />
                </Show>
                <Show when={column === 'merged'}>
                  <FinishedOf done={props.done} previews={props.previews} />
                </Show>
                <Show when={COLUMN_NAMES[column].note && (column !== 'merged' || props.grouped.merged.length > 0)}>
                  <p class="home-col-note">{COLUMN_NAMES[column].note}</p>
                </Show>
              </div>
            </section>
          </Show>
        )}
      </For>
    </div>
  );
}

/** Home as a list: the same four, one under another, a row for each task. Empty ones are left out. */
function List(props: {
  grouped: Grouped;
  done: Done;
  previews: Previews;
  does: Doings;
  all: (column: Column) => void;
}): JSX.Element {
  const countOf = (column: Column) =>
    props.grouped[column].length + (column === 'merged' ? props.done.today.length : 0);
  /** A group with nothing in it is left out; "Done today" stays while the week has something finished. */
  const shown = (column: Column) => countOf(column) > 0 || (column === 'merged' && props.done.earlier.length > 0);
  return (
    <div class="home-list">
      <div class="home-row home-list-head" aria-hidden="true">
        <span />
        <span>Task</span>
        <span class="home-where">Where it stands</span>
        <span class="home-row-project">Project</span>
        <span class="home-who">Agent</span>
        <span>Issue</span>
        <span>MR</span>
        <span class="home-age" />
        <span />
      </div>
      <For each={COLUMNS.filter(shown)}>
        {(column) => (
          <section class={`home-group col-${column}`} aria-labelledby={`home-group-${column}`}>
            <div class="home-col-head">
              <ColumnMark column={column} />
              <h2 class="home-col-title" id={`home-group-${column}`}>
                {COLUMN_NAMES[column].title} <span class="count">{countOf(column)}</span>
              </h2>
              <Show when={COLUMN_NAMES[column].note && (column !== 'merged' || props.grouped.merged.length > 0)}>
                <span class="home-col-note">{COLUMN_NAMES[column].note}</span>
              </Show>
              <span class="grow" />
              <ColumnHead column={column} tasks={props.grouped[column]} does={props.does} all={props.all} />
            </div>
            <Runs
              list
              tasks={props.grouped[column]}
              item={(task) => <TaskRow task={task} previews={props.previews} does={props.does} />}
            />
            <Show when={column === 'merged'}>
              <FinishedOf list done={props.done} previews={props.previews} />
            </Show>
          </section>
        )}
      </For>
    </div>
  );
}

/** The first screen: every task of every project, by what it needs from you, as a board or as a list. */
export function Home(): JSX.Element {
  const [as, setAs] = shownAs('home');
  const previews = createPreviews();
  const tasks = createMemo(() =>
    tasksNewestFirst().filter((task) => projectFilter() === null || task.info.projectId === projectFilter()),
  );
  const grouped = createMemo<Grouped>(() => ({
    needs: inColumn('needs', tasks(), stageOfTask),
    working: inColumn('working', tasks(), stageOfTask),
    ready: inColumn('ready', tasks(), stageOfTask),
    merged: inColumn('merged', tasks(), stageOfTask),
  }));
  const projects = createMemo(() => [...new Set(tasks().map((task) => task.info.projectId))].map(projectName));
  /** What was finished this week, read from the core when Home opens and whenever a task is archived. */
  const [finished, setFinished] = createKept<Finished[]>('home.finished', []);
  const readFinished = () =>
    finishedSince(startOfWeek(Date.now()))
      .then(setFinished)
      .catch(() => {
        // Without it "Done today" shows what waits to be cleaned up, as before.
      });
  onMount(() => {
    void readFinished();
    const stop = core.onEvent((event) => {
      if (event.event === 'task.archived') void readFinished();
    });
    onCleanup(stop);
  });
  const done = createMemo<Done>(() => {
    const today = startOfDay(Date.now());
    const shown = finished().filter((one) => projectFilter() === null || one.projectId === projectFilter());
    return {
      today: shown.filter((one) => one.archivedAt >= today),
      earlier: shown.filter((one) => one.archivedAt < today),
    };
  });
  /** Whether there is anything for the board or the list to show: an open task, or one finished this week. */
  const anything = () => tasks().length > 0 || done().today.length > 0 || done().earlier.length > 0;

  const [bulk, setBulk] = createSignal<string | null>(null);
  const [bulkProblem, setBulkProblem] = createSignal<string | null>(null);
  /** Does one thing to several tasks, one after another, and says which of them it could not do. */
  const forAll = async (name: string, list: Task[], work: (task: Task) => Promise<unknown>) => {
    if (bulk()) return;
    setBulk(name);
    setBulkProblem(null);
    const failed: string[] = [];
    for (const task of list) {
      try {
        await work(task);
      } catch (error) {
        failed.push(`${task.info.title}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failed.length > 0) setBulkProblem(failed.join(' '));
    setBulk(null);
    void refreshRequests();
  };
  const finish = (task: Task) => mergeRequest(task.info.id, { squash: true, deleteBranch: true, archive: true });
  /** Tells the agent which jobs of its request's pipeline failed, read from the host, and asks it to fix them. */
  const fix = async (task: Task) => {
    const url = requests[task.info.id]?.request.url ?? '';
    const gitlab = url.includes('/merge_requests/');
    const word = gitlab ? 'merge request' : 'pull request';
    let host = gitlab ? 'GitLab' : url.includes('/pull-requests/') ? 'Bitbucket' : 'GitHub';
    let failed: { name: string; stage: string; url: string }[] = [];
    try {
      const ci = await getPipeline(task.info.id);
      host = ci.host || host;
      failed = (ci.pipeline?.runs ?? [])
        .flatMap((run) => run.jobs)
        .filter((job) => job.state === 'failed' && !job.allowedToFail)
        .map((job) => ({ name: job.name, stage: job.stage, url: job.url }));
    } catch {
      // Without the pipeline the agent is told that the checks failed, and finds out which itself.
    }
    await sendPrompt(task.info.id, fixChecksPrompt(failed, word, host));
  };
  const does: Doings = {
    finish: (task) => void forAll(`finish:${task.info.id}`, [task], finish),
    cleanUp: (task) => void forAll(`clean:${task.info.id}`, [task], (one) => cleanUpTask(one.info.id)),
    fix: (task) => void forAll(`fix:${task.info.id}`, [task], fix),
    busy: bulk,
  };
  const all = (column: Column) =>
    column === 'ready'
      ? void forAll('finish', grouped().ready, finish)
      : void forAll('clean', grouped().merged, (task) => cleanUpTask(task.info.id));

  const [setUpOpen, setSetUpOpen] = createSignal(false);
  const [bringInOpen, setBringInOpen] = createSignal(false);

  /** What a right click on a task offers: what the buttons of its stage do, for that one task. */
  const onMenu = (event: MouseEvent) => {
    const { items, label } = listItems(event.target, {
      task: {
        finish: (task) => forAll('finish', [task], finish),
        cleanUp: (id) =>
          forAll(
            'clean',
            tasks().filter((task) => task.info.id === id),
            (task) => cleanUpTask(task.info.id),
          ),
      },
    });
    if (items.length > 0) showMenu(event, items, label);
  };

  return (
    <div class="page-with-side home-screen">
      <main class="page home" onContextMenu={onMenu}>
        <div class="home-inner">
          <div class="home-top">
            <h1 class="home-title">Tasks</h1>
            <span class="home-count">
              <Show when={tasks().length > 0} fallback={anything() ? 'None open' : 'None yet'}>
                {tasks().length} in {projectsWords(projects())}
              </Show>
            </span>
            <ProjectSwitch />
            <span class="grow" />
            <button
              type="button"
              class="btn small ghost"
              aria-expanded={setUpOpen()}
              title="Claude or Codex connects your projects, where their code lives, and Linear or Jira"
              onClick={() => setSetUpOpen(!setUpOpen())}
            >
              <span>
                Set up<span class="home-wide"> with an agent</span>
              </span>
            </button>
            <button
              type="button"
              class="btn small ghost"
              aria-expanded={bringInOpen()}
              title="Go on here with what you began in Claude Code, Codex or Gemini CLI: its words, its tool calls, its folder"
              onClick={() => setBringInOpen(!bringInOpen())}
            >
              <span>
                Bring in<span class="home-wide"> a conversation</span>
              </span>
            </button>
            <ShownAsSwitch value={as()} onChange={setAs} what="tasks" />
          </div>

          <Show when={setUpOpen()}>
            <SetUp onClose={() => setSetUpOpen(false)} />
          </Show>
          <Show when={bringInOpen()}>
            <BringIn onClose={() => setBringInOpen(false)} />
          </Show>

          <NewTask />

          <Show when={bulkProblem()}>
            <p class="banner danger flush" role="alert">
              <span class="grow">{bulkProblem()}</span>
              <button type="button" class="btn tiny" onClick={() => setBulkProblem(null)}>
                Dismiss
              </button>
            </p>
          </Show>

          <Show
            when={anything()}
            fallback={
              <p class="home-empty">
                No tasks yet. Describe one above and press Start. The practice agent is free and calls no model.
              </p>
            }
          >
            <Show
              when={as() === 'board'}
              fallback={<List grouped={grouped()} done={done()} previews={previews} does={does} all={all} />}
            >
              <Board grouped={grouped()} done={done()} previews={previews} does={does} all={all} />
            </Show>
          </Show>
        </div>
      </main>
      <PreviewDock previews={previews} />
    </div>
  );
}
