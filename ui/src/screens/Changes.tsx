import { Grip } from '../components/Grip';
import { sizeOf } from '../core/sizes';
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { createStore } from 'solid-js/store';
import { createKept, remember } from '../core/kept';
import { go, taskHref } from '../app/router';
import { ago, Chip } from '../components/bits';
import { RequestCard } from '../components/RequestCard';
import { RemoteBlock, StartGit } from '../components/GitStart';
import { Chevron, PipelineCard, type PipelineBrief } from '../components/PipelineCard';
import { firstTab, tabAfter, tabCount, type ChangesTab } from '../core/changesTabs';
import { CI_WORDS } from '../core/ci';
import { core } from '../core/client';
import type { GitWatch } from '../core/gitstate';
import {
  agentOf,
  isByHand,
  createRequest,
  getRequest,
  gitCommit,
  gitDiff,
  gitPush,
  gitRevert,
  gitRevertCommit,
  gitState,
  gitUndoCommit,
  gitUpdate,
  dismissOverlap,
  listOverlaps,
  sendPrompt,
  state,
  type DiffHunk,
  type DiffLine,
  type FileDiff,
  type GitCommit,
  type GitFile,
  type Overlap,
  type Pick,
  type Span,
  type Task,
} from '../core/store';
import { requestName } from '../core/details';
import { refreshRequests, requests, stageOfTask } from '../core/requests';
import { stageWord } from '../core/stages';
import { openInEditor, saveAll, setWork, workOf } from '../core/work';
import { ChangesTabs, createSpan, SpanCenter, SpanFiles } from './Span';
import { CommittedFiles } from './CommittedFiles';
import { UncommittedFiles } from './UncommittedFiles';
import { changedBy, type Ticked } from '../core/uncommitted';
import { showCommit } from '../core/commits';
import { barOf, changedFileItems, changeItems, commitItems, pressOwn } from '../menus/changes';
import { showMenu } from '../menus/show';

/** As many pushed commits as are listed without asking; more are one line until it is pressed. */
const FEW_PUSHED = 3;
/** As many commits of a branch as the core lists. With that many, the branch may have more. */
const LISTED_COMMITS = 50;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** The name the file picked in a task's Changes view is kept under. */
const pickedKey = (taskId: string) => `task:${taskId}:changes.picked`;

/** Opens the Changes view of a task on one of its files that is not committed. */
export function showChangesOf(taskId: string, path: string) {
  remember(pickedKey(taskId), path);
  setWork(taskId, { changes: 'head' });
  go(taskHref(taskId, 'changes'));
}

/**
 * A button for something that cannot be taken back with one click. The first
 * press asks, the second does it; looking away for a few seconds disarms it.
 */
export function Sure(props: {
  label: string;
  sure: string;
  class?: string;
  disabled?: boolean;
  title?: string;
  /** What the press is about, for a button that stays while that changes. A first press is not carried over. */
  about?: string;
  onSure: () => void;
}): JSX.Element {
  const [armed, setArmed] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  createEffect(
    on(
      () => props.about,
      () => {
        clearTimeout(timer);
        setArmed(false);
      },
      { defer: true },
    ),
  );
  const press = () => {
    clearTimeout(timer);
    if (armed()) {
      setArmed(false);
      props.onSure();
    } else {
      setArmed(true);
      timer = setTimeout(() => setArmed(false), 4000);
    }
  };
  return (
    <button
      type="button"
      class={`${props.class ?? 'btn tiny ghost'} ${armed() ? 'armed' : ''}`}
      disabled={props.disabled}
      title={props.title}
      onClick={press}
    >
      {armed() ? props.sure : props.label}
    </button>
  );
}

/**
 * The items of a list that read the same as before are kept as they were, so
 * what is drawn for them stays as well: a button that waits for its second
 * press does not forget the first one, and the keyboard keeps its place, each
 * time the list is read again.
 */
export function steady<T>(before: T[], now: T[]): T[] {
  const kept = new Map(before.map((item) => [JSON.stringify(item), item]));
  return now.map((item) => kept.get(JSON.stringify(item)) ?? item);
}

/** What is left out of the commit: a whole file, or some of its changes by number. */
type Off = Record<string, 'file' | number[] | undefined>;

/**
 * The Changes view, in three parts along the path of a change. What is not
 * committed: the files, what of them goes into the next commit, and the
 * commit itself. What is committed and not pushed: those commits and the
 * push. What is pushed: the request, what stands before its merge, what was
 * written under it, and the pipeline. The column holds one part at a time;
 * the middle shows what that part changes.
 */
