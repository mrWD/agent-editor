import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Match,
  on,
  onCleanup,
  Show,
  Suspense,
  Switch,
  type JSX,
} from 'solid-js';
import { foldSide, sideOpen, sideWidth } from '../core/layout';
import { go, route, taskHref } from '../app/router';
import {
  agentOf,
  answerPermission,
  isByHand,
  cancelTurn,
  sendPrompt,
  restoreFile,
  rewindTo,
  setTaskOption,
  spentOn,
  state,
  switchAgent,
  type ConfigOption,
  type Diff,
  type FeedItem,
  type Task,
} from '../core/store';
import { openInEditor, saveAll, setWork, workOf, type Quote } from '../core/work';
import { teamOf, watchTeam } from '../core/team';
import { createKept } from '../core/kept';
import { sizeOf } from '../core/sizes';
import { Grip } from './Grip';
import { allSteps, foldFailed, foldWords, keepRows, oneLine, rowsOf, setAllSteps, type Row } from '../core/feed';
import { clearPointed, pointedText, sendsShot, setSendsShot, shooterOf } from '../core/previewState';
import { hideSince, sinceOf } from '../core/visits';
import { Timeline } from '../screens/LookBack';
import { PlanAbout, planAboutText, PlanProposals, showBlock } from '../screens/Plan';
import { ago, Check, Chip, clock, Icon, money, Ring, RingDot, sideKeys } from './bits';
import { fileIn, Markdown } from './Markdown';
import { fileItems, fileLinkAt, saidItems, stepItems } from '../menus/conversation';
import { showMenu } from '../menus/show';
import { isLongPaste, pastedText, toSend, type Entry } from '../core/attached';
import {
  addFiles,
  addWaiting,
  aimAt,
  aimedAt,
  attachedCount,
  MessageAttached,
  putBackAttached,
  sayAttachProblem,
  takeAttached,
  WaitingAttached,
  type TakesFiles,
} from './Attached';
import { AttachButton, attachChanges, attachProblems, attachTerminal, openCommit } from './AttachMenu';
import { createPicker } from './MessagePicker';
import { MessagePictures, pictureCount, putBack, takePictures, WaitingPictures } from './Pictures';
import { RuleOffer } from './RuleOffer';
import { TeamPanel } from './TeamPanel';
import { PointedChips, PreviewPointed } from './PreviewPointed';
import { PickResult, TalkingTo } from './RacePane';
import { WhereStopped } from './WhereStopped';

// Only a task whose agent runs in a terminal needs it, so it is loaded when one is shown.
const TerminalView = lazy(() => import('./Terminal').then((module) => ({ default: module.TerminalView })));

const baseName = (path: string) => path.split('/').pop() ?? path;
const linesOf = (quote: Quote) =>
  quote.fromLine === quote.toLine ? `line ${quote.fromLine}` : `lines ${quote.fromLine}–${quote.toLine}`;

function DiffView(props: { diff: Diff }): JSX.Element {
  const lines = (text: string) => text.replace(/\n$/, '').split('\n');
  return (
    <div class="diff" aria-label={`Change to ${props.diff.path}`}>
      <Show when={props.diff.oldText}>
        <For each={lines(props.diff.oldText)}>
          {(line) => (
            <div class="diff-line minus">
              <span class="sign">−</span>
              <span>{line}</span>
            </div>
          )}
        </For>
      </Show>
      <For each={lines(props.diff.newText)}>
        {(line) => (
          <div class="diff-line plus">
            <span class="sign">+</span>
            <span>{line}</span>
          </div>
        )}
      </For>
    </div>
  );
}

/** "Edit src/a.ts" plus its state becomes "wants to edit", "is editing", "edited". */
/** The least height the conversation keeps, however tall the box under it is dragged. */
const LEAST_FEED = 96;

function toolVerb(kind: string, status: string): string {
  const done = status === 'completed';
  const waiting = status === 'pending';
  // A step that was not done is over all the same: it is not said to be going on.
  if (status === 'failed') {
    const tried: Record<string, string> = {
      read: 'tried to read',
      edit: 'tried to edit',
      delete: 'tried to delete',
      execute: 'tried to run',
      search: 'tried to search',
      fetch: 'tried to fetch',
    };
    return tried[kind] ?? 'tried to do';
  }
  switch (kind) {
    case 'read':
      return done ? 'read' : 'is reading';
    case 'edit':
      return done ? 'edited' : waiting ? 'wants to edit' : 'is editing';
    case 'delete':
      return done ? 'deleted' : 'wants to delete';
    case 'execute':
      return done ? 'ran' : waiting ? 'wants to run' : 'is running';
    case 'search':
      return done ? 'searched' : 'is searching';
    case 'fetch':
      return done ? 'fetched' : 'is fetching';
    default:
      return done ? 'did' : 'is doing';
  }
}

function gitVerb(action: string): string {
  switch (action) {
    case 'committed':
      return 'committed';
    case 'pushed':
      return 'pushed';
    case 'undid':
      return 'undid the commit';
    case 'updated':
      return 'updated from';
    default:
      return action;
  }
}

const isMode = (option: ConfigOption) => option.category === 'mode' || option.id === 'mode';
const isModel = (option: ConfigOption) => option.category === 'model' || option.id === 'model';

/** One setting of the agent as a drop-down list. */
function OptionSelect(props: {
  option: ConfigOption;
  label: string;
  busy: boolean;
  onPick: (value: string) => void;
}): JSX.Element {
  const chosen = () => props.option.options.find((one) => one.value === props.option.currentValue);
  return (
    <select
      class="pick"
      aria-label={props.label}
      title={chosen()?.description ?? props.option.description ?? props.label}
      disabled={props.busy}
      value={props.option.currentValue}
      onChange={(event) => props.onPick(event.currentTarget.value)}
    >
      <For each={props.option.options}>
        {(one) => (
          <option
            value={one.value}
            title={one.description ?? undefined}
            selected={one.value === props.option.currentValue}
          >
            {one.name}
          </option>
        )}
      </For>
    </select>
  );
}

