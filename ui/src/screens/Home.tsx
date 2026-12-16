import { createEffect, createMemo, createSignal, For, on, Show, type JSX } from 'solid-js';
import { createKept, recall, remember } from '../core/kept';
import { kindOf } from '../components/AgentChoices';
import { TASK_DRAFT } from '../components/PreviewApi';
import { go, RACE_VIEW, taskHref } from '../app/router';
import { ago, Chip, money } from '../components/bits';
import { failedNote, setRaceNotice } from '../core/race';
import { refreshRequests, requests, stageOfTask } from '../core/requests';
import { chooseFolder, shellMark } from '../core/shell';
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
  mergeRequest,
  projectFilter,
  projectName,
  startRace,
  state,
  tasksNewestFirst,
  type ConfigOption,
  type FeedItem,
  type Task,
  usageSummary,
} from '../core/store';
import { BringIn } from './BringIn';
import { SetUp } from './SetUp';
import { showMenu } from '../menus/show';
import { listItems } from '../menus/tasks';

const words = ['Nothing', 'One thing', 'Two things', 'Three things', 'Four things', 'Five things'];

function countWords(count: number): string {
  return words[count] ?? `${count} things`;
}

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

  // Fill in the defaults once the core has told us what it has.
  createEffect(() => {
    if (!agentId()) {
      const first = defaultAgentId();
      if (first) setAgentId(first);
    }
    if (!state.ready) return;
    const known = state.projects.some((project) => project.id === projectId());
    if (!known && projectId() !== NEW_FOLDER) {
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
    if (busy()) return;
    if (what().trim() === '' && !byHand()) {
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
      if (racing()) {
        const started = await startRace(
          target,
          racers().map((agent) => agent.id),
          what().trim(),
        );
        const note = failedNote(started);
        setWhat('');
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
      const id = await createTask(target, agentId(), text, choices());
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
        placeholder={byHand() ? 'What you are going to do (it can be left empty)' : 'Describe what the agent should do'}
        value={what()}
        onInput={(event) => setWhat(event.currentTarget.value)}
      />
      <select
        class="select-button icon-folder"
        aria-label="Project"
        value={projectId()}
        onChange={(event) => setProjectId(event.currentTarget.value)}
      >
        <For each={state.projects}>{(project) => <option value={project.id}>{project.name}</option>}</For>
        <option value={NEW_FOLDER}>Another folder</option>
      </select>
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
                  {one.name}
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
      <button type="submit" class="btn primary tall" disabled={busy()}>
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

function Stage(props: {
  title: string;
  note: string;
  tasks: Task[];
  /** A button for the whole stage, shown at the right of its title. */
  head?: JSX.Element;
  /** What is said about each task instead of the usual "where it stands". */
  where?: (task: Task) => string;
  action?: (task: Task) => JSX.Element;
}): JSX.Element {
  return (
    <Show when={props.tasks.length > 0}>
      <section class="stage">
        <div class="stage-head">
          <h2 class="stage-title">
            {props.title} <span class="count">{props.tasks.length}</span>
          </h2>
          <span class="stage-note">{props.note}</span>
          <Show when={props.head}>
            <span class="grow" />
            {props.head}
          </Show>
        </div>
        <For each={props.tasks}>
          {(task) => (
            <div class="stage-row" data-menu-task={task.info.id}>
              {/* The issue a task is for stands over its project: the room is there, and the row keeps its width for the name. */}
              <span class="project-cell">
                <Show when={task.info.issue}>
                  {(issue) => (
                    <span class="issue-of mono" title={`The issue this task is for: ${issue().key}`}>
                      {issue().key}
                    </span>
                  )}
                </Show>
                <span class="project">{projectName(task.info.projectId)}</span>
              </span>
              <a class="name" href={taskHref(task.info.id)}>
                {task.info.title}
              </a>
              <Show when={task.info.race}>
                <a
                  class="tag race-tag"
                  href={taskHref(task.info.id, RACE_VIEW)}
                  title="One of several agents racing on the same task. Opens the results side by side."
                >
                  Race · {agentOf(task)?.name ?? task.info.agentId}
                </a>
              </Show>
              <span class="where-stopped">{props.where ? props.where(task) : whereItStands(task)}</span>
              <a class="btn small" href={taskHref(task.info.id)}>
                Code
              </a>
              {props.action?.(task)}
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}

/** The first screen: every task of every project, grouped by what it needs from you. */
export function Home(): JSX.Element {
  const tasks = createMemo(() =>
    tasksNewestFirst().filter((task) => projectFilter() === null || task.info.projectId === projectFilter()),
  );
  const inStage = (wanted: ReturnType<typeof stageOfTask>) => tasks().filter((task) => stageOfTask(task) === wanted);
  const needsYou = createMemo(() => tasks().filter((task) => task.info.state === 'waiting_permission'));
  // A merge request whose checks failed needs the user as much as a question from the agent does.
  const checksFailed = createMemo(() => inStage('needs').filter((task) => task.info.state !== 'waiting_permission'));
  const ready = createMemo(() => inStage('ready'));
  const checking = createMemo(() => inStage('checks'));
  const merged = createMemo(() => inStage('merged'));
  const yourTurn = createMemo(() => inStage('turn'));
  const byHand = createMemo(() => inStage('hand'));
  const working = createMemo(() => inStage('running'));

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
  const projects = createMemo(() => new Set(tasks().map((task) => task.info.projectId)).size);

  const headline = () => {
    const need = needsYou().length + checksFailed().length;
    const done = ready().length;
    const turn = yourTurn().length;
    if (tasks().length === 0) return 'No tasks yet';
    const first = need === 0 ? 'Nothing needs you' : `${countWords(need)} ${need === 1 ? 'needs' : 'need'} you`;
    if (done > 0) return `${first}, ${countWords(done).toLowerCase()} ${done === 1 ? 'is' : 'are'} ready to merge`;
    return turn > 0
      ? `${first}, ${countWords(turn).toLowerCase()} ${turn === 1 ? 'waits' : 'wait'} for your next word`
      : first;
  };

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
    <main class="page" onContextMenu={onMenu}>
      <div class="page-inner">
        <div>
          <h1 class="headline">{headline()}</h1>
          <p class="soft" style={{ 'margin-top': '4px' }}>
            <Show
              when={tasks().length > 0}
              fallback="Describe a task below. The practice agent is free and calls no model."
            >
              {tasks().length} {tasks().length === 1 ? 'task' : 'tasks'} in {projects()}{' '}
              {projects() === 1 ? 'project' : 'projects'}.
            </Show>
          </p>
        </div>

        <SetUp />
        <BringIn />

        <NewTask />

        <Show when={needsYou().length > 0}>
          <section class="stage-plain">
            <h2 class="stage-title">
              Needs you <span class="count">{needsYou().length}</span>
            </h2>
            <div class="need-grid">
              <For each={needsYou()}>
                {(task) => {
                  const agent = () => agentOf(task);
                  const question = () => openQuestion(task);
                  return (
                    <article class="need-card" data-menu-task={task.info.id}>
                      <div class={`need-band ${task.info.agentId}`}>
                        <Chip agentId={task.info.agentId} short={agent()?.short ?? '··'} />
                        <span class="what">{agent()?.name ?? 'The agent'} asks before it acts</span>
                        <span class="tag">{projectName(task.info.projectId)}</span>
                        <Show when={task.info.race}>
                          <span class="tag">Race</span>
                        </Show>
                        <span class="age">{ago(task.lastAt)}</span>
                      </div>
                      <div class="need-body">
                        <a class="name" href={taskHref(task.info.id)}>
                          {task.info.title}
                        </a>
                        <p>{question()?.title ?? 'It is waiting for an answer.'}</p>
                        <span class="grow" />
                        <div class="actions">
                          <For each={question()?.options ?? []}>
                            {(option, index) => (
                              <button
                                type="button"
                                class="btn"
                                classList={{ primary: index() === 0 && option.kind.startsWith('allow') }}
                                onClick={() => answerPermission(task.info.id, question()!.requestId, option.optionId)}
                              >
                                {option.name}
                              </button>
                            )}
                          </For>
                          <a class="btn" href={taskHref(task.info.id)}>
                            Open
                          </a>
                        </div>
                      </div>
                    </article>
                  );
                }}
              </For>
            </div>
          </section>
        </Show>

        <Show when={bulkProblem()}>
          <p class="banner danger flush" role="alert">
            <span class="grow">{bulkProblem()}</span>
            <button type="button" class="btn tiny" onClick={() => setBulkProblem(null)}>
              Dismiss
            </button>
          </p>
        </Show>

        <Stage
          title="Checks failed"
          note="The checks of the merge request did not pass. Open the task to see which."
          tasks={checksFailed()}
          where={(task) =>
            `Request ${requests[task.info.id]?.request.number}: ${requests[task.info.id]?.request.checks.failed} failed`
          }
        />
        <Stage
          title="Ready to merge"
          note="Finishing merges the request, sets a Linear issue to Done, archives the task and deletes the working copy and branch."
          tasks={ready()}
          where={(task) => `Request ${requests[task.info.id]?.request.number} is open and nothing stands in its way.`}
          head={
            <button
              type="button"
              class="btn small primary"
              disabled={bulk() !== null}
              onClick={() => void forAll('finish', ready(), finish)}
            >
              {bulk() === 'finish'
                ? 'Finishing'
                : ready().length === 1
                  ? 'Merge and finish'
                  : `Merge and finish all ${ready().length}`}
            </button>
          }
        />
        <Stage
          title="Checks running"
          note="Each line says where its request stands."
          tasks={checking()}
          where={(task) => {
            const checks = requests[task.info.id]?.request.checks;
            return checks ? `${checks.passed} of ${checks.passed + checks.pending + checks.failed} checks done.` : '';
          }}
        />
        <Stage
          title="Merged, not cleaned up"
          note="The request is merged, but the task, its working copy and its branch are still here."
          tasks={merged()}
          where={(task) => `Request ${requests[task.info.id]?.request.number} is merged.`}
          head={
            <button
              type="button"
              class="btn small"
              disabled={bulk() !== null}
              onClick={() => void forAll('clean', merged(), (task) => cleanUpTask(task.info.id))}
            >
              {bulk() === 'clean'
                ? 'Cleaning up'
                : merged().length === 1
                  ? 'Clean up'
                  : `Clean up all ${merged().length}`}
            </button>
          }
        />
        <Stage
          title="Your turn"
          note="The agent finished and waits for your next word."
          tasks={yourTurn()}
          action={(task) => (
            <button type="button" class="btn small ghost" onClick={() => archiveTask(task.info.id)}>
              Archive
            </button>
          )}
        />
        <Stage
          title="By hand"
          note="Nobody but you works on these. No agent was started for them; each can be handed to one from its conversation pane."
          tasks={byHand()}
          where={(task) =>
            `${task.info.branch ? `On ${task.info.branch}, in` : 'In'} ${task.info.cwd}. Last change ${ago(task.lastAt)}.`
          }
          action={(task) => (
            <button type="button" class="btn small ghost" onClick={() => archiveTask(task.info.id)}>
              Archive
            </button>
          )}
        />
        <Stage
          title="Running"
          note="Agents that are in the middle of a turn."
          tasks={working()}
          action={(task) => (
            <button type="button" class="btn small" onClick={() => cancelTurn(task.info.id)}>
              Stop this turn
            </button>
          )}
        />
      </div>
    </main>
  );
}