export function ChangesView(props: { task: Task; git: GitWatch }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task, so the id never changes under it
  const taskId = props.task.info.id;
  const agent = () => agentOf(props.task);
  const agentName = () => agent()?.name ?? 'the agent';
  const git = () => props.git.state();

  // The file that was picked and its lines are there at once when the view is opened again.
  const [selected, setSelected] = createKept<string | null>(pickedKey(taskId), null);
  const [diff, setDiff] = createKept<FileDiff | null>(`task:${taskId}:changes.diff`, null);
  const [diffProblem, setDiffProblem] = createSignal<string | null>(null);
  const [off, setOff] = createStore<Off>({});
  const [text, setText] = createSignal('');
  const [touched, setTouched] = createSignal(false);
  /** The message in the box is the one the agent wrote, untouched since. */
  const [wrote, setWrote] = createSignal(false);
  const [after, setAfter] = createSignal<'stop' | 'push' | 'request'>('stop');
  const [host, setHost] = createKept<{ name: string; word: string } | null>(`task:${taskId}:changes.host`, null);
  const [amend, setAmend] = createSignal(false);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  /** How the pipeline of the branch stands, as its card at the foot of the column tells it. */
  const [pipeBrief, setPipeBrief] = createSignal<PipelineBrief | null>(null);
  /** Whether the form that connects a remote repository is open. */
  const [connecting, setConnecting] = createSignal(false);
  /** The pushed commits, under the request: a few are listed, many are one line until asked for. */
  const [pushedChoice, setPushedChoice] = createSignal<boolean | null>(null);
  const pushedOpen = () => pushedChoice() ?? pushed().length <= FEW_PUSHED;
  /** The pushed commits in the line of the branch, on the second part: the newest few, or all of them. */
  const [branchAll, setBranchAll] = createSignal(false);
  let column: HTMLElement | undefined;

  const files = createMemo<GitFile[]>((before) => steady(before, git()?.files ?? []), []);
  const commits = createMemo<GitCommit[]>((before) => steady(before, git()?.commits ?? []), []);
  const hunks = createMemo<DiffHunk[]>(
    (before) => steady(before, diff()?.path === selected() ? diff()!.hunks : []),
    [],
  );
  /** The commits that wait for a push, newest first, and the ones the remote has. */
  const ahead = createMemo(() => commits().filter((made) => !made.pushed));
  const pushed = createMemo(() => commits().filter((made) => made.pushed));
  const request = () => requests[taskId]?.request;
  /** The request a push goes into, while it is open. */
  const openRequest = () => (request()?.state === 'open' ? request() : undefined);

  /**
   * The part on show: the one that was picked, else the first that holds something. Held as a
   * value, so what follows it runs when the part changes and not each time git is read.
   */
  const tab = createMemo((): ChangesTab => {
    const picked = workOf(taskId).changes;
    return picked && picked !== 'visit' ? picked : firstTab(git());
  });
  /** True once the view is left. What was begun here may end after that, and must not move the view that comes next. */
  let left = false;
  onCleanup(() => (left = true));
  /** After something was done the view follows the change: a part left empty gives way to the next that is not. */
  const settle = () => {
    if (!left) setWork(taskId, { changes: tabAfter(tab(), git()) });
  };
  /** What the middle compares in the second and the third part. Nothing while nothing is pushed. */
  const spanOf = (): Span | null =>
    tab() === 'ahead' ? 'ahead' : tab() === 'request' && tabCount('request', git()) > 0 ? 'pushed' : null;
  const span = createSpan(taskId, spanOf);
  // A part that is picked shows what is true now: another program may have changed the files.
  createEffect(on(tab, () => void props.git.reload(), { defer: true }));
  // A commit or a push moves the ends of what is compared without touching a file.
  createEffect(
    on(
      () => `${git()?.commits[0]?.hash}:${git()?.notPushed}`,
      () => void span.load(),
      { defer: true },
    ),
  );
  const newest = () => git()?.commits[0];
  const canAmend = () => Boolean(newest() && !newest()!.pushed);
  const canPush = () => Boolean(git()?.remote);
  /** Before the first commit there is nothing to put a file back to. */
  const canRevert = () => !git()?.noCommits;
  const noRevert = () => (canRevert() ? undefined : 'There is no commit yet to put it back to');
  const revertTitle = (what: string) => noRevert() ?? `Put ${what} back as it is in the last commit`;

  // What the user typed in the code is saved first, so the view shows what they see.
  // Then the view opens on the first part that holds something, unless a link asked for one. From
  // then on the part stays as picked: a change made by somebody else is counted, not jumped to.
  onMount(
    () =>
      void saveAll(taskId)
        .then(() => props.git.reload())
        .then(() => {
          if (!left && workOf(taskId).changes === null) setWork(taskId, { changes: firstTab(git()) });
        }),
  );
  // Left, the view forgets the part: the next time it opens where there is something to look at.
  onCleanup(() => {
    if (workOf(taskId).changes !== 'visit') setWork(taskId, { changes: null });
  });
  onMount(() => void loadOverlaps());

  // Whether the project lives on a host where a request can be opened decides what is offered after a commit.
  onMount(
    () =>
      void getRequest(taskId)
        .then((info) => setHost(info.host))
        .catch(() => setHost(null)),
  );

  // The commit message starts as the task's title, until the user writes their own.
  createEffect(() => {
    if (!touched()) setText(props.task.info.title);
  });
  createEffect(() => {
    if (!canAmend()) setAmend(false);
    if (!canPush() || (after() === 'request' && !host())) setAfter('stop');
    // With a request open, a push goes into it: there is none to open.
    else if (after() === 'request' && openRequest()) setAfter('push');
  });

  // Keep a file selected: the one picked, else the first that changed.
  createEffect(() => {
    const list = files();
    const current = selected();
    if (!current || !list.some((file) => file.path === current)) setSelected(list[0]?.path ?? null);
  });

  let asked = 0;
  const loadDiff = async () => {
    const path = selected();
    const mine = ++asked;
    if (!path) {
      setDiff(null);
      return;
    }
    try {
      const next = await gitDiff(taskId, path);
      if (mine !== asked) return;
      setDiff(next);
      setDiffProblem(null);
    } catch (error) {
      if (mine !== asked) return;
      setDiff(null);
      setDiffProblem(message(error));
    }
  };
  // Read the diff again when another file is picked or the files change on disk.
  createEffect(
    on(
      () => [selected(), git()],
      () => void loadDiff(),
    ),
  );

  // A file that is no longer changed leaves nothing behind in the ticks.
  createEffect(() => {
    const present = new Set(files().map((file) => file.path));
    for (const path of Object.keys(off)) {
      if (!present.has(path)) setOff(path, undefined);
    }
  });

  const offChanges = (path: string): number[] => {
    const state = off[path];
    return Array.isArray(state) ? state : [];
  };
  const fileTicked = (path: string) => off[path] !== 'file';
  const changeTicked = (path: string, index: number) => fileTicked(path) && !offChanges(path).includes(index);
  const tickedChanges = (file: GitFile) => (fileTicked(file.path) ? file.changes - offChanges(file.path).length : 0);

  const toggleFile = (path: string) => setOff(path, fileTicked(path) ? 'file' : undefined);
  /** How much of a file goes into the commit. */
  const fileTick = (path: string): Ticked =>
    !fileTicked(path) ? 'none' : offChanges(path).length > 0 ? 'some' : 'all';
  /** Puts files into the commit whole, or leaves them out, as the box of a folder does. */
  const tickFiles = (paths: string[], into: boolean) =>
    batch(() => {
      for (const path of paths) setOff(path, into ? undefined : 'file');
    });
  /** What all the files that are not committed add and take away. */
  const lines = () =>
    files().reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), {
      added: 0,
      removed: 0,
    });
  const toggleChange = (file: GitFile, index: number) => {
    const without = changeTicked(file.path, index)
      ? [...offChanges(file.path), index]
      : offChanges(file.path).filter((n) => n !== index);
    // Every change unticked is the same as the file unticked.
    setOff(file.path, without.length >= file.changes ? 'file' : without.length === 0 ? undefined : without);
  };

  const picks = createMemo<Pick[]>(() =>
    files().flatMap((file) => {
      if (!fileTicked(file.path)) return [];
      const left = offChanges(file.path);
      if (left.length === 0) return [{ path: file.path }];
      return [
        {
          path: file.path,
          changes: Array.from({ length: file.changes }, (_, i) => i).filter((i) => !left.includes(i)),
        },
      ];
    }),
  );

  /** Does something. After it the view follows the change, or goes to `next` when that is asked and it went well. */
  const act = async (name: string, work: () => Promise<unknown>, next?: ChangesTab) => {
    if (busy()) return;
    setBusy(name);
    setProblem(null);
    const from = tab();
    let done = false;
    try {
      await work();
      done = true;
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(null);
      // The state is read here, not left to the watcher: a reading that was already on its way
      // would be the one from before, and the view would follow a change that is not in it yet.
      try {
        props.git.show(await gitState(taskId));
      } catch {
        void props.git.reload();
      }
      // Somebody who went to another part meanwhile is left where they went.
      if (tab() === from) {
        if (done && next && !left) setWork(taskId, { changes: next });
        else settle();
      }
    }
  };

  /**
   * Pushes the commits that wait. Then `open` opens a request for them, said as the commits say it;
   * `show` shows the request they went to, in the third part.
   */
  const push = (then: 'stay' | 'open' | 'show') =>
    act(
      then === 'stay' ? 'push' : `push-${then}`,
      // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
      async () => {
        await gitPush(taskId);
        if (then !== 'open') return;
        const info = await getRequest(taskId, true);
        if (!info.request)
          await createRequest(taskId, info.defaults?.title ?? props.task.info.title, info.defaults?.body ?? '');
        void refreshRequests();
      },
      then === 'show' ? 'request' : undefined,
    );
  const showPipeline = () => {
    setWork(taskId, { changes: 'request' });
    setTimeout(
      () => column?.querySelector('section.pipeline')?.scrollIntoView({ block: 'start', behavior: 'smooth' }),
      0,
    );
  };

  const commit = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act('commit', async () => {
      // What to do after the commit is read once, at the press. While the commit runs the
      // view reads the git state again, and for a moment that can reset the choice on screen.
      const then = after();
      const next = await gitCommit(taskId, text(), picks(), { amend: amend(), push: then !== 'stop' });
      props.git.show(next);
      if (then === 'request') {
        // The request says what the commits say, as written by the core from the commits and the issue.
        const info = await getRequest(taskId, true);
        if (!info.request) await createRequest(taskId, info.defaults?.title ?? text(), info.defaults?.body ?? '');
      }
      setTouched(false);
      setWrote(false);
      setAmend(false);
    });

  const commitLabel = () => {
    const count = picks().length;
    const what = amend() ? `Add ${plural(count, 'file')} to the last commit` : `Commit ${plural(count, 'file')}`;
    if (after() === 'request') return `${what}, push and open a ${host()?.word ?? 'merge request'}`;
    return after() === 'push' ? `${what} and push` : what;
  };

  const who = (hunk: DiffHunk) => {
    switch (hunk.who) {
      case 'agent':
        return `, written by ${agentName()}`;
      case 'you':
        return ', written by you';
      case 'both':
        return `, written by ${agentName()} and you`;
      default:
        return '';
    }
  };
  // ----- lines that another open task changes too -----
  const [overlaps, setOverlaps] = createKept<Overlap[]>(`task:${taskId}:changes.overlaps`, []);
  /** The overlaps were read, so none means none, not "not known". */
  const [overlapsRead, setOverlapsRead] = createSignal(false);
  const loadOverlaps = async () => {
    try {
      setOverlaps((await listOverlaps(taskId)).overlaps);
      setOverlapsRead(true);
    } catch {
      // Finding overlaps is a help, not a need: without it the view works as before.
      setOverlapsRead(false);
    }
  };
  const otherShort = (agentId: string) => state.agents.find((one) => one.id === agentId)?.short ?? '··';
  const otherStage = (id: string) => {
    const other = state.tasks[id];
    return other ? stageWord(stageOfTask(other)) : '';
  };
  const canAsk = () => props.task.info.state === 'idle' || props.task.info.state === 'asleep';
  const combinePrompt = (overlap: Overlap) =>
    `Another task, “${overlap.task.title}”, changes the same place of \`${overlap.path}\`, around line ${overlap.line}.\n\n` +
    `This task has there:\n\n\`\`\`\n${overlap.mine.join('\n')}\n\`\`\`\n\n` +
    `The other task has there:\n\n\`\`\`\n${overlap.theirs.join('\n')}\n\`\`\`\n\n` +
    `Change \`${overlap.path}\` here so that both changes are kept, if they do not contradict each other. If they do, change nothing and say why.`;

  // ----- a commit message written by the agent -----
  /** The length of the conversation when the agent was asked; `null` when nothing is awaited. */
  const [awaited, setAwaited] = createSignal<number | null>(null);
  const askForMessage = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act('message', async () => {
      const names = files()
        .filter((file) => fileTicked(file.path))
        .map((file) => `\`${file.path}\``)
        .slice(0, 30)
        .join(', ');
      setAwaited(props.task.feed.length);
      try {
        await sendPrompt(
          taskId,
          `Look at what is not committed in ${names || 'this task'} and write a commit message for it. ` +
            'Answer with the commit message only: one line of at most 72 characters, then, if it helps, an empty line and a few lines on why. Leave every file as it is.',
        );
      } catch (error) {
        setAwaited(null);
        throw error;
      }
    });
  // When that turn has ended, what the agent said last is the message.
  createEffect(() => {
    const from = awaited();
    if (from === null) return;
    const since = props.task.feed.slice(from);
    const asked = since.findIndex((entry) => entry.kind === 'user');
    if (asked < 0) return;
    const after = since.slice(asked + 1);
    // The turn is over when the task is at rest again with something said: an answer, or why there is none.
    const atRest = props.task.info.state === 'idle' || props.task.info.state === 'asleep';
    const said = after.findLast((entry) => entry.kind === 'agent');
    const failed = after.some((entry) => entry.kind === 'notice');
    if (!atRest || (!said && !failed)) return;
    if (said && said.kind === 'agent') {
      // Agents like to wrap such an answer in a code fence; the message is what is inside.
      const message = said.text
        .trim()
        .replace(/^```[a-z]*\n?/, '')
        .replace(/\n?```$/, '')
        .trim();
      if (message) {
        setText(message);
        setTouched(true);
        setWrote(true);
      }
    }
    setAwaited(null);
  });

  /** What is said under the message: who wrote it, or that it is being written. */
  const messageHint = () => {
    if (awaited() !== null) return `${agentName()} is writing it`;
    if (wrote()) return `${agentName()} wrote it from the changes. Edit it freely.`;
    return touched() ? '' : "Taken from the task's title. Edit it freely.";
  };

  const where = (hunk: DiffHunk) =>
    hunk.fromLine === hunk.toLine ? `Line ${hunk.fromLine}` : `Lines ${hunk.fromLine} to ${hunk.toLine}`;

  /** Who changed each file, by the marks of who wrote its lines since the last review. */
  const changers = createMemo(() => new Map(props.task.changed.map((file) => [file.path, changedBy(file)])));

  /** Asks the agent about one line of the diff: the line goes along with the next message. */
  const ask = (path: string, line: number, lineText: string) => {
    setWork(taskId, { quote: { path, fromLine: line, toLine: line, text: lineText } });
    document.getElementById(`msg-${taskId}`)?.focus();
  };

  const showInEditor = (path: string, line?: number) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line), 0);
  };

  // ----- what a right click offers: the buttons of the row it lands on -----
  const fileMenu = (event: MouseEvent, file: GitFile) => {
    const row = event.currentTarget as Element;
    showMenu(
      event,
      changedFileItems(
        file,
        {
          cwd: props.task.info.cwd,
          selected: file.path === selected(),
          ticked: fileTicked(file.path),
          busy: Boolean(busy()),
          noRevert: noRevert(),
        },
        {
          show: () => setSelected(file.path),
          openInEditor: () => showInEditor(file.path),
          tick: () => toggleFile(file.path),
          askRevert: () => pressOwn(row),
        },
      ),
      file.path,
    );
  };
  /** On a change of the file on show, or on one of its lines. */
  const changeMenu = (event: MouseEvent, hunk: DiffHunk, line: DiffLine | null) => {
    const path = selected();
    const file = files().find((entry) => entry.path === path);
    if (!path || !file) return;
    const bar = barOf(event.currentTarget as Element);
    const lineNo = line ? (line.newNo ?? line.oldNo ?? 1) : hunk.fromLine;
    showMenu(
      event,
      changeItems(
        {
          ticked: changeTicked(path, hunk.index),
          busy: Boolean(busy()),
          agentName: agentName(),
          byHand: isByHand(props.task),
          line: line ? { text: line.text, deleted: line.kind === 'remove' } : null,
          opens: file.kind !== 'deleted',
          noRevert: noRevert(),
        },
        {
          tick: () => toggleChange(file, hunk.index),
          openInEditor: () => showInEditor(path, lineNo),
          ask: () => line && ask(path, lineNo, line.text),
          askRevert: () => pressOwn(bar),
        },
      ),
      `${where(hunk)} of ${path}`,
    );
  };
  /**
   * Shows one commit in place of the view. Back from it, the view opens on the part the commit was
   * picked in: the view forgets its part when it is left, and is told it again here.
   */
  const openCommit = (hash: string) => {
    const from = tab();
    showCommit(taskId, hash);
    queueMicrotask(() => {
      if (workOf(taskId).changes === null) setWork(taskId, { changes: from });
    });
  };
  const commitMenu = (event: MouseEvent, made: GitCommit, newest: boolean) => {
    const row = event.currentTarget as Element;
    showMenu(
      event,
      commitItems(
        made,
        { busy: Boolean(busy()), newest },
        { show: () => openCommit(made.hash), pressOwn: () => pressOwn(row) },
      ),
      made.subject,
    );
  };

  /** A pushed commit in the line of the branch: it is looked at and copied here; it is reverted under the request. */
  const pushedMenu = (event: MouseEvent, made: GitCommit) =>
    showMenu(
      event,
      commitItems(
        made,
        { busy: Boolean(busy()), newest: false },
        { show: () => openCommit(made.hash), pressOwn: () => null },
      ).filter((item) => item.group !== 'danger'),
      made.subject,
    );

  // ----- the second part: what waits for a push -----
  const one = () => ahead().length === 1;
  /** The commits of the branch, in words: how many, and since what. */
  const branchCount = () => {
    const count = commits().length;
    const many = count >= LISTED_COMMITS ? `${count} or more commits` : plural(count, 'commit');
    return git()?.base ? `${many} since ${git()!.base}` : many;
  };
  /** The pushed commits listed in the line of the branch. */
  const branchPushed = () => (branchAll() ? pushed() : pushed().slice(0, FEW_PUSHED));
  /** What the commits that wait for a push add and take away, over all their files. */
  const aheadLines = () =>
    (span.files() ?? []).reduce(
      (sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }),
      { added: 0, removed: 0 },
    );
  /** What the middle compares, said at its foot. */
  const aheadFoot = () => {
    const what = one() ? 'What the commit that is not pushed changes' : 'What the commits that are not pushed change';
    if (pushed().length > 0) return `${what}, compared with what is pushed.`;
    return git()?.base ? `${what}, compared with where the branch left ${git()!.base}.` : `${what}.`;
  };

  // Other windows may change the same task; the core tells every one of them.
  onMount(() => {
    const stop = core.onEvent((event) => {
      if (event.event === 'git.changed' && event.data.taskId === taskId) void loadDiff();
      // Another task of the project may have moved too; its changes are read from disk each time.
      if (event.event === 'git.changed' || event.event === 'review.changed') void loadOverlaps();
    });
    onCleanup(stop);
  });

  return (
    <Show
      when={git()}
      fallback={
        <section class="center">
          {/* A task without a branch works in a folder without git: there git can be started. */}
          <Show
            when={props.git.problem() && !props.task.info.branch}
            fallback={
              <div class="center-note">
                <h2>{props.git.problem() ? 'Nothing to commit here' : 'Reading the changes'}</h2>
                <p>{props.git.problem()}</p>
              </div>
            }
          >
            <StartGit taskId={taskId} why={props.git.problem() ?? ''} onStarted={props.git.show} />
          </Show>
        </section>
      }
    >
      {(state) => (
        <>
          <section
            class="git"
            aria-label="Git: what goes in, commit, push"
            ref={column}
            style={{ flex: `0 0 ${sizeOf('changes')}px` }}
          >
            <ChangesTabs taskId={taskId} git={state()} tab={tab()} pipeline={pipeBrief()?.state} />
            <div class="git-branch">
              <span class="mono">{state().branch ?? 'no branch'}</span>
              <Show
                when={state().base && state().baseAhead > 0}
                fallback={
                  <span class="grow fine" classList={{ 'git-even': Boolean(state().base) }}>
                    {state().base ? `up to date with ${state().base}` : ''}
                  </span>
                }
              >
                <span class="grow fine">
                  {state().base} has {plural(state().baseAhead, 'new commit')}
                </span>
                <button
                  type="button"
                  class="btn tiny"
                  disabled={Boolean(busy())}
                  onClick={() => act('update', () => gitUpdate(taskId))}
                >
                  {busy() === 'update' ? 'Updating' : `Update from ${state().base}`}
                </button>
              </Show>
            </div>
            {/* How the pipeline stands, said here because its card is in the third part. */}
            <Show when={tab() !== 'request' && pipeBrief()}>
              {(brief) => (
                <button type="button" class="pipe-brief" title="Show the pipeline" onClick={showPipeline}>
                  <span class={`pipe-dot ${brief().state}`} aria-hidden="true" />
                  <span>
                    Pipeline {CI_WORDS[brief().state]}: {brief().words}
                  </span>
                </button>
              )}
            </Show>

            <Show when={problem()}>
              <p class="banner danger flush" role="alert">
                <span class="grow">{problem()}</span>
                <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
                  Dismiss
                </button>
              </p>
            </Show>
            {/* Without a remote, connecting one is offered on every part; with one, in the card of the push. */}
            <Show when={!state().remote || (connecting() && tab() !== 'ahead')}>
              <RemoteBlock
                taskId={taskId}
                git={state()}
                open={connecting()}
                setOpen={setConnecting}
                onChanged={props.git.show}
              />
            </Show>

            <div class="git-tab" hidden={tab() !== 'head'}>
              {/* The commit first: what it holds, its message, what happens after it, and the button. */}
              <Show when={files().length > 0 || amend()}>
                <section class="uncommitted-card" aria-labelledby={`uncommitted-${taskId}`}>
                  <div class="uncommitted-words">
                    <div class="uncommitted-top">
                      <h2 id={`uncommitted-${taskId}`}>
                        {files().length === 0
                          ? 'Nothing new to commit'
                          : `${plural(files().length, 'file')} ${files().length === 1 ? 'is' : 'are'} not committed`}
                      </h2>
                      <Show when={lines().added + lines().removed > 0}>
                        <span class="mono small">
                          <Show when={lines().added > 0}>
                            <span class="plus">+{lines().added}</span>{' '}
                          </Show>
                          <Show when={lines().removed > 0}>
                            <span class="minus">−{lines().removed}</span>
                          </Show>
                        </span>
                      </Show>
                    </div>
                    <Show when={files().length > 0}>
                      <p class="uncommitted-why">
                        {files().length === 1 ? 'It is' : 'They are'} not on the branch until you commit{' '}
                        {files().length === 1 ? 'it' : 'them'}.
                      </p>
                    </Show>
                    <Show when={state().noCommits && files().length > 0}>
                      <p class="fine">Git was just started here: there is no commit yet, and the first one is yours.</p>
                    </Show>
                  </div>

                  <div class="uncommitted-message">
                    <div class="uncommitted-line">
                      <label class="uncommitted-label grow" for={`commit-${taskId}`}>
                        Message
                      </label>
                      {/* Worked on by hand, the task has nobody to ask. */}
                      <Show when={!isByHand(props.task)}>
                        <button
                          type="button"
                          class="btn tiny ghost"
                          disabled={Boolean(busy()) || !canAsk() || awaited() !== null}
                          title={`${agentName()} reads the changes and writes the message. It is a turn of the conversation.`}
                          onClick={() => void askForMessage()}
                        >
                          Ask {agentName()} to write it
                        </button>
                      </Show>
                    </div>
                    <textarea
                      id={`commit-${taskId}`}
                      aria-label="Commit message"
                      class="git-message"
                      rows="2"
                      value={text()}
                      onInput={(event) => {
                        setTouched(true);
                        setWrote(false);
                        setText(event.currentTarget.value);
                      }}
                    />
                    <Show when={messageHint()}>
                      <span class="fine">{messageHint()}</span>
                    </Show>
                  </div>

                  <fieldset class="uncommitted-after">
                    <legend class="uncommitted-label">After the commit</legend>
                    <div class="uncommitted-choice">
                      <label>
                        <input
                          type="radio"
                          name={`after-${taskId}`}
                          checked={after() === 'stop'}
                          aria-describedby={`after-stop-${taskId}`}
                          onChange={() => setAfter('stop')}
                        />
                        Stop there
                      </label>
                      <span class="fine" id={`after-stop-${taskId}`}>
                        stays on this computer
                      </span>
                    </div>
                    <div class="uncommitted-choice" classList={{ dim: !canPush() }}>
                      <label>
                        <input
                          type="radio"
                          name={`after-${taskId}`}
                          checked={after() === 'push'}
                          disabled={!canPush()}
                          aria-describedby={`after-push-${taskId}`}
                          onChange={() => setAfter('push')}
                        />
                        Push
                      </label>
                      <span class="fine" id={`after-push-${taskId}`}>
                        {!canPush()
                          ? 'this project has no remote'
                          : openRequest()
                            ? `goes into ${requestName(openRequest()!)}`
                            : `to ${state().remote}`}
                      </span>
                    </div>
                    <Show when={canPush() && host()}>
                      <div class="uncommitted-choice" classList={{ dim: Boolean(openRequest()) }}>
                        <label>
                          <input
                            type="radio"
                            name={`after-${taskId}`}
                            checked={after() === 'request'}
                            disabled={Boolean(openRequest())}
                            aria-describedby={openRequest() ? `after-request-${taskId}` : undefined}
                            onChange={() => setAfter('request')}
                          />
                          Push and open a {host()!.word}
                        </label>
                        <Show when={openRequest()}>
                          {(open) => (
                            <span class="fine" id={`after-request-${taskId}`}>
                              {requestName(open())} is open
                            </span>
                          )}
                        </Show>
                      </div>
                    </Show>
                  </fieldset>

                  <div class="uncommitted-go">
                    <button
                      type="button"
                      class="btn primary tall"
                      disabled={Boolean(busy()) || picks().length === 0 || text().trim() === ''}
                      onClick={commit}
                    >
                      {busy() === 'commit' ? 'Committing' : commitLabel()}
                    </button>
                    <label class="git-amend" classList={{ dim: !canAmend() }}>
                      <input
                        type="checkbox"
                        checked={amend()}
                        disabled={!canAmend()}
                        onChange={(event) => setAmend(event.currentTarget.checked)}
                      />
                      Add to the last commit, not a new one
                    </label>
                  </div>
                </section>
              </Show>

              {/* The files, by who changed them, each with its box for the commit. */}
              <Show
                when={files().length > 0}
                fallback={
                  <section class="uncommitted-files" aria-label="The files that are not committed">
                    <p class="fine">Everything is committed.</p>
                  </section>
                }
              >
                <UncommittedFiles
                  taskId={taskId}
                  files={files()}
                  who={(path) => changers().get(path) ?? 'unmarked'}
                  agent={{ id: props.task.info.agentId, short: agent()?.short ?? 'Ag', name: agentName() }}
                  selected={selected()}
                  onShow={setSelected}
                  ticked={fileTick}
                  changesIn={tickedChanges}
                  onTick={tickFiles}
                  revert={(file) => (
                    <Sure
                      label="Revert"
                      sure="Really revert?"
                      disabled={Boolean(busy()) || !canRevert()}
                      title={revertTitle(file.path)}
                      onSure={() => act('revert', () => gitRevert(taskId, file.path))}
                    />
                  )}
                  onMenu={fileMenu}
                />
              </Show>

              {/* Whether another open task changes the same lines, and if one does, which and where. */}
              <Show when={files().length > 0 && overlapsRead() && overlaps().length === 0}>
                <p class="uncommitted-alone">
                  <span class="uncommitted-ok" aria-hidden="true">
                    ✓
                  </span>
                  No other task changes these lines
                </p>
              </Show>
              <For each={overlaps()}>
                {(overlap) => (
                  <section class="card overlap" aria-label={`Overlap in ${overlap.path}`}>
                    <h2>Another task changes the same {overlap.mine.length > 1 ? 'lines' : 'line'}</h2>
                    <p>
                      <button type="button" class="link mono" onClick={() => setSelected(overlap.path)}>
                        {overlap.path}
                      </button>
                      , line {overlap.line}, is also changed in:
                    </p>
                    <a class="overlap-task" href={taskHref(overlap.task.id, 'changes')}>
                      <Chip agentId={overlap.task.agentId} short={otherShort(overlap.task.agentId)} flat />
                      <span class="grow">{overlap.task.title}</span>
                      <span class="fine">{otherStage(overlap.task.id)}</span>
                    </a>
                    <Show
                      when={overlap.theirs.length > 0}
                      fallback={<p class="fine">That task takes these lines out.</p>}
                    >
                      <span class="fine">Their line {overlap.theirLine}</span>
                      <pre class="overlap-lines">{overlap.theirs.join('\n')}</pre>
                    </Show>
                    <p class="fine">Whichever merges second gets the conflict. You can commit as it is.</p>
                    <div class="actions">
                      <button
                        type="button"
                        class="btn small"
                        disabled={Boolean(busy()) || !canAsk()}
                        onClick={() => act('combine', () => sendPrompt(taskId, combinePrompt(overlap)))}
                      >
                        Ask {agentName()} to combine them
                      </button>
                      <button
                        type="button"
                        class="btn small ghost"
                        disabled={Boolean(busy())}
                        onClick={() => act('dismiss', () => dismissOverlap(taskId, overlap.mark).then(loadOverlaps))}
                      >
                        Not a problem
                      </button>
                    </div>
                  </section>
                )}
              </For>
            </div>
            <div class="git-tab" hidden={tab() !== 'ahead'}>
              {/* What waits for a push, and the push; under it the whole branch, and what the push sends. */}
              <section class="committed-push" aria-labelledby={`push-${taskId}`}>
                <Show
                  when={ahead().length > 0}
                  fallback={
                    <div class="committed-words">
                      <h2 id={`push-${taskId}`}>Nothing waits for a push</h2>
                      <p>
                        {pushed().length > 0
                          ? 'Every commit is pushed.'
                          : `No commits yet${state().base ? ` since ${state().base}` : ''}.`}
                      </p>
                    </div>
                  }
                >
                  <div class="committed-top">
                    <span class="committed-badge">Not pushed</span>
                    <Show when={one()}>
                      <span class="mono fine">{ahead()[0]!.short}</span>
                    </Show>
                  </div>
                  <div class="committed-words">
                    <h2 id={`push-${taskId}`}>
                      {plural(ahead().length, 'commit')} {one() ? 'waits' : 'wait'} for a push
                    </h2>
                    <p>
                      {!canPush()
                        ? `There is no remote to push ${one() ? 'it' : 'them'} to.`
                        : `${one() ? 'It is' : 'They are'} not on ${state().remote} yet.` +
                          (request() ? ` A push adds ${one() ? 'it' : 'them'} to ${requestName(request()!)}.` : '')}
                    </p>
                  </div>
                  <Show
                    when={canPush()}
                    fallback={
                      <Show when={!connecting()}>
                        <div class="committed-actions">
                          <button type="button" class="btn" onClick={() => setConnecting(true)}>
                            Connect a remote repository
                          </button>
                        </div>
                      </Show>
                    }
                  >
                    <div class="committed-actions">
                      <button
                        type="button"
                        class="btn primary"
                        disabled={Boolean(busy())}
                        onClick={() => void push('stay')}
                      >
                        {busy() === 'push' ? 'Pushing' : 'Push'}
                      </button>
                      <Show when={request()}>
                        {(open) => (
                          <button
                            type="button"
                            class="btn"
                            disabled={Boolean(busy())}
                            onClick={() => void push('show')}
                          >
                            {busy() === 'push-show' ? 'Pushing' : `Push, then open ${requestName(open())}`}
                          </button>
                        )}
                      </Show>
                      <Show when={host() && !request()}>
                        <button type="button" class="btn" disabled={Boolean(busy())} onClick={() => void push('open')}>
                          {busy() === 'push-open' ? 'Opening' : `Push and open a ${host()!.word}`}
                        </button>
                      </Show>
                    </div>
                  </Show>
                </Show>
                {/* Where pushes go, and the way to change it. Without a remote it is offered on every part, above. */}
                <Show when={state().remote && tab() === 'ahead'}>
                  <RemoteBlock
                    taskId={taskId}
                    git={state()}
                    open={connecting()}
                    setOpen={setConnecting}
                    onChanged={props.git.show}
                  />
                </Show>
              </section>

              <Show when={commits().length > 0}>
                <section class="committed-block committed-branch" aria-labelledby={`branch-${taskId}`}>
                  <h3 id={`branch-${taskId}`} class="committed-label">
                    This branch <span>· {branchCount()}</span>
                  </h3>
                  <ol>
                    <For each={ahead()}>
                      {(made, index) => (
                        <li class="git-commit" onContextMenu={(event) => commitMenu(event, made, index() === 0)}>
                          <span class="committed-mark" role="img" aria-label="Not pushed" />
                          <button
                            type="button"
                            class="committed-open"
                            title={`Show what it changed: ${made.subject}`}
                            onClick={() => openCommit(made.hash)}
                          >
                            <span class="subject">{made.subject}</span>
                            <span class="git-commit-meta">
                              <span class="mono">{made.short}</span>
                              <span>
                                {made.author}, {ago(made.at)}
                                {made.files === undefined ? '' : ` · ${plural(made.files, 'file')}`}
                              </span>
                            </span>
                          </button>
                          {/* Only the newest can be taken off; the ones under it wait until it is. */}
                          <Show when={index() === 0}>
                            <button
                              type="button"
                              class="btn tiny"
                              disabled={Boolean(busy())}
                              title="Take the commit off the branch and keep its changes in the files"
                              onClick={() => act('undo', () => gitUndoCommit(taskId, made.hash))}
                            >
                              Undo
                            </button>
                          </Show>
                        </li>
                      )}
                    </For>
                    <Show when={pushed().length > 0}>
                      <li class="committed-split">
                        <span class="committed-label">Pushed</span>
                        <Show when={request()}>{(open) => <span class="fine">in {requestName(open())}</span>}</Show>
                      </li>
                      <For each={branchPushed()}>
                        {(made) => (
                          <li class="committed-pushed" onContextMenu={(event) => pushedMenu(event, made)}>
                            <span class="committed-mark done" role="img" aria-label="Pushed">
                              ✓
                            </span>
                            <button
                              type="button"
                              class="committed-open"
                              title={`Show what it changed: ${made.subject}`}
                              onClick={() => openCommit(made.hash)}
                            >
                              <span class="subject">{made.subject}</span>
                              <span class="git-commit-meta">
                                <span class="mono">{made.short}</span>
                                <span>
                                  {made.author}, {ago(made.at)}
                                </span>
                              </span>
                            </button>
                          </li>
                        )}
                      </For>
                      <Show when={pushed().length > FEW_PUSHED}>
                        <li class="committed-more">
                          <button
                            type="button"
                            class="btn tiny ghost"
                            aria-expanded={branchAll()}
                            onClick={() => setBranchAll(!branchAll())}
                          >
                            {branchAll() ? 'Show fewer' : `Show ${pushed().length - FEW_PUSHED} more pushed`}
                          </button>
                        </li>
                      </Show>
                    </Show>
                    <Show when={state().base && commits().length < LISTED_COMMITS}>
                      <li class="committed-start">
                        <span class="committed-mark start" aria-hidden="true" />
                        <span class="fine">
                          Started from <span class="mono">{state().base}</span>
                        </span>
                      </li>
                    </Show>
                  </ol>
                </section>
              </Show>

              <Show when={ahead().length > 0}>
                <CommittedFiles
                  taskId={taskId}
                  span={span}
                  title={one() ? 'What it changes' : 'What they change'}
                  none={one() ? 'This commit changes no file.' : 'These commits change no file.'}
                />
              </Show>
            </div>

            <div class="git-tab" hidden={tab() !== 'request'}>
              <RequestCard
                task={props.task}
                commits={state().commits.length}
                overlaps={overlaps().length}
                onChanged={() => void props.git.reload()}
              >
                <PipelineCard
                  task={props.task}
                  pushes={`${state().commits.length}:${state().notPushed}`}
                  onBrief={setPipeBrief}
                />
                {/* What is pushed is history: one line until it is asked for. */}
                <section class="git-block mr-pushed" aria-label="Pushed">
                  <div class="git-head">
                    <h2 class="pane-title grow">Pushed</h2>
                    <Show
                      when={pushed().length > 0}
                      fallback={
                        <span class="fine">
                          {canPush() ? 'Nothing is pushed yet.' : 'There is no remote, so nothing can be pushed.'}
                        </span>
                      }
                    >
                      <button
                        type="button"
                        class="btn tiny ghost"
                        aria-expanded={pushedOpen()}
                        onClick={() => setPushedChoice(!pushedOpen())}
                      >
                        {plural(pushed().length, 'commit')}
                        <Chevron down={pushedOpen()} />
                      </button>
                    </Show>
                  </div>
                  <Show when={pushedOpen()}>
                    <For each={pushed()}>
                      {(made) => (
                        <div class="git-commit" onContextMenu={(event) => commitMenu(event, made, false)}>
                          <div class="grow">
                            <span class="subject">{made.subject}</span>
                            <span class="git-commit-meta">
                              <span class="mono">{made.short}</span>
                              <span>
                                {made.author}, {ago(made.at)}
                              </span>
                            </span>
                          </div>
                          <Sure
                            label="Revert"
                            sure="Really revert?"
                            disabled={Boolean(busy())}
                            title="Add a new commit that takes this one back"
                            onSure={() => act('revert-commit', () => gitRevertCommit(taskId, made.hash))}
                          />
                        </div>
                      )}
                    </For>
                  </Show>
                </section>
                <Show when={pushedOpen()}>
                  <Show when={pushed().length > 0}>
                    <SpanFiles
                      span={span}
                      title="What is pushed changes"
                      none="No file differs from where the branch started."
                    />
                  </Show>
                </Show>
              </RequestCard>
            </div>
          </section>
          <Grip name="changes" edge="right" label="Drag to make the column of changes wider or narrower" />

          <Show
            when={tab() === 'head'}
            fallback={
              <Show
                when={tab() === 'ahead'}
                fallback={
                  <SpanCenter
                    taskId={taskId}
                    span={span}
                    title={request() ? `In ${requestName(request()!)}` : 'Pushed'}
                    beside={
                      <Show when={state().base && pushed().length > 0}>
                        <span class="fine">compared with where the branch left {state().base}</span>
                      </Show>
                    }
                    none={pushed().length === 0 ? 'Nothing is pushed yet.' : 'What is pushed changes no file.'}
                    foot="What is pushed: what a reviewer sees."
                  />
                }
              >
                <SpanCenter
                  taskId={taskId}
                  span={span}
                  title="Committed, not pushed"
                  beside={
                    <Show when={ahead().length > 0}>
                      <span class="fine">
                        {plural(ahead().length, 'commit')}
                        {span.files() ? ` · ${plural(span.files()!.length, 'file')}` : ''}
                      </span>
                      <Show when={aheadLines().added + aheadLines().removed > 0}>
                        <span class="mono small">
                          <Show when={aheadLines().added > 0}>
                            <span class="plus">+{aheadLines().added}</span>{' '}
                          </Show>
                          <Show when={aheadLines().removed > 0}>
                            <span class="minus">−{aheadLines().removed}</span>
                          </Show>
                        </span>
                      </Show>
                    </Show>
                  }
                  none={ahead().length === 0 ? 'Nothing waits for a push.' : 'These commits change no file.'}
                  foot={aheadFoot()}
                  counted={false}
                />
              </Show>
            }
          >
            <section class="center">
              <Show
                when={selected()}
                fallback={
                  <div class="center-note">
                    <h2>Nothing to show</h2>
                    <p>There are no changes that are not committed.</p>
                  </div>
                }
              >
                {(path) => {
                  const file = () => files().find((entry) => entry.path === path());
                  return (
                    <>
                      <div class="diff-head">
                        <h2 class="mono">{path()}</h2>
                        <Show when={file()}>
                          {(info) => (
                            <>
                              <span class="mono small">
                                <Show when={info().added > 0}>
                                  <span class="plus">+{info().added}</span>{' '}
                                </Show>
                                <Show when={info().removed > 0}>
                                  <span class="minus">−{info().removed}</span>
                                </Show>
                              </span>
                              <span class="fine">
                                {plural(info().changes, 'change')},{' '}
                                {tickedChanges(info()) === info().changes
                                  ? info().changes === 1
                                    ? 'in the commit'
                                    : 'all in the commit'
                                  : tickedChanges(info()) === 0
                                    ? 'not in the commit'
                                    : `${tickedChanges(info())} in the commit`}
                              </span>
                            </>
                          )}
                        </Show>
                        <span class="grow" />
                        <Show when={file()?.kind !== 'deleted'}>
                          <button
                            type="button"
                            class="btn small ghost"
                            onClick={() => showInEditor(path(), diff()?.hunks[0]?.fromLine)}
                          >
                            Open in the editor
                          </button>
                        </Show>
                        <Sure
                          class="btn small ghost"
                          label="Revert this file"
                          about={path()}
                          sure="Really revert?"
                          disabled={Boolean(busy()) || !canRevert()}
                          title={canRevert() ? undefined : revertTitle(path())}
                          onSure={() => act('revert', () => gitRevert(taskId, path()))}
                        />
                      </div>

                      <div class="diff-body">
                        <Show when={diffProblem()}>
                          <p class="diff-note">{diffProblem()}</p>
                        </Show>
                        <Show when={diff()?.binary}>
                          <p class="diff-note">
                            This file is not text, or is too large to show. It can be committed or reverted whole.
                          </p>
                        </Show>
                        <Show when={diff() && !diff()!.binary && diff()!.hunks.length === 0}>
                          <p class="diff-note">
                            {diff()!.kind === 'added'
                              ? 'A new, empty file.'
                              : 'Only the file itself changed, not its lines.'}
                          </p>
                        </Show>
                        <For each={hunks()}>
                          {(hunk) => (
                            <>
                              <div class="hunk-bar" onContextMenu={(event) => changeMenu(event, hunk, null)}>
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={changeTicked(path(), hunk.index)}
                                    disabled={!file()}
                                    onChange={() => file() && toggleChange(file()!, hunk.index)}
                                  />
                                  In the commit
                                </label>
                                <span>
                                  {where(hunk)}
                                  {who(hunk)}
                                </span>
                                <span class="grow" />
                                <Sure
                                  label="Revert this change"
                                  sure="Really revert?"
                                  disabled={Boolean(busy()) || !canRevert()}
                                  title={canRevert() ? undefined : revertTitle(path())}
                                  onSure={() => act('revert', () => gitRevert(taskId, path(), hunk.index))}
                                />
                              </div>
                              <For each={hunk.lines}>
                                {(line) => (
                                  <div
                                    class={`diff-row ${line.kind}`}
                                    onContextMenu={(event) => changeMenu(event, hunk, line)}
                                  >
                                    <button
                                      type="button"
                                      class="no"
                                      title={`Ask ${agentName()} about this line`}
                                      onClick={() => ask(path(), line.newNo ?? line.oldNo ?? 1, line.text)}
                                    >
                                      {line.newNo ?? line.oldNo}
                                    </button>
                                    <span class="sign" aria-hidden="true">
                                      {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}
                                    </span>
                                    <span class="src">{line.text || ' '}</span>
                                  </div>
                                )}
                              </For>
                            </>
                          )}
                        </For>
                      </div>

                      <Show when={!isByHand(props.task)}>
                        <div class="statusline">
                          <span>Click a line number to ask {agentName()} about that line</span>
                        </div>
                      </Show>
                    </>
                  );
                }}
              </Show>
            </section>
          </Show>
        </>
      )}
    </Show>
  );
}