export function AgentPane(props: { task: Task }): JSX.Element {
  const agent = () => agentOf(props.task);
  // A task that is worked on by hand has no agent: nobody was started for it, and nobody is until
  // it is handed to one. The pane then says so, offers that, and shows what was done by hand.
  const byHand = () => isByHand(props.task);
  const name = () => agent()?.name ?? (byHand() ? 'nobody' : props.task.info.agentId);
  const short = () => agent()?.short ?? '··';
  const agentId = () => props.task.info.agentId;
  const sessionState = () => props.task.info.state;
  // An agent that speaks no protocol runs in a terminal: that terminal is shown in place of what it would say.
  const inTerminal = () => agent()?.speaks === 'terminal';
  const agentTerminal = () => props.task.info.config?.terminal ?? null;
  const canSend = () => sessionState() === 'idle' || sessionState() === 'asleep';
  const taskId = () => props.task.info.id;
  const work = () => workOf(taskId());

  /** Shows a file of this task in the editor. Paths outside the task's folder are not links. */
  const showFile = (path: string, line?: number) => {
    const current = route();
    if (current.page !== 'task' || current.view !== 'code') go(taskHref(taskId(), 'code'));
    setTimeout(() => openInEditor(taskId(), path, line), 0);
  };

  // What the running agent offers to set: its mode by the Send button, its
  // model in the head, everything else behind "More".
  const options = () => props.task.info.config?.options ?? [];
  const modeOption = () => options().find(isMode);
  const modelOption = () => options().find((option) => isModel(option) && !isMode(option));
  const otherOptions = () => options().filter((option) => !isMode(option) && !isModel(option));
  const [moreOpen, setMoreOpen] = createSignal(false);
  /**
   * A piece of the pane's state that belongs to one task. The pane stays while the task on screen
   * changes, so what was typed for one task, what is still being done for it and what went wrong
   * there must not show under another: each task reads its own, and what ends later for a task that
   * is no longer on screen is written to that task.
   */
  function ofTask<T>(start: T) {
    const [all, setAll] = createSignal<Record<string, T>>({});
    const get = (id: string = taskId()) => all()[id] ?? start;
    const set = (value: T, id: string = taskId()) => setAll((before) => ({ ...before, [id]: value }));
    return [get, set] as const;
  }
  const [setting, setSetting] = ofTask(false);
  const pick = (option: ConfigOption, value: string) => {
    if (value === option.currentValue) return;
    setSetting(true);
    const id = taskId();
    void act(() => setTaskOption(id, option.id, value)).finally(() => setSetting(false, id));
  };

  const lookingBack = () => work().lookBack !== null;
  const team = () => teamOf(taskId());
  const [teamOpen, setTeamOpen] = createSignal(false);
  // Keep the newest line in view, unless the user has scrolled up to read.
  let pinnedToEnd = true;
  // The team of the task on screen is kept current for as long as the pane shows it.
  createEffect(
    on(taskId, (id) => {
      setTeamOpen(false);
      // Another task opens at the end of its conversation, wherever the last one was scrolled to.
      pinnedToEnd = true;
      onCleanup(watchTeam(id));
    }),
  );
  const since = () => sinceOf(taskId());

  // Any other agent that is installed can take the task over.
  const others = () => state.agents.filter((one) => one.available && one.id !== agentId());
  // The practice agent calls no model. With a real agent installed, a task it was given by
  // mistake is one press away from an agent that can do it.
  const isPractice = () => agent()?.spendsTokens === false;
  const realOthers = () => others().filter((one) => one.spendsTokens);
  const hand = (to: string) => {
    if (to === agentId()) return;
    setSetting(true);
    const id = taskId();
    void act(() => switchAgent(id, to)).finally(() => setSetting(false, id));
  };

  const usage = () => props.task.usage;
  const contextShare = () => Math.min(100, Math.round((usage()!.used / usage()!.size) * 100));
  const usageTitle = () => {
    const now = usage()!;
    const spent = spentOn(props.task);
    const tokens = `${now.used.toLocaleString('en-US')} of ${now.size.toLocaleString('en-US')} tokens of context are in use.`;
    return spent > 0 ? `${tokens} This task has cost ${money(spent, now.currency)} so far.` : tokens;
  };
  const inFolder = (path: string | null): path is string => Boolean(path) && !/^([a-zA-Z]:)?[\\/]/.test(path!);

  const [draft, setDraft] = ofTask('');
  const [problem, setProblem] = ofTask<string | null>(null);
  const [starting, setStarting] = ofTask(false);
  let feedEl: HTMLDivElement | undefined;

  /** How far down the conversation was read, for when the pane comes back from being folded away. */
  let readAt = 0;
  const onScroll = () => {
    // Folded away, the pane has no height: what it would say about itself then is not where it was read.
    if (!feedEl || !sideOpen('agent')) return;
    readAt = feedEl.scrollTop;
    pinnedToEnd = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 40;
  };
  createEffect(
    on(
      () => [props.task.lastSeq, props.task.info.id, Boolean(workOf(props.task.info.id).editing)],
      () => {
        if (feedEl && pinnedToEnd) feedEl.scrollTop = feedEl.scrollHeight;
      },
    ),
  );

  // A pane that is folded away is not drawn and has nowhere to scroll to. Back on screen it is
  // where it was read, or at the newest line if that is where it was.
  createEffect(
    on(
      () => sideOpen('agent'),
      (open) => {
        if (open && feedEl) feedEl.scrollTop = pinnedToEnd ? feedEl.scrollHeight : readAt;
      },
      { defer: true },
    ),
  );

  const act = async (work: () => Promise<unknown>) => {
    // What goes wrong is said under the task it was asked for, also when another is on screen by then.
    const id = taskId();
    setProblem(null, id);
    try {
      await work();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error), id);
    }
  };

  // A sleeping task has no agent to ask; the core says so if the one that wakes takes none.
  const takesPictures = () => props.task.info.config?.images !== false;
  /** What the agent takes of the files that are put into a message. */
  const takes = (): TakesFiles => ({
    name: name(),
    pictures: takesPictures(),
    audio: props.task.info.config?.audio !== false,
  });

  // "Send a screenshot too": there while the Preview shows a page, and on when the user said so and one can be taken.
  const shooter = () => shooterOf(taskId());
  const shotToo = () => sendsShot(taskId()) && shooter()?.refusal() === null;
  const [shooting, setShooting] = ofTask(false);

  const send = (instead?: string, shotTaken = false) => {
    const typed = (instead ?? draft()).trim();
    // A message that carries something needs no words: pictures, files, whatever waits above the box.
    const pictures = instead === undefined ? pictureCount(taskId()) : 0;
    const things = instead === undefined ? attachedCount(taskId()) : 0;
    if ((!typed && pictures + things === 0) || !canSend() || starting() || shooting()) return;
    // The page is photographed first, as it is at this moment; the message goes once the pictures are in it.
    const camera = instead === undefined && !shotTaken && shotToo() ? shooter() : null;
    if (camera) {
      const id = taskId();
      setShooting(true);
      setProblem(null);
      void camera
        .take()
        .then(() => true)
        .catch((error: unknown) => {
          // Nothing was sent: the words are still in the box, to send again or without the screenshot.
          const why = error instanceof Error ? error.message : String(error);
          setProblem(`${why} Your message was not sent.`, id);
          return false;
        })
        .then((taken) => {
          setShooting(false, id);
          if (taken && taskId() === id) send(undefined, true);
        });
      return;
    }
    const quote = work().quote;
    // Code picked in the editor goes first, so the agent knows what the message is about.
    const said = quote
      ? `About \`${quote.path}\`, ${linesOf(quote)}:\n\n\`\`\`\n${quote.text.replace(/\n$/, '')}\n\`\`\`\n\n${typed}`
      : typed;
    // What was pointed at in the Preview goes first too, in words: the agent gets text.
    const pointed = pointedText(taskId(), props.task.info.cwd);
    // A block picked in the Plan view is named first of all: the message is about it.
    const about = planAboutText(taskId());
    const text = [about, pointed, said].filter((part) => part).join('\n\n');
    if (instead === undefined) setDraft('');
    setWork(taskId(), { quote: null, pausedByTyping: false });
    clearPointed(taskId());
    hideSince(taskId());
    pinnedToEnd = true;
    // Waking a sleeping task starts an agent first, which can take a while.
    setStarting(sessionState() === 'asleep');
    const id = taskId();
    void act(async () => {
      // What was typed in the code is saved first, so the agent works on what the user sees.
      await saveAll(id);
      const shown = pictures > 0 ? takePictures(id) : [];
      const along = things > 0 ? takeAttached(id) : [];
      try {
        await sendPrompt(id, text, shown, along.map(toSend));
      } catch (error) {
        // A message that did not go leaves its pictures, and everything else that went with it, in the box.
        putBack(id, shown);
        putBackAttached(id, along);
        // So are its words, unless something else was typed there meanwhile.
        if (instead === undefined && draft(id) === '') setDraft(typed, id);
        throw error;
      }
    }).finally(() => setStarting(false, id));
  };

  // ----- what goes with a message: "@" and "/" in the box, things pasted and dropped -----
  let boxEl: HTMLTextAreaElement | undefined;
  /** What was picked in the list over the box is added to the message. */
  const takeEntry = (entry: Entry) => {
    const id = taskId();
    if (entry.kind === 'file' || entry.kind === 'folder') {
      addWaiting(id, { kind: 'path', path: entry.path, folder: entry.kind === 'folder' });
    } else if (entry.kind === 'problems') attachProblems(id, null);
    else if (entry.kind === 'terminal') attachTerminal(id);
    else void attachChanges(id);
  };
  const picker = createPicker({
    taskId,
    box: () => boxEl,
    setText: (text) => setDraft(text),
    commands: () => props.task.info.config?.commands ?? [],
    open: () => {
      const { shown, open } = work();
      return shown ? [shown, ...open.filter((path) => path !== shown)] : open;
    },
    take: takeEntry,
    agentName: name,
  });
  // Another task has another box: a list that was open for the last one is not this one's.
  createEffect(on(taskId, () => picker.close(), { defer: true }));

  /** "A file or folder of the project…" in the menu of the button: an "@" in the box opens the list. */
  const askForFile = () => {
    if (!boxEl) return;
    const text = draft();
    const gap = text === '' || /\s$/.test(text) ? '' : ' ';
    const next = `${text}${gap}@`;
    setDraft(next);
    boxEl.value = next;
    boxEl.focus();
    boxEl.setSelectionRange(next.length, next.length);
    picker.look();
  };

  /** Text that was held back as a thing of its own goes into the box after all. */
  const intoBox = (text: string) => {
    const before = draft();
    setDraft(before === '' || before.endsWith('\n') ? `${before}${text}` : `${before}\n${text}`);
    boxEl?.focus();
  };

  const onPaste = (event: ClipboardEvent) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length > 0) {
      event.preventDefault();
      void addFiles(taskId(), files, takes());
      return;
    }
    // A long text would fill the box and push what is typed out of sight: it waits above the box instead.
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (isLongPaste(text) && addWaiting(taskId(), pastedText(text))) event.preventDefault();
  };

  const carriesFiles = (event: DragEvent) => Boolean(event.dataTransfer?.types.includes('Files'));
  const onDrop = (event: DragEvent) => {
    aimAt(null);
    const data = event.dataTransfer;
    const files = [...(data?.files ?? [])];
    if (files.length === 0) return;
    event.preventDefault();
    // A folder cannot be read the way a file is. One of the project goes along by its path; one from elsewhere cannot.
    const folders = [...(data?.items ?? [])]
      .map((item) => (item.kind === 'file' ? item.webkitGetAsEntry?.() : null))
      .filter((entry) => entry?.isDirectory)
      .map((entry) => entry!.name);
    const id = taskId();
    void addFiles(
      id,
      files.filter((file) => !folders.includes(file.name)),
      takes(),
    ).then(() => {
      if (folders.length > 0) {
        sayAttachProblem(
          id,
          `${folders[0]} is a folder from outside the project. A folder of the project can go with a message: drag it from the file tree, or find it with @.`,
        );
      }
    });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // While the list over the box is open its keys are the list's: Enter takes a line, it does not send.
    if (picker.onKeyDown(event)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  };

  /** The folds the user opened, by the task they are in. Kept while the window lives: a fold stays open when the task is left and come back to. */
  const [allOpened, setAllOpened] = createKept<Record<string, Record<string, boolean>>>('feed.opened', {});
  const opened = () => allOpened()[taskId()] ?? {};
  const setOpened = (next: Record<string, boolean>) => setAllOpened({ ...allOpened(), [taskId()]: next });
  const working = () => sessionState() === 'running' || sessionState() === 'waiting_permission';
  /** The conversation as it is read: the work of a turn folded, what was said left open (see `feed`). */
  const rows = createMemo<Row[]>((before) => keepRows(before, rowsOf(props.task.feed, working(), allSteps())), []);

  // ----- what a right click offers on the entries of the conversation -----
  const cwd = () => props.task.info.cwd;
  /** On a file named in an entry: open it, copy its path. */
  const fileMenu = (event: MouseEvent, path: string, gone = false) =>
    showMenu(event, fileItems({ path }, cwd(), { open: showFile }, gone), path);
  /** On something that was said: copy it, and what the file under the pointer offers when a link to one was clicked. */
  const saidMenu = (event: MouseEvent, what: 'message' | 'answer' | 'note', text: string) => {
    const file = fileLinkAt(event.target, fileIn);
    showMenu(
      event,
      [...(file ? fileItems(file, cwd(), { open: showFile }) : []), ...saidItems(what, text)],
      what === 'message' ? 'Your message' : what === 'note' ? 'Note' : `Answer of ${name()}`,
    );
  };

  /** A step of the agent, on one line. A long command is cut to its first line and opens when pressed. */
  const ToolRow = (row: { tool: Extract<FeedItem, { kind: 'tool' }> }): JSX.Element => {
    const [whole, setWhole] = createSignal(false);
    const text = () => row.tool.path ?? row.tool.title;
    const cut = () => oneLine(text());
    return (
      <div
        class="activity"
        onContextMenu={(event) => showMenu(event, stepItems(row.tool, cwd(), { open: showFile }), 'Step')}
      >
        <Chip agentId={agentId()} short={short()} flat />
        <span class="verb">{toolVerb(row.tool.toolKind, row.tool.status)}</span>
        <Switch fallback={<span class="what">{text()}</span>}>
          <Match when={inFolder(row.tool.path)}>
            <button type="button" class="what link" onClick={() => showFile(row.tool.path!)}>
              {row.tool.path}
            </button>
          </Match>
          <Match when={cut()}>
            <button
              type="button"
              class="what cut"
              aria-expanded={whole()}
              title={whole() ? 'Show the first line only' : 'Show all of it'}
              onClick={() => setWhole(!whole())}
            >
              {whole() ? text() : cut()}
            </button>
          </Match>
        </Switch>
        <Show when={row.tool.status === 'failed'}>
          <span class="status failed">not done</span>
        </Show>
      </div>
    );
  };

  /** A run of work folded into one line. Pressed, it shows every entry of the run. */
  const Fold = (fold: { row: Extract<Row, { kind: 'fold' }> }): JSX.Element => {
    const open = () => opened()[fold.row.key] === true;
    const failed = () => foldFailed(fold.row.entries);
    /** What the agent is at right now, when this fold is still growing. */
    const now = () => {
      if (!fold.row.live) return null;
      const tools = fold.row.entries.filter((entry) => entry.kind === 'tool');
      const last = tools[tools.length - 1];
      if (!last || last.kind !== 'tool') return null;
      const text = last.path ?? last.title;
      return `${toolVerb(last.toolKind, last.status)} ${oneLine(text) ?? text}`;
    };
    return (
      <div class="fold" classList={{ open: open(), whole: fold.row.whole }}>
        <button
          type="button"
          class="fold-head"
          aria-expanded={open()}
          onClick={() => setOpened({ ...opened(), [fold.row.key]: !open() })}
        >
          <span class="fold-mark" aria-hidden="true" />
          <span class="fold-words">{foldWords(fold.row.entries, fold.row.whole)}</span>
          <Show when={failed() > 0}>
            <span class="status failed">{failed()} not done</span>
          </Show>
        </button>
        <Show when={now() && !open()}>
          <p class="fold-now">{now()}</p>
        </Show>
        <Show when={open()}>
          <div class="fold-body">
            <For each={fold.row.entries}>{(entry) => item(entry, false)}</For>
          </div>
        </Show>
      </div>
    );
  };

  const item = (entry: FeedItem, lead = true): JSX.Element => (
    <Switch>
      <Match when={entry.kind === 'user' && entry}>
        {(user) => (
          <>
            <Show when={user().text !== ''}>
              <p class="bubble" onContextMenu={(event) => saidMenu(event, 'message', user().text)}>
                {user().text}
              </p>
            </Show>
            <MessagePictures taskId={taskId()} images={user().images} />
            <MessageAttached
              taskId={taskId()}
              attached={user().attached}
              onOpen={showFile}
              onCommit={(hash) => openCommit(taskId(), hash)}
            />
            <Show when={user().edited.length > 0}>
              <p class="fine sent-with">
                Sent with a note about your edits to {user().edited.map(baseName).join(', ')}.
              </p>
            </Show>
          </>
        )}
      </Match>
      <Match when={entry.kind === 'block' && entry}>
        {(did) => (
          <div class="activity">
            <Show
              when={did().by === 'you'}
              fallback={
                <Chip agentId={did().by} short={state.agents.find((one) => one.id === did().by)?.short ?? 'Ag'} flat />
              }
            >
              <Chip agentId="you" short="You" flat />
            </Show>
            <span class="verb">
              {did().action} the {did().what}
            </span>
            <button type="button" class="what link" onClick={() => showBlock(taskId(), did().blockId)}>
              {did().text}
            </button>
            <span class="fine">{ago(did().at)}</span>
          </div>
        )}
      </Match>
      <Match when={entry.kind === 'edit' && entry}>
        {(edit) => (
          <div class="activity" onContextMenu={(event) => fileMenu(event, edit().path)}>
            <Chip agentId="you" short="You" flat />
            <span class="verb">edited</span>
            <button type="button" class="what link" onClick={() => showFile(edit().path)}>
              {edit().path}
            </button>
          </div>
        )}
      </Match>
      <Match when={entry.kind === 'file' && entry}>
        {(did) => (
          <div
            class="activity"
            // A renamed file is found under its new name; a deleted one is not there to open.
            onContextMenu={(event) => fileMenu(event, did().to ?? did().path, did().action === 'deleted')}
          >
            <Chip agentId="you" short="You" flat />
            <span class="verb">{did().action === 'restored' ? 'put back' : did().action}</span>
            <Show
              when={did().action !== 'deleted' && did().action !== 'renamed'}
              fallback={<span class="what plain">{did().path}</span>}
            >
              <button type="button" class="what link" onClick={() => showFile(did().path)}>
                {did().path}
              </button>
            </Show>
            <Show when={did().to}>
              <span class="verb">to</span>
              <button type="button" class="what link" onClick={() => showFile(did().to!)}>
                {did().to}
              </button>
            </Show>
            <Show when={did().keptAs}>
              <button
                type="button"
                class="btn tiny"
                title="The editor kept it. This puts it back where it was."
                onClick={() => act(() => restoreFile(taskId(), did().keptAs!))}
              >
                Put it back
              </button>
            </Show>
          </div>
        )}
      </Match>
      <Match when={entry.kind === 'note' && entry}>
        {(note) => (
          <div class="team-note" onContextMenu={(event) => saidMenu(event, 'note', note().text)}>
            <span class="fine">
              Note · {note().from}
              {note().to ? ` to ${note().to}` : ', for whoever works on this next'}
            </span>
            <Markdown text={note().text} onFile={showFile} />
          </div>
        )}
      </Match>
      <Match when={entry.kind === 'agent' && entry}>
        {(said) => (
          <article class="said" onContextMenu={(event) => saidMenu(event, 'answer', said().text)}>
            <Show when={lead}>
              <div class="said-head">
                <Chip agentId={agentId()} short={short()} />
                <span class="who">{name()}</span>
                <span class="muted">{ago(said().at)}</span>
              </div>
            </Show>
            <Markdown text={said().text} onFile={showFile} />
          </article>
        )}
      </Match>
      <Match when={entry.kind === 'git' && entry}>
        {(git) => (
          <div class="activity">
            <Chip agentId="you" short="You" flat />
            <span class="verb">{gitVerb(git().action)}</span>
            <span class="what plain">{git().subject}</span>
            <Show when={git().short}>
              <span class="mono muted">{git().short}</span>
            </Show>
          </div>
        )}
      </Match>
      <Match when={entry.kind === 'thought' && entry}>{(thought) => <p class="thought">{thought().text}</p>}</Match>
      <Match when={entry.kind === 'tool' && entry}>{(tool) => <ToolRow tool={tool()} />}</Match>
      <Match when={entry.kind === 'plan' && entry}>
        {(plan) => (
          <section class="plan">
            <h3 class="plan-title">Plan for this turn</h3>
            <For each={plan().entries}>
              {(step) => (
                <div class="plan-entry" classList={{ done: step.status === 'completed' }}>
                  <Switch fallback={<Ring />}>
                    <Match when={step.status === 'completed'}>
                      <Check />
                    </Match>
                    <Match when={step.status === 'in_progress'}>
                      <RingDot />
                    </Match>
                  </Switch>
                  <span>{step.content}</span>
                </div>
              )}
            </For>
          </section>
        )}
      </Match>
      <Match when={entry.kind === 'permission' && entry}>
        {(ask) => (
          <Show
            when={!ask().answered}
            fallback={
              <p class="notice">
                {ask().chosen === null
                  ? `Cancelled: ${ask().title}.`
                  : `You answered “${ask().options.find((o) => o.optionId === ask().chosen)?.name ?? ask().chosen}” to: ${ask().title}.`}
              </p>
            }
          >
            <section class="card needs">
              <h3>
                {name()} asks: {ask().title}
              </h3>
              <Show when={ask().diff}>{(diff) => <DiffView diff={diff()} />}</Show>
              <div class="actions">
                <For each={ask().options}>
                  {(option, index) => (
                    <button
                      type="button"
                      class="btn tall"
                      classList={{ primary: index() === 0 && option.kind.startsWith('allow') }}
                      onClick={() => act(() => answerPermission(props.task.info.id, ask().requestId, option.optionId))}
                    >
                      {option.name}
                    </button>
                  )}
                </For>
              </div>
              <span class="fine">Nothing is changed until you answer.</span>
            </section>
          </Show>
        )}
      </Match>
      <Match when={entry.kind === 'rewound' && entry}>
        {(back) => (
          <div class="notice rewound">
            <span class="grow">
              You rewound the code to {clock(back().toAt)}
              {back().label && back().label !== 'Before the rewind' ? ` (${back().label})` : ''}:{' '}
              {back().files === 1 ? 'one file' : `${back().files} files`} went back
              {back().kept.length > 0 ? ', your own lines stayed' : ''}
              {back().droppedMessages ? ', and the later messages left the chat' : ''}.
            </span>
            <button
              type="button"
              class="btn tiny"
              disabled={!canSend()}
              onClick={() => act(() => rewindTo(taskId(), back().undo, { keepMine: false, dropMessages: false }))}
            >
              Undo this rewind
            </button>
          </div>
        )}
      </Match>
      <Match when={entry.kind === 'notice' && entry}>
        {(notice) => (
          <p class="notice" classList={{ danger: notice().tone === 'danger' }}>
            {notice().text}
          </p>
        )}
      </Match>
      {/* What the editor did outside the conversation, or learned there: an issue moved, a job started again. */}
      <Match when={entry.kind === 'tracker' && entry}>
        {(said) => (
          <p class="notice" classList={{ danger: said().failed }}>
            {said().text}
          </p>
        )}
      </Match>
    </Switch>
  );

  return (
    <aside
      class="agent-pane"
      classList={{ racing: Boolean(props.task.info.race) }}
      style={{
        // Folded away it is only not drawn: the conversation goes on, and is here when the pane comes back.
        display: sideOpen('agent') ? undefined : 'none',
        'flex-basis': `${sideWidth('agent')}px`,
      }}
      aria-label={byHand() ? 'What was done in this task. No agent works on it' : `Conversation with ${name()}`}
    >
      <Show when={props.task.info.race}>
        <TalkingTo task={props.task} />
      </Show>
      <div class="agent-head">
        <span class="agent-name">
          <Show when={!byHand()}>
            <Chip agentId={agentId()} short={short()} />
          </Show>
          <Show when={others().length > 0} fallback={byHand() ? 'No agent' : name()}>
            <select
              class="pick agent-pick"
              aria-label="The agent of this task"
              title="Hand this task to another agent. It is told what was said so far."
              disabled={setting() || !canSend()}
              value={agentId()}
              onChange={(event) => hand(event.currentTarget.value)}
            >
              <option value={agentId()} selected>
                {byHand() ? 'No agent' : name()}
              </option>
              <For each={others()}>{(other) => <option value={other.id}>{other.name}</option>}</For>
            </select>
          </Show>
        </span>
        <Show when={modelOption()}>
          {(option) => (
            <OptionSelect
              option={option()}
              label={`Model of ${name()}`}
              busy={setting()}
              onPick={(value) => pick(option(), value)}
            />
          )}
        </Show>
        <Show when={otherOptions().length > 0}>
          <button
            type="button"
            class="btn small ghost"
            aria-expanded={moreOpen()}
            aria-controls={`more-${taskId()}`}
            onClick={() => setMoreOpen(!moreOpen())}
          >
            More
          </button>
        </Show>
        {/* An entrant of a race works alone: a team on it would be a race inside a race. By hand there is nobody to team up. */}
        <Show when={!props.task.info.race && !byHand()}>
          <button
            type="button"
            class="btn small ghost"
            aria-expanded={teamOpen() || Boolean(team())}
            title="Several agents on this task, one after another: one plans, one builds, one reviews"
            onClick={() => setTeamOpen(!teamOpen())}
          >
            {team() ? (team()!.running ? 'Team at work' : 'Team') : 'Solo'}
          </button>
        </Show>
        <Show when={props.task.info.branch}>
          <button
            type="button"
            class="btn small ghost"
            aria-pressed={lookingBack()}
            title="See the code as it was at an earlier point, and rewind to it"
            onClick={() => setWork(taskId(), { lookBack: lookingBack() ? null : 0 })}
          >
            Look back
          </button>
        </Show>
        <Show when={!byHand()}>
          <button
            type="button"
            class="btn small ghost"
            aria-pressed={allSteps()}
            title="Show every step of the work, one under another, in place of one line for each run of them"
            onClick={() => setAllSteps(!allSteps())}
          >
            All steps
          </button>
        </Show>
        <span class="grow" />
        <Show when={usage()}>
          <span class="meta" title={usageTitle()}>
            Context {contextShare()}%
            <Show when={spentOn(props.task) > 0}> · {money(spentOn(props.task), usage()!.currency)}</Show>
          </span>
        </Show>
        <span class="meta">
          <Switch>
            <Match when={byHand()}>By hand</Match>
            <Match when={sessionState() === 'running'}>Working</Match>
            <Match when={sessionState() === 'waiting_permission'}>Waiting for you</Match>
            <Match when={sessionState() === 'idle'}>Paused</Match>
            <Match when={starting()}>Starting</Match>
            <Match when={sessionState() === 'asleep'}>Asleep</Match>
          </Switch>
        </span>
        <button
          type="button"
          class="side-fold"
          aria-label="Hide the conversation"
          title={`Hide the conversation (${sideKeys.agent})`}
          onClick={() => foldSide('agent')}
        >
          <Icon.SideRight />
        </button>
      </div>
      <Show when={moreOpen() && otherOptions().length > 0}>
        <section class="agent-more" id={`more-${taskId()}`} aria-label={`More settings of ${name()}`}>
          <For each={otherOptions()}>
            {(option) => (
              <label class="agent-more-row">
                <span class="grow" title={option.description ?? undefined}>
                  {option.name}
                </span>
                <OptionSelect
                  option={option}
                  label={option.name}
                  busy={setting()}
                  onPick={(value) => pick(option, value)}
                />
              </label>
            )}
          </For>
          <span class="fine">These go with {name()} to your next tasks. The mode stays with this task.</span>
        </section>
      </Show>

      <Show
        when={!lookingBack()}
        fallback={
          <Show when={taskId()} keyed>
            <Timeline task={props.task} />
          </Show>
        }
      >
        <Show when={isPractice() && !props.task.info.race}>
          <section class="practice-note" aria-label="About the practice agent">
            <p>
              <strong>This is the practice agent.</strong> It calls no model: its answers are written beforehand, and it
              has not worked on your task.
            </p>
            <Show
              when={realOthers().length > 0}
              fallback={<p class="fine">Connect an agent with a model behind it in Settings to have a task done.</p>}
            >
              <div class="actions">
                <For each={realOthers().slice(0, 3)}>
                  {(one) => (
                    <button
                      type="button"
                      class="btn small"
                      disabled={setting() || !canSend()}
                      onClick={() => hand(one.id)}
                    >
                      Hand the task to {one.name}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </section>
        </Show>
        <Show when={byHand()}>
          <section class="practice-note by-hand" aria-label="Nobody works on this task">
            <p>
              <strong>Nobody is working on this task but you.</strong> No agent was started for it and nothing is sent
              to a model. The files, the terminal and the changes are yours to work with.
            </p>
            <Show
              when={others().length > 0}
              fallback={<p class="fine">Connect an agent in Settings to hand the task to one later.</p>}
            >
              <div class="actions">
                <For each={(realOthers().length > 0 ? realOthers() : others()).slice(0, 3)}>
                  {(one) => (
                    <button type="button" class="btn small" disabled={setting()} onClick={() => hand(one.id)}>
                      Hand the task to {one.name}
                    </button>
                  )}
                </For>
              </div>
              <p class="fine">
                Handing it over starts nothing yet: the agent starts with your first message to it, and works where you
                worked.
              </p>
            </Show>
            <Show when={problem()}>
              <p class="notice danger" role="alert">
                {problem()}
              </p>
            </Show>
          </section>
        </Show>
        <Show when={teamOpen() || team()}>
          <TeamPanel task={props.task} onClose={() => setTeamOpen(false)} />
        </Show>
        <Show when={since()}>
          {(told) => <WhereStopped task={props.task} since={told()} onHide={() => hideSince(taskId())} />}
        </Show>
        <RuleOffer task={props.task} />
        {/* A block the agent thinks is missing from the plan waits here for a yes or a no. */}
        <PlanProposals task={props.task} />
        <Switch>
          {/* By hand it is nobody's turn and nobody sleeps: none of the cards below is true of such a task. */}
          <Match when={byHand()}>{null}</Match>
          <Match when={sessionState() === 'waiting_permission' && !props.task.info.race}>
            <section class="card pinned">
              <h2>{name()} is waiting for your answer</h2>
              <p>It asked before doing something. The question is at the end of the conversation.</p>
            </section>
          </Match>
          <Match when={sessionState() === 'idle' && work().pausedByTyping}>
            <section class="card pinned">
              <h2>Your turn</h2>
              <p>{name()} paused when you started typing. It will see your edits when it continues.</p>
              <div class="actions">
                <button type="button" class="btn tall primary" onClick={() => send('Continue.')}>
                  Let {name()} continue
                </button>
              </div>
            </section>
          </Match>
          {/* An agent in a terminal says this in the line over its terminal: a card would take the terminal's room. */}
          <Match
            when={sessionState() === 'idle' && !inTerminal() && props.task.feed.length > 0 && !props.task.info.race}
          >
            <section class="card pinned slim">
              <h2>Your turn</h2>
              <p>{name()} finished this turn. Say what to do next.</p>
            </section>
          </Match>
          <Match when={starting()}>
            <section class="card pinned slim">
              <h2>Starting {name()}</h2>
              <p>It is told what was said so far, then gets your message.</p>
            </section>
          </Match>
          <Match when={sessionState() === 'asleep' && inTerminal() && !props.task.info.race}>
            <section class="card pinned">
              <h2>{name()} is not running</h2>
              <p>
                Your next message starts it again in a new terminal and types to it what you said before. What it
                printed in the old terminal is gone.
              </p>
            </section>
          </Match>
          <Match when={sessionState() === 'asleep' && !props.task.info.race}>
            <section class="card pinned slim">
              <h2>No agent is running</h2>
              <p>Everything said so far is kept. Your next message starts {name()} again and tells it what was said.</p>
            </section>
          </Match>
        </Switch>
        {/* In a race the next step is to pick a result: that card stands where the cards above would. */}
        <Show when={props.task.info.race}>
          <PickResult task={props.task} />
        </Show>

        <PreviewPointed task={props.task} agentName={name()} onOpen={showFile} />

        <Show when={inTerminal() && agentTerminal() !== null ? agentTerminal() : null} keyed>
          {(termId) => (
            <section class="agent-terminal" aria-label={`The terminal of ${name()}`}>
              <span class="fine" role="status">
                <Show
                  when={sessionState() === 'idle'}
                  fallback={`${name()} runs here. What you send below is typed into it; you can also type into it yourself.`}
                >
                  <strong>Your turn.</strong> {name()} has gone quiet. It may be done, or it may be asking you
                  something: answer in its terminal, or say what to do next.
                </Show>
              </span>
              <Suspense>
                <TerminalView taskId={taskId()} visible attach={termId} follow quiet />
              </Suspense>
            </section>
          )}
        </Show>

        <div class="feed" classList={{ beside: inTerminal() }} ref={feedEl} onScroll={onScroll}>
          <For each={rows()}>{(row) => (row.kind === 'fold' ? <Fold row={row} /> : item(row.entry, row.lead))}</For>
          <Show when={work().editing}>
            {(editing) => (
              <div class="activity live">
                <Chip agentId="you" short="You" flat />
                <span class="verb">are editing</span>
                <span class="what">{editing().path}</span>
                <span class="muted">line {editing().line}</span>
              </div>
            )}
          </Show>
        </div>

        <section
          class="composer"
          classList={{ aimed: aimedAt() === taskId() }}
          // How a row dragged from the file tree finds the box of its own task.
          data-message-box={taskId()}
          style={{ display: byHand() ? 'none' : undefined }}
          // A file dropped anywhere on the box and what stands around it goes with the message.
          onDragOver={(event) => {
            if (!carriesFiles(event)) return;
            event.preventDefault();
            aimAt(taskId());
          }}
          onDragLeave={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
              aimAt(null);
          }}
          onDrop={onDrop}
        >
          {/* The edge between the conversation and the box: dragged up, the box takes room from the conversation. */}
          <Grip
            name="composer"
            edge="top"
            label="Drag to make the box you type in taller or shorter"
            room={() => (feedEl?.clientHeight ?? 400) + sizeOf('composer') - LEAST_FEED}
          />
          <label for={`msg-${props.task.info.id}`}>Message {name()}</label>
          <Show when={work().quote}>
            {(quote) => (
              <div class="quote">
                <span class="mono grow">
                  {baseName(quote().path)} {linesOf(quote())}
                </span>
                <button type="button" class="btn tiny" onClick={() => setWork(taskId(), { quote: null })}>
                  Leave it out
                </button>
              </div>
            )}
          </Show>
          <PointedChips taskId={taskId()} />
          <PlanAbout taskId={taskId()} />
          <WaitingPictures taskId={taskId()} />
          <WaitingAttached taskId={taskId()} onIntoBox={intoBox} />
          <div class="box">
            {/* The list "@" and "/" open stands over the box; the keyboard stays in the box. */}
            <picker.List />
            <textarea
              ref={boxEl}
              id={`msg-${props.task.info.id}`}
              aria-autocomplete="list"
              aria-controls={picker.isOpen() ? picker.listId : undefined}
              aria-activedescendant={picker.activeId()}
              rows="2"
              style={{ height: `${sizeOf('composer')}px` }}
              placeholder={
                work().quote
                  ? `Ask ${name()} about the code you picked`
                  : work().editing
                    ? `Message ${name()} about ${baseName(work().editing!.path)} line ${work().editing!.line}`
                    : 'Ask a question or say what to do next'
              }
              value={draft()}
              onInput={(event) => {
                setDraft(event.currentTarget.value);
                picker.look();
              }}
              onKeyDown={onKeyDown}
              // The caret may have moved into or out of a word that begins with "@".
              onKeyUp={(event) => ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) && picker.look()}
              onClick={() => picker.look()}
              onBlur={() => picker.close()}
              onPaste={onPaste}
            />
          </div>
          <Show when={problem()}>
            <p class="notice danger" role="alert">
              {problem()}
            </p>
          </Show>
          <Show when={work().unsaved > 0 && canSend()}>
            <span class="fine">Your unsaved edits are saved when you send, so {name()} sees them.</span>
          </Show>
          <Show when={shotToo()}>
            <span class="fine" role="status" aria-label="About the screenshot that goes along">
              {shooting() ? 'Taking the screenshot, then sending.' : `Goes with your message: ${shooter()!.words()}`}
            </span>
          </Show>
          <div class="composer-row">
            <Show when={sessionState() === 'running' || sessionState() === 'waiting_permission'}>
              <button type="button" class="btn ghost" onClick={() => act(() => cancelTurn(props.task.info.id))}>
                Stop this turn
              </button>
            </Show>
            <Show when={modeOption()}>
              {(option) => (
                <OptionSelect
                  option={option()}
                  label={`What ${name()} may do without asking`}
                  busy={setting()}
                  onPick={(value) => pick(option(), value)}
                />
              )}
            </Show>
            <AttachButton task={props.task} agent={takes()} onProjectFile={askForFile} />
            <Show when={shooter()}>
              {(camera) => (
                <button
                  type="button"
                  class="btn ghost shot-too"
                  aria-pressed={shotToo()}
                  disabled={camera().refusal() !== null}
                  title={camera().refusal() ?? camera().words()}
                  onClick={() => setSendsShot(taskId(), !sendsShot(taskId()))}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="2" y="3" width="12" height="10" rx="2" />
                    <path d="M2 11l3.5-3.5L8 10l2.5-2.5L14 11" />
                  </svg>
                  Send a screenshot too
                </button>
              )}
            </Show>
            <span class="grow" />
            <button
              type="button"
              class="btn strong"
              onClick={() => send()}
              disabled={
                !canSend() ||
                starting() ||
                shooting() ||
                (draft().trim() === '' && pictureCount(taskId()) + attachedCount(taskId()) === 0)
              }
            >
              Send
            </button>
          </div>
        </section>
      </Show>
    </aside>
  );
}
