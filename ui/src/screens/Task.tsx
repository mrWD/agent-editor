import {
  batch,
  createEffect,
  createMemo,
  createUniqueId,
  createSignal,
  For,
  lazy,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
  type JSX,
} from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { go, RACE_VIEW, taskHref, VIEWS, type View } from '../app/router';
import { AgentPane } from '../components/AgentPane';
import { FileIcon } from '../components/FileIcon';
import { askToMove, canMove } from '../core/moving';
import { SnippetProblems } from '../components/SnippetProblems';
import { createTabTip } from '../components/TabTip';
import { foldersToName } from '../core/tabNames';
import { FindPanel } from '../components/FindPanel';
import {
  findOf,
  findRequest,
  folderGlob,
  isFindKey,
  searchNow,
  seedOf,
  setFind,
  showFind,
  takeFindRequest,
} from '../core/find';
import { SideGrip } from '../components/SideGrip';
import { foldSide, setSideOpen, sideOfKey, sideOpen, sideToggleId, sideWidth } from '../core/layout';
import { IndentStatus } from '../components/IndentStatus';
import { middleClick } from '../core/middleClick';
import { onboardingCovers } from '../core/onboarding';
import { LspBadge, LspStatus } from '../components/LspStatus';
import { ProblemsTab } from '../components/ProblemsTab';
import { TestSign, TestsTab } from '../components/TestsTab';
import { RunTab } from '../components/RunTab';
import { ProblemsTabState, RunTabState, TerminalSign, TestsTabState, FoldDownSign } from '../components/BottomTabs';
import { attachOutput, attachTerminal } from '../components/AttachMenu';
import { terminalsOf } from '../core/termText';
import { Chip, Icon, modKey, onMac, sideKeys } from '../components/bits';
import { stageOfTask } from '../core/requests';
import { stageWord } from '../core/stages';
import { core, isConnectionLost } from '../core/client';
import { createDetails, DetailDock, IssuePanel } from '../components/DetailPanel';
import type { Detail } from '../core/details';
import { ownTracker } from '../core/trackers';
import { checksOf, watchChecks } from '../core/checks';
import { commitShown } from '../core/commits';
import { planOf, watchPlan } from '../core/plan';
import {
  failingIn,
  failingWords,
  forgetTests,
  foundIn,
  lookForTests,
  markLabel,
  mayHoldTests,
  runTests,
  separatorOf,
  standing,
  testsOf,
  watchTests,
  type Failing,
} from '../core/tests';
import { watchShells } from '../core/shells';
import { arrive, leave } from '../core/visits';
import {
  agentOf,
  cancelTurn,
  isByHand,
  keepFile,
  listFiles,
  markSeen,
  projectName,
  readFile,
  state,
  undoFile,
  writeFile,
  type FileEntry,
  type FileReview,
  type GitFile,
  type Task,
  type TaskIssue,
  createFile,
  deleteFile,
  gitFiles,
  renameFile,
  searchFiles,
  unwatchFiles,
  watchFiles,
} from '../core/store';
import { NAME_AFTER, namesElsewhere, suggestion, usualEnding } from '../core/newName';
import { keepOpenFolders, openFoldersOf } from '../core/treeOpen';
import { changedTree, keepChangedAs, keptChangedAs, type ChangedAs, type ChangedNode } from '../core/changedTree';
import { filesToRead, foldersToRead, inRounds, oneAtATime, type DiskBatch } from '../core/disk';
import { isSnippetPath, readProjectSnippets, touchesSnippets } from '../core/projectSnippets';
import { canMoveInto, foldersTo, inFolder, landsIn, nameOf, type TreeEntry } from '../core/treeMove';
import {
  bottomHeight,
  bottomOpen,
  openInEditor,
  openRequest,
  registerSaver,
  saveAll,
  setBottomHeight,
  setBottomOpen,
  setWork,
  terminalRequest,
  workOf,
} from '../core/work';
import { newestOnly, watchGit, type GitWatch } from '../core/gitstate';
import { createKept } from '../core/kept';
import {
  fileName,
  folderOfFile,
  keepFolded,
  keepListed,
  keptFolded,
  keptListed,
  linesOf,
  listedEmpty,
  listedRows,
  listedTitle,
  type Listed,
  type ListedRow,
} from '../core/touched';
import { EditorHost, type FileMeta } from '../editor/host';
import type { FileProblem } from '../editor/snippetFiles';
import {
  createBackups,
  layoutFrom,
  layoutToRestore,
  readUnsaved,
  putUnsaved,
  registerFlusher,
  restoreCase,
  tabsToOpen,
  versionToAsk,
  type BottomTab,
  type FileCopy,
  type Layout,
} from '../core/unsaved';
import { ChangesView, showChangesOf } from './Changes';
import { FileCount } from './Span';
import { Chevron } from '../components/PipelineCard';
import { ChecksView } from './Checks';
import { CommitView } from './Commit';
import { CompareView } from './Compare';
import { LookBackBar, LookBackView } from './LookBack';
import { PreviewView } from './Preview';
import { SpanView } from './Span';
import { MapView } from './Map';
import { PlanView } from './Plan';
import { languageOf } from '../editor/languages';
import { LspSession } from '../editor/lsp';
import { codeMenu } from '../menus/code';
import { changedItems, groundItems, tabItems, treeItems, type TreeDoes } from '../menus/files';
import { leftToSystem, showMenu } from '../menus/show';
import { shellItems } from '../menus/terminal';
import { addWaiting, aimAt, aimedAt } from '../components/Attached';
import { codeDropOf, registerCodeDrop } from '../core/codeDrop';
import { gitMarks, MARK_WORDS, type GitMarks } from '../core/gitMarks';
import { forgetClosed, hasClosed, isReopenKey, noteClosed, takeClosed } from '../core/closedTabs';
import { namedSqlite, SqliteFile } from '../components/SqliteFile';
import {
  evenSash,
  gridFrom,
  mapPane,
  mapPanes,
  moveSash,
  pane,
  paneOf,
  panesOf,
  panesWith,
  rectsOf,
  sashesOf,
  split,
  withTab,
  withTabInstead,
  withoutEmpty,
  withoutTab,
  zoneAt,
  zoneRect,
  type Grid,
  type Pane,
  type Side,
  type Zone,
} from '../core/panes';

// The terminal is fetched the first time it is opened.
const TerminalView = lazy(() => import('../components/Terminal').then((module) => ({ default: module.TerminalView })));

const viewNames: Record<View, string> = {
  compare: 'Compare',
  plan: 'Plan',
  code: 'Code',
  changes: 'Changes',
  preview: 'Preview',
  map: 'Map',
  checks: 'Checks',
};

/** Which milestone brings each view that is not built yet. Shown instead of a blank pane. */
const notBuilt: Partial<Record<View, { milestone: string; what: string }>> = {
  map: { milestone: 'M7', what: 'Diagrams of the code this task touches.' },
};

/** The keys that ask for the search of the whole project, as the user reads them. */
const findKeys = onMac ? '⇧⌘F' : 'Ctrl+Shift+F';

const baseName = (path: string) => path.split('/').pop() ?? path;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The agent colour a part of the screen is tinted with. */
function toneOf(agentId: string): string {
  return ['claude', 'codex', 'gemini', 'antigravity'].includes(agentId) ? `tone-${agentId}` : 'tone-plain';
}

/** The marks next to a changed file: who changed it. */
function ChangeBadges(props: { review: FileReview | undefined; task: Task }): JSX.Element {
  const agent = () => agentOf(props.task);
  return (
    <Show when={props.review}>
      {(review) => (
        <>
          <Show when={review().agentLines > 0}>
            <Chip
              agentId={props.task.info.agentId}
              short={agent()?.short ?? 'Ag'}
              flat
              label={`Changed by ${agent()?.name ?? 'the agent'}`}
            />
          </Show>
          <Show when={review().yourLines > 0}>
            <Chip agentId="you" short="You" flat label="Changed by you" />
          </Show>
        </>
      )}
    </Show>
  );
}

type Folder = { entries: FileEntry[]; open: boolean; loading: boolean; problem: string | null };

/** Where a row of the tree starts: every level deeper is one step to the right. */
const TREE_EDGE = 6;
const TREE_STEP = 14;
const indent = (depth: number) => `${TREE_EDGE + depth * TREE_STEP}px`;

/** The mark in front of a folder's name: it points to the right, and turns down when the folder opens. */
const Twisty = (): JSX.Element => (
  <svg
    class="tree-twisty"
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
    <path d="M6 4l4 4-4 4" />
  </svg>
);

/** What is being named in the tree: a new file or folder inside `at`, or the entry `at` itself. */
type Naming = { kind: 'file' | 'folder' | 'rename'; at: string };

const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** What the lists of files borrow from the code view for their menus. */
type FileReviewing = {
  keep: (path: string) => unknown;
  undo: (path: string) => unknown;
  /** Whether the file is open with edits that are not saved. */
  dirty: (path: string) => boolean;
};

function FileTree(props: {
  task: Task;
  current: string | null;
  /** Opens a file to stay: after two presses on its row, from the menu, and for a file that was just made. */
  onOpen: (path: string) => void;
  /** Shows a file that is only looked at, after one press on its row: the next one takes its tab. */
  onLook: (path: string) => void;
  /** Files that got a new name, so open tabs can follow them. */
  onMoved: (moved: { from: string; to: string }[]) => void;
  /** Files that are gone, so their tabs can close. */
  onGone: (paths: string[]) => void;
  /** What the code view does with the agent's lines of a file, for the menu of a file. */
  review: FileReviewing;
  /** Shows the search of the whole project, set to look in one folder. */
  onFindIn: (folder: string) => void;
  /** What git says of the files since the last commit: new, changed, in conflict. */
  marks: GitMarks;
  /** The files with a failing test, and the folders that hold them. */
  failing: Failing;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  const markOf = (entry: TreeEntry) => (entry.isDir ? props.marks.folders : props.marks.files).get(entry.path);
  const failingOf = (entry: TreeEntry) => (entry.isDir ? props.failing.folders : props.failing.files).get(entry.path);
  let treeEl: HTMLDivElement | undefined;
  const [folders, setFolders] = createStore<Record<string, Folder>>({});
  const [naming, setNaming] = createSignal<Naming | null>(null);
  const [name, setName] = createSignal('');
  const [problem, setProblem] = createSignal<string | null>(null);
  const [armed, setArmed] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  let nameEl: HTMLInputElement | undefined;
  const hintId = createUniqueId();
  // While the name of a new file is typed: the names other folders use that begin the way it does,
  // whether the user said no to what is suggested, and whether the caret stands where a suggestion
  // can follow it, after the last letter with all of the name in view.
  const [elsewhere, setElsewhere] = createSignal<string[]>([]);
  const [turnedDown, setTurnedDown] = createSignal(false);
  const [caretLast, setCaretLast] = createSignal(true);
  // A folder made inside a package of Python is a package too, unless the user says otherwise.
  const [withInit, setWithInit] = createSignal(true);
  let initEl: HTMLInputElement | undefined;
  // The row that was pressed last, or the file that is open: what "New file" and "New folder" at
  // the head of the tree make their entry next to. Nothing picked: they make it in the top folder.
  const [picked, setPicked] = createSignal<TreeEntry | null>(null);
  /** The row that was cut with the keyboard and waits to be pasted somewhere. */
  const [cut, setCut] = createSignal<TreeEntry | null>(null);
  createEffect(() => {
    const open = props.current;
    if (open) setPicked({ path: open, isDir: false });
  });
  /** Where a new entry made from the head of the tree goes. */
  const madeIn = () => {
    const row = picked();
    // What was picked may be gone since: then there is nothing to make it next to.
    const listed = row && folders[parentOf(row.path)]?.entries.some((entry) => entry.path === row.path);
    return landsIn(row && (listed || !folders[parentOf(row.path)]) ? row : null);
  };
  /** Opens a folder and every folder on the way to it. */
  const openTo = (folder: string) => {
    const first = foldersTo(folder).filter((path) => !folders[path]);
    for (const path of foldersTo(folder)) {
      if (folders[path]) setFolders(path, 'open', true);
      else awaitEntries(path);
    }
    readTogether(first);
  };

  /** Opens a folder that was not read yet: what is in it is on its way. */
  const awaitEntries = (path: string) => setFolders(path, { entries: [], open: true, loading: true, problem: null });
  /** Reads a folder and gives back what shows it, so that several folders can be shown as one change. */
  const reading = async (path: string): Promise<() => void> => {
    try {
      const { entries } = await listFiles(taskId, path);
      return () => {
        if (!folders[path]) return;
        // Entries that are still there stay the rows they were: a name being typed in one of them,
        // or a row under the pointer, is not made anew because a file appeared next to it.
        setFolders(path, 'entries', reconcile(entries, { key: 'path' }));
        setFolders(path, { loading: false, problem: null });
        // A folder that is no longer listed is gone, or has another name: what was known of it goes too.
        const listed = new Set(entries.filter((entry) => entry.isDir).map((entry) => entry.path));
        for (const known of Object.keys(folders)) {
          if (known !== '' && parentOf(known) === path && !listed.has(known)) forget(known);
        }
        // A row that was cut and is no longer there has nothing left to paste.
        const waiting = cut();
        if (waiting && parentOf(waiting.path) === path && !entries.some((entry) => entry.path === waiting.path)) {
          setCut(null);
        }
      };
    } catch (error) {
      return () => {
        // Just opened: the folder says why it shows nothing.
        if (folders[path]?.loading) setFolders(path, { loading: false, problem: message(error) });
        // Read again because something changed, and the folder is gone: so is what was known of it.
        else if (path !== '' && /^No such path|^Not a folder/.test(message(error))) forget(path);
      };
    }
  };
  /** Opens a folder for the first time. */
  const load = async (path: string) => {
    awaitEntries(path);
    batch(await reading(path));
  };
  /** Drops what is known of a folder and of every folder inside it. */
  const forget = (path: string) => {
    for (const known of Object.keys(folders)) {
      if (known === path || known.startsWith(`${path}/`)) setFolders(known, undefined!);
    }
  };
  // Changes may come faster than a folder is read: each folder is read once at a time, and once
  // more when something changed meanwhile. What is read in one go is shown in one go: a file that
  // moved is in the folder it went to the moment it is gone from the one it was in. The core reads
  // the folders of a task one after another, with nothing done to its files from here in between.
  const readTogether = inRounds(reading, batch);
  const read = () => Object.keys(folders).filter((path) => folders[path] && !folders[path]!.loading);
  const reloadAll = () => readTogether(read());

  const toggle = (path: string) => {
    const folder = folders[path];
    if (!folder) void load(path);
    else setFolders(path, 'open', !folder.open);
  };
  // The top level has no row of its own and stays open.
  const openOnes = () => Object.keys(folders).filter((path) => path !== '' && folders[path]?.open);
  const anyOpen = () => openOnes().length > 0;
  // The tree is remembered as it is left: which folders are open, also inside a folder that is closed.
  createEffect(
    on(
      () => openOnes().join('\n'),
      () => keepOpenFolders(taskId, openOnes()),
      { defer: true },
    ),
  );
  const foldAll = () => {
    for (const path of openOnes()) setFolders(path, 'open', false);
  };
  const projectName = () =>
    state.projects.find((project) => project.id === props.task.info.projectId)?.name ?? 'Project';

  // The folder is watched from the first moment, and what is on show is read once more when the
  // watch stands. Nobody hears what is made between the first reading and that moment, and
  // where every folder has a watch of its own nothing later would tell of it either.
  const watchThenRead = () =>
    void watchFiles(taskId, openOnes())
      .catch(() => {})
      .then(() => {
        // A folder whose first reading is still on its way is read again as well: that reading may be the older one.
        readTogether(Object.keys(folders));
      });

  onMount(() => {
    void load('');
    // The folders that were open when the task was left are open again. One that is gone meanwhile is
    // dropped when the folder it was in is read and does not list it.
    for (const path of openFoldersOf(taskId)) void load(path);
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    const stop = core.onEvent((event) => {
      // Files made, renamed or deleted in any window show here at once.
      if (event.event === 'files.changed' && event.data.taskId === taskId) reloadAll();
      // So does what a terminal, an agent or another program did on disk: the folders that list
      // other entries now are read again, and stay open or closed as they were.
      if (event.event === 'files.disk' && event.data.taskId === taskId) {
        readTogether(foldersToRead(event.data as DiskBatch, read()));
      }
      // The connection was gone for a while: the core has to be told again what is on show here,
      // and what happened meanwhile was not heard.
      if (event.event === 'link.open') watchThenRead();
    });
    onCleanup(stop);
    watchThenRead();
    // The core watches the task's folder for as long as its files are on show in some window.
    onCleanup(() => void unwatchFiles(taskId).catch(() => {}));
  });
  // The core is told which folders are open: where every folder needs a watch of its own, a
  // folder of dependencies gets one only while it is looked into.
  createEffect(
    on(
      () => openOnes().join('\n'),
      () => {
        const told = setTimeout(() => void watchFiles(taskId, openOnes()).catch(() => {}), 150);
        onCleanup(() => clearTimeout(told));
      },
      // The first telling is not held back: it is what starts the watch.
      { defer: true },
    ),
  );

  // Files may appear and disappear when something changes: read the open folders again.
  const reviewed = (path: string) => props.task.changed.find((file) => file.path === path);
  createEffect(
    on(() => props.task.changed.map((file) => `${file.path}:${file.exists}`).join('|'), reloadAll, { defer: true }),
  );

  /** The names of the files of a folder that is read already. */
  const fileNames = (folder: string) =>
    (folders[folder]?.entries ?? []).filter((entry) => !entry.isDir).map((entry) => entry.name);
  /** The ending the files of a folder usually have. An empty folder takes it from the folder it is in. */
  const endingIn = (folder: string): string | null => {
    for (let at: string | null = folder; at !== null; at = at === '' ? null : parentOf(at)) {
      const usual = usualEnding(fileNames(at));
      if (usual) return usual;
    }
    return null;
  };
  /** True while a folder is being named inside a package of Python: one whose folder has an `__init__.py`. */
  const inPackage = createMemo(() => {
    const what = naming();
    return what?.kind === 'folder' && fileNames(what.at).includes('__init__.py');
  });
  /** What is shown after the typed name of a new file: the rest of a name, or an ending. "" for nothing. */
  const suggested = createMemo(() => {
    const what = naming();
    if (what?.kind !== 'file' || turnedDown() || !caretLast()) return '';
    return suggestion(
      name(),
      (folders[what.at]?.entries ?? []).map((entry) => entry.name),
      endingIn(what.at),
      elsewhere(),
    );
  });
  // The names of other folders are asked for as the name is typed. An answer that comes after
  // more was typed is still about a beginning of the name, and is sifted again by `suggestion`.
  let asking: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(asking));
  createEffect(() => {
    const what = naming();
    const typed = name();
    clearTimeout(asking);
    if (what?.kind !== 'file' || typed.length < NAME_AFTER || /[./\s]/.test(typed)) {
      setElsewhere([]);
      return;
    }
    asking = setTimeout(() => {
      void searchFiles(taskId, typed, 200)
        .then(({ hits }) => {
          if (naming() === what && name().startsWith(typed)) {
            setElsewhere(
              namesElsewhere(
                hits.map((hit) => hit.path),
                what.at,
              ),
            );
          }
        })
        .catch(() => {
          // Without the names of other folders the ending of this one is still suggested.
        });
    }, 80);
  });

  /**
   * Puts the keyboard on the row of a file or folder. After a rename the row is not there yet: the
   * folder is read anew first, so the row is looked for until it shows, for a moment and no longer.
   */
  let seeking: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(seeking));
  const toRow = (path: string, tries = 40) => {
    clearTimeout(seeking);
    seeking = setTimeout(() => {
      const row = treeEl?.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(path)}"]`);
      // Not while another name is being typed, and not away from a box the user went to meanwhile.
      if (naming() || document.activeElement instanceof HTMLInputElement) return;
      if (row) row.focus();
      else if (tries > 0) toRow(path, tries - 1);
    }, 25);
  };

  const startNaming = (next: Naming, value: string) => {
    setProblem(null);
    setArmed(null);
    setName(value);
    setElsewhere([]);
    setTurnedDown(false);
    setCaretLast(true);
    setWithInit(true);
    setNaming(next);
    // A new entry is typed inside its folder, so the folder has to be open, and those it is in too.
    if (next.kind !== 'rename') openTo(next.at);
  };
  const stopNaming = () => {
    const what = naming();
    setNaming(null);
    setProblem(null);
    // A rename that was given up leaves the keyboard on the row it was started from.
    if (what?.kind === 'rename') toRow(what.at);
  };

  const apply = async () => {
    const what = naming();
    // The file is made under the name that was typed. What is suggested after it is taken only with
    // Tab: taken with Enter as well, a name without an ending could not be made in a folder whose
    // files have one.
    const typed = name().trim();
    if (!what || busy()) return;
    if (typed === '') return stopNaming();
    setBusy(true);
    setProblem(null);
    try {
      if (what.kind === 'rename') {
        const to = [parentOf(what.at), typed].filter(Boolean).join('/');
        if (to !== what.at) {
          // What was typed in the file goes with it under its new name.
          await saveAll(taskId);
          props.onMoved((await renameFile(taskId, what.at, to)).moved);
        }
        toRow(to);
      } else {
        const path = [what.at, typed].filter(Boolean).join('/');
        const made = await createFile(taskId, path, what.kind === 'folder', inPackage() && withInit());
        if (what.kind === 'file') props.onOpen(made);
      }
      // Only the naming that was applied is over: another one may have been started while the core was asked.
      if (naming() === what) setNaming(null);
      reloadAll();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
      // The box was switched off while the core was asked; the caret goes back so the name can be put right.
      setTimeout(() => nameEl?.focus(), 0);
    }
  };

  // A first press that is not followed by a second one is forgotten after a moment.
  let disarm: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(disarm));
  const remove = async (path: string) => {
    clearTimeout(disarm);
    if (armed() !== path) {
      setArmed(path);
      disarm = setTimeout(() => armed() === path && setArmed(null), 4000);
      return;
    }
    setArmed(null);
    setProblem(null);
    try {
      props.onGone((await deleteFile(taskId, path)).files);
      reloadAll();
    } catch (error) {
      setProblem(message(error));
    }
  };

  /** What a right click in the tree offers: the moves of the buttons above and of each row. */
  const menuDoes: TreeDoes = {
    open: (path) => props.onOpen(path),
    create: (kind, at) => startNaming({ kind, at }, ''),
    rename: (entry) => startNaming({ kind: 'rename', at: entry.path }, entry.name),
    askDelete: (path) => {
      // The first of the two presses. The second one is the user's, on the button that now asks.
      if (armed() !== path) void remove(path);
      return treeEl?.querySelector<HTMLElement>('.tree-actions button.sure');
    },
    foldAll,
    anyOpen,
    keep: (path) => props.review.keep(path),
    undo: (path) => props.review.undo(path),
    findIn: (folder) => props.onFindIn(folder),
  };
  /** A file or a folder goes with the message that is being written to the task's agent. */
  const toMessage = (entry: TreeEntry) =>
    void addWaiting(taskId, { kind: 'path', path: entry.path, folder: entry.isDir });
  const menuAbout = (path: string) => ({
    cwd: props.task.info.cwd,
    review: { agentLines: reviewed(path)?.agentLines ?? 0, dirty: props.review.dirty(path), agentName: agentName() },
  });
  const agentName = () => agentOf(props.task)?.name ?? 'the agent';

  /**
   * Moves a file or folder into another folder, under the name it has. It is a rename as far as the
   * core goes: open tabs, the marks of who wrote what and the note to the agent follow as they do there.
   */
  const moveInto = async (from: TreeEntry, folder: string) => {
    if (!canMoveInto(from.path, folder) || busy()) return;
    const to = inFolder(folder, nameOf(from.path));
    setBusy(true);
    setProblem(null);
    try {
      // What was typed in the file goes with it to its new place.
      await saveAll(taskId);
      props.onMoved((await renameFile(taskId, from.path, to)).moved);
      openTo(folder);
      setPicked({ path: to, isDir: from.isDir });
      reloadAll();
    } catch (error) {
      // A name that is taken there, say: told the way a rename tells it.
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  // ----- moving by dragging -----

  /** What is being dragged, and where the pointer is. */
  const [dragged, setDragged] = createSignal<{ entry: TreeEntry; x: number; y: number } | null>(null);
  /** The folder the drop would land in; `null` where it cannot be dropped. */
  const [dropAt, setDropAt] = createSignal<string | null>(null);
  /** How far the pointer moves with the button down before a press becomes a drag. */
  const DRAG_AFTER = 5;
  /** How long something is held over a closed folder before the folder opens. */
  const OPENS_AFTER = 700;
  let stopDrag: (() => void) | undefined;
  onCleanup(() => stopDrag?.());

  /** The folder a drop at this point of the screen lands in, if it is in the tree at all. */
  const folderUnder = (x: number, y: number): string | null => {
    const under = document.elementFromPoint(x, y);
    if (!under || !treeEl?.contains(under)) return null;
    // The buttons at the end of a row lie over it: the whole line counts as its row.
    const line = under.closest<HTMLElement>('.tree-line');
    const row = line?.querySelector<HTMLElement>(':scope > [data-path]') ?? under.closest<HTMLElement>('[data-path]');
    if (row) return landsIn({ path: row.dataset.path!, isDir: row.dataset.dir === 'true' });
    // Between the rows of an open folder, or on its "Empty": that folder. Anywhere else: the top folder.
    return under.closest<HTMLElement>('[data-folder]')?.dataset.folder ?? '';
  };

  /**
   * Whether this point of the screen is on the box a message to the task's agent is written in.
   * A task worked on by hand has no such box on screen.
   */
  const overMessageBox = (x: number, y: number): boolean =>
    document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-message-box]')?.dataset.messageBox === taskId;

  /** A row was pressed: if the pointer goes on with the button down, the row is dragged. */
  const press = (event: PointerEvent, entry: TreeEntry) => {
    // A finger scrolls the tree; only a mouse or a pen drags.
    if (event.button !== 0 || event.pointerType === 'touch' || naming() || busy()) return;
    const from = { x: event.clientX, y: event.clientY };
    let opens: ReturnType<typeof setTimeout> | undefined;
    let waitsOn: string | null = null;

    const move = (moved: PointerEvent) => {
      if (!dragged() && Math.hypot(moved.clientX - from.x, moved.clientY - from.y) < DRAG_AFTER) return;
      if (!dragged()) {
        document.body.classList.add('tree-dragging');
        window.getSelection()?.removeAllRanges();
      }
      setDragged({ entry, x: moved.clientX, y: moved.clientY });
      // Held over the message box, the drop adds the row to the message: nothing is moved.
      const onMessage = overMessageBox(moved.clientX, moved.clientY);
      aimAt(onMessage ? taskId : null);
      // Held over the code, a file is opened where it is dropped: in a pane, or in a new one beside it.
      const code = entry.isDir ? undefined : codeDropOf(taskId);
      const onCode = onMessage ? (code?.clear(), false) : (code?.aim(moved.clientX, moved.clientY) ?? false);
      if (onMessage || onCode) {
        clearTimeout(opens);
        waitsOn = null;
        setDropAt(null);
        return;
      }
      const folder = folderUnder(moved.clientX, moved.clientY);
      const lands = folder !== null && canMoveInto(entry.path, folder) ? folder : null;
      setDropAt(lands);
      // Held over a closed folder for a moment, the folder opens, so the drop can go deeper.
      if (lands !== waitsOn) {
        clearTimeout(opens);
        waitsOn = lands;
        if (lands !== null && lands !== '' && !folders[lands]?.open) {
          opens = setTimeout(() => dropAt() === lands && openTo(lands), OPENS_AFTER);
        }
      }
      // Near the upper or lower edge of the pane the tree scrolls under the pointer.
      const pane = treeEl?.closest<HTMLElement>('.files');
      const box = pane?.getBoundingClientRect();
      if (pane && box) {
        if (moved.clientY < box.top + 24) pane.scrollTop -= 12;
        else if (moved.clientY > box.bottom - 24) pane.scrollTop += 12;
      }
    };
    const end = () => {
      clearTimeout(opens);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', end);
      window.removeEventListener('keydown', key, true);
      document.body.classList.remove('tree-dragging');
      setDragged(null);
      setDropAt(null);
      aimAt(null);
      codeDropOf(taskId)?.clear();
      stopDrag = undefined;
    };
    const drop = () => {
      const [was, lands, onMessage] = [dragged(), dropAt(), aimedAt() === taskId];
      end();
      if (!was) return;
      // The press that ends a drag is not a click on the row it started from.
      const swallow = (click: MouseEvent) => {
        click.stopPropagation();
        click.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      if (onMessage) toMessage(was.entry);
      else if (!was.entry.isDir && codeDropOf(taskId)?.drop(was.x, was.y, was.entry.path)) return;
      else if (lands !== null) void moveInto(was.entry, lands);
    };
    const key = (pressed: KeyboardEvent) => {
      if (pressed.key !== 'Escape' || !dragged()) return;
      pressed.preventDefault();
      pressed.stopPropagation();
      end();
    };
    stopDrag?.();
    stopDrag = end;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', end);
    window.addEventListener('blur', end);
    window.addEventListener('keydown', key, true);
  };

  // ----- moving with the keyboard: cut a row, paste it on another -----

  const onTreeKey = (event: KeyboardEvent) => {
    const row = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('.tree-row[data-path]') : null;
    if (!row) return;
    if (event.key === 'Escape' && cut()) {
      setCut(null);
      return;
    }
    const entry = { path: row.dataset.path!, isDir: row.dataset.dir === 'true' };
    // Enter on a row names it anew, as in the file manager of a Mac, and so does F2. Space still
    // presses the row: it opens the file or the folder.
    if ((event.key === 'Enter' || event.key === 'F2') && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (naming() || busy() || event.shiftKey) return;
      event.preventDefault();
      startNaming({ kind: 'rename', at: entry.path }, nameOf(entry.path));
      return;
    }
    if (!(onMac ? event.metaKey : event.ctrlKey) || event.altKey || event.shiftKey) return;
    const letter = event.key.toLowerCase();
    if (letter === 'x' || event.code === 'KeyX') {
      event.preventDefault();
      setProblem(null);
      setCut(entry);
    } else if ((letter === 'v' || event.code === 'KeyV') && cut()) {
      event.preventDefault();
      const moving = cut()!;
      setCut(null);
      void moveInto(moving, landsIn(entry));
    }
  };

  /** Looks whether a suggestion can follow the caret: it stands after the last letter, and the whole name is in view. */
  const lookAtCaret = (el: HTMLInputElement) =>
    setCaretLast(
      el.selectionStart === el.value.length &&
        el.selectionEnd === el.value.length &&
        el.scrollWidth <= el.clientWidth + 1,
    );

  /**
   * The box a name is typed in. Enter applies, Escape gives up, leaving the box applies too.
   *
   * For a new file the rest of the name is suggested after what was typed. Tab takes it into
   * the box and the name can be typed on. Nothing else takes it: Enter and leaving the box make
   * the file under the name as typed. Escape hides the suggestion, and a second Escape gives up.
   *
   * Under the name of a new folder inside a package of Python stands the choice to make it a
   * package too. It belongs to the naming: going to it does not apply the name, leaving both does.
   */
  const nameBox = (label: string, depth: number): JSX.Element => (
    <>
      <div class="tree-line" style={{ 'padding-left': indent(depth) }}>
        <span class="tree-name-box">
          <input
            class="tree-name"
            aria-label={label}
            aria-describedby={suggested() ? hintId : undefined}
            spellcheck={false}
            autocomplete="off"
            value={name()}
            disabled={busy()}
            ref={(el) => {
              nameEl = el;
              setTimeout(() => {
                // The box takes the keyboard as it appears, a moment after it is drawn. Whoever was quicker
                // and went on to the choice under it already is left there.
                if (document.activeElement === initEl) return;
                el.focus();
                // In a rename the name without its ending is what is usually changed.
                const dot = el.value.lastIndexOf('.');
                el.setSelectionRange(0, naming()?.kind === 'rename' && dot > 0 ? dot : el.value.length);
              }, 0);
            }}
            onInput={(event) => {
              setTurnedDown(false);
              setName(event.currentTarget.value);
              lookAtCaret(event.currentTarget);
            }}
            onKeyUp={(event) => lookAtCaret(event.currentTarget)}
            onPointerUp={(event) => lookAtCaret(event.currentTarget)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void apply();
              else if (event.key === 'Tab' && !event.shiftKey && suggested()) {
                // The suggestion is taken into the box, and the box stays: the name can be typed on.
                event.preventDefault();
                const whole = name() + suggested();
                setName(whole);
                event.currentTarget.value = whole;
                event.currentTarget.setSelectionRange(whole.length, whole.length);
              } else if (event.key === 'Escape') {
                if (suggested()) setTurnedDown(true);
                else stopNaming();
              }
            }}
            onBlur={(event) => {
              // The keyboard went to the choice that belongs to this name: the naming is not over.
              if (event.relatedTarget === initEl || problem()) return;
              void apply();
            }}
          />
          <Show when={suggested()}>
            {/* Drawn over the box: the typed letters are there only to push the rest to its place. */}
            <span class="tree-name-rest" aria-hidden="true">
              <span class="typed">{name()}</span>
              <span class="rest">{suggested()}</span>
            </span>
            <span id={hintId} class="sr-only" role="status">
              {`Suggested: ${name()}${suggested()}. Tab takes it; Enter keeps the name as typed.`}
            </span>
          </Show>
        </span>
      </div>
      <Show when={inPackage()}>
        <label
          class="tree-line tree-with"
          style={{ 'padding-left': indent(depth) }}
          title="The folder it is made in is a package of Python. With an __init__.py the new folder is one too."
          // A press here must not take the keyboard from the name: leaving the name applies it.
          onMouseDown={(event) => event.preventDefault()}
        >
          <input
            type="checkbox"
            ref={(el) => (initEl = el)}
            checked={withInit()}
            disabled={busy()}
            onChange={(event) => setWithInit(event.currentTarget.checked)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void apply();
              } else if (event.key === 'Escape') stopNaming();
            }}
            onBlur={(event) => {
              if (event.relatedTarget === nameEl || problem()) return;
              void apply();
            }}
          />
          <span>
            With <span class="mono">__init__.py</span>
          </span>
        </label>
      </Show>
    </>
  );

  const level = (path: string, depth: number): JSX.Element => (
    <Show when={folders[path]}>
      {(folder) => (
        <>
          <Show when={folder().loading}>
            <span class="tree-note" style={{ 'padding-left': indent(depth) }}>
              Reading the folder
            </span>
          </Show>
          <Show when={folder().problem}>
            <span class="tree-note" style={{ 'padding-left': indent(depth), color: 'var(--red)' }}>
              {folder().problem}
            </span>
          </Show>
          <Show when={naming()?.kind !== 'rename' && naming()?.at === path}>
            {nameBox(naming()!.kind === 'folder' ? 'Name of the new folder' : 'Name of the new file', depth)}
          </Show>
          <Show when={!folder().loading && !folder().problem && folder().entries.length === 0 && naming()?.at !== path}>
            <span class="tree-note" style={{ 'padding-left': indent(depth) }}>
              Empty
            </span>
          </Show>
          <For each={folder().entries}>
            {(entry) => (
              <>
                <Show
                  when={naming()?.kind === 'rename' && naming()!.at === entry.path}
                  fallback={
                    <div
                      class="tree-line"
                      classList={{ drop: entry.isDir && dropAt() === entry.path }}
                      onContextMenu={(event) =>
                        showMenu(
                          event,
                          // By hand there is nobody to write to, and no message for the file to go with.
                          treeItems(
                            entry,
                            menuAbout(entry.path),
                            isByHand(props.task) ? menuDoes : { ...menuDoes, attach: toMessage },
                          ),
                          entry.path,
                        )
                      }
                    >
                      <button
                        type="button"
                        class="tree-row"
                        classList={{
                          picked: entry.isDir && picked()?.path === entry.path,
                          cut: cut()?.path === entry.path,
                          lifted: dragged()?.entry.path === entry.path,
                        }}
                        data-git={markOf(entry)}
                        data-tests={failingOf(entry)}
                        style={{ 'padding-left': indent(depth) }}
                        data-path={entry.path}
                        data-dir={entry.isDir}
                        aria-current={entry.path === props.current ? 'true' : undefined}
                        aria-expanded={entry.isDir ? Boolean(folders[entry.path]?.open) : undefined}
                        onPointerDown={(event) => press(event, entry)}
                        onClick={(event) => {
                          // WebKit gives a pressed button no keyboard: the row takes it, so Enter and the
                          // other keys of the tree are about the row that was just pressed.
                          event.currentTarget.focus();
                          setPicked({ path: entry.path, isDir: entry.isDir });
                          if (entry.isDir) toggle(entry.path);
                          else props.onLook(entry.path);
                        }}
                        // Pressed twice, the file is opened to stay.
                        onDblClick={() => !entry.isDir && props.onOpen(entry.path)}
                      >
                        {/* A file keeps the twisty's room empty, so names of one level start on one line. */}
                        <Show when={entry.isDir} fallback={<span class="tree-twisty" />}>
                          <Twisty />
                        </Show>
                        <FileIcon path={entry.path} isDir={entry.isDir} open={Boolean(folders[entry.path]?.open)} />
                        <span class="label" title={entry.path}>
                          {entry.name}
                        </span>
                        {/* A failing test in the file, or under the folder: a drawing of its own beside what git says. */}
                        <Show when={failingOf(entry)}>
                          {(mark) => (
                            <span
                              class="test-letter"
                              classList={{ stale: mark() === 'stale' }}
                              role="img"
                              aria-label={failingWords(mark(), entry.isDir)}
                              title={failingWords(mark(), entry.isDir)}
                            >
                              <TestSign state="failed" />
                            </span>
                          )}
                        </Show>
                        {/* What git says of the file is in the colour of its name; the letter says it without colour. */}
                        <Show when={!entry.isDir && markOf(entry)}>
                          {(mark) => (
                            <span
                              class="git-letter"
                              role="img"
                              aria-label={MARK_WORDS[mark()].says}
                              title={MARK_WORDS[mark()].says}
                            >
                              {MARK_WORDS[mark()].letter}
                            </span>
                          )}
                        </Show>
                        <Show when={!entry.isDir}>
                          <ChangeBadges review={reviewed(entry.path)} task={props.task} />
                        </Show>
                      </button>
                      <span class="tree-actions" classList={{ shown: armed() === entry.path }}>
                        <Show when={entry.isDir}>
                          <button
                            type="button"
                            aria-label={`New file in ${entry.path}`}
                            title="New file in this folder"
                            onClick={() => startNaming({ kind: 'file', at: entry.path }, '')}
                          >
                            <Icon.Plus />
                          </button>
                          <button
                            type="button"
                            aria-label={`New folder in ${entry.path}`}
                            title="New folder in this folder"
                            onClick={() => startNaming({ kind: 'folder', at: entry.path }, '')}
                          >
                            <Icon.FolderPlus />
                          </button>
                        </Show>
                        <button
                          type="button"
                          aria-label={`Rename ${entry.path}`}
                          title="Rename"
                          onClick={() => startNaming({ kind: 'rename', at: entry.path }, entry.name)}
                        >
                          <Icon.Pencil />
                        </button>
                        <button
                          type="button"
                          class={armed() === entry.path ? 'sure' : undefined}
                          aria-label={armed() === entry.path ? `Really delete ${entry.path}?` : `Delete ${entry.path}`}
                          title={armed() === entry.path ? 'Press again to delete. It can be put back.' : 'Delete'}
                          onClick={() => void remove(entry.path)}
                          onBlur={() => armed() === entry.path && setArmed(null)}
                        >
                          <Show when={armed() === entry.path} fallback={<Icon.Trash />}>
                            Delete?
                          </Show>
                        </button>
                      </span>
                    </div>
                  }
                >
                  {nameBox(`New name of ${entry.path}`, depth)}
                </Show>
                <Show when={entry.isDir && folders[entry.path]?.open}>
                  {/* The line down the side shows how far the folder reaches. */}
                  <div
                    class="tree-inside"
                    classList={{ drop: dropAt() === entry.path }}
                    data-folder={entry.path}
                    style={{ '--guide': `${TREE_EDGE + depth * TREE_STEP + 7}px` }}
                  >
                    {level(entry.path, depth + 1)}
                  </div>
                </Show>
              </>
            )}
          </For>
        </>
      )}
    </Show>
  );

  return (
    <div
      class="tree"
      classList={{ drop: dropAt() === '' }}
      ref={treeEl}
      onKeyDown={onTreeKey}
      onContextMenu={(event) => showMenu(event, groundItems(props.task.info.cwd, menuDoes), 'Files')}
      onClick={(event) => {
        // A press on the empty ground of the tree picks nothing: what is made next goes to the top folder.
        if (event.target === event.currentTarget) setPicked(null);
      }}
    >
      <div class="tree-tools">
        <span class="tree-root" title={projectName()}>
          {projectName()}
        </span>
        <button
          type="button"
          aria-label="New file"
          title={madeIn() === '' ? 'New file' : `New file in ${madeIn()}`}
          onClick={() => startNaming({ kind: 'file', at: madeIn() }, '')}
        >
          <Icon.FilePlus />
        </button>
        <button
          type="button"
          aria-label="New folder"
          title={madeIn() === '' ? 'New folder' : `New folder in ${madeIn()}`}
          onClick={() => startNaming({ kind: 'folder', at: madeIn() }, '')}
        >
          <Icon.FolderPlus />
        </button>
        <button
          type="button"
          aria-label="Fold every folder"
          title="Fold every folder"
          disabled={!anyOpen()}
          onClick={foldAll}
        >
          <Icon.FoldAll />
        </button>
      </div>
      <Show when={problem()}>
        <p class="tree-problem" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={stopNaming}>
            Dismiss
          </button>
        </p>
      </Show>
      {/* A row that was cut waits here to be pasted: said in words, for those who do not see it dimmed. */}
      <Show when={cut()}>
        {(moving) => (
          <p class="tree-cut" role="status">
            <span class="grow">
              <span class="mono">{moving().path}</span> is cut. Press {modKey}V on a folder to move it there.
            </span>
            <Show when={canMoveInto(moving().path, '')}>
              <button
                type="button"
                class="btn tiny"
                onClick={() => {
                  const entry = moving();
                  setCut(null);
                  void moveInto(entry, '');
                }}
              >
                To the top folder
              </button>
            </Show>
            <button type="button" class="btn tiny" onClick={() => setCut(null)}>
              Leave it
            </button>
          </p>
        )}
      </Show>
      {level('', 0)}
      {/* What is being dragged, by its name, next to the pointer. */}
      <Show when={dragged()}>
        {(drag) => (
          <div class="tree-drag" style={{ left: `${drag().x + 12}px`, top: `${drag().y + 8}px` }} aria-hidden="true">
            {nameOf(drag().entry.path)}
          </div>
        )}
      </Show>
    </div>
  );
}

/** Which folders of the changed files are folded, by task: as they were left, while the window is open. */
const foldedChanged = new Map<string, Set<string>>();

/**
 * The files that are not as they were at the last review: as one list with each file's whole
 * path, or as a tree of their folders, which fold. The choice is the user's and is kept.
 */
function ChangedList(props: {
  task: Task;
  current: string | null;
  onOpen: (path: string) => void;
  onPutBack: (path: string) => void;
  review: FileReviewing;
  /** What git says of each file and folder since the last commit, as in the tree of all files. */
  marks: GitMarks;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  const [as, setAs] = createSignal<ChangedAs>(keptChangedAs());
  const [folded, setFolded] = createSignal<Set<string>>(foldedChanged.get(taskId) ?? new Set());
  const choose = (next: ChangedAs) => {
    setAs(next);
    keepChangedAs(next);
  };
  const toggle = (folder: string) => {
    const next = new Set(folded());
    if (!next.delete(folder)) next.add(folder);
    foldedChanged.set(taskId, next);
    setFolded(next);
  };
  const tree = createMemo(() => changedTree(props.task.changed));
  const onMenu = (event: MouseEvent, file: FileReview) =>
    showMenu(
      event,
      changedItems(
        file,
        {
          cwd: props.task.info.cwd,
          dirty: props.review.dirty(file.path),
          agentName: agentOf(props.task)?.name ?? 'the agent',
        },
        { open: props.onOpen, keep: props.review.keep, undo: props.review.undo },
      ),
      file.path,
    );
  /** The row of a file: with its whole path in the list, with its name alone under its folder. */
  const fileRow = (file: FileReview, name: string, depth: number): JSX.Element => (
    <Show
      when={file.exists}
      fallback={
        <div
          class="tree-row gone"
          style={{ 'padding-left': indent(depth) }}
          onContextMenu={(event) => onMenu(event, file)}
        >
          <FileIcon path={file.path} />
          <span class="label" title={file.path}>
            {name}
          </span>
          <span class="tree-tag">deleted</span>
          <Show when={file.agentLines > 0}>
            <button type="button" class="btn tiny" onClick={() => props.onPutBack(file.path)}>
              Put back
            </button>
          </Show>
        </div>
      }
    >
      <button
        type="button"
        class="tree-row"
        data-git={props.marks.files.get(file.path)}
        style={{ 'padding-left': indent(depth) }}
        aria-current={file.path === props.current ? 'true' : undefined}
        onClick={() => props.onOpen(file.path)}
        onContextMenu={(event) => onMenu(event, file)}
      >
        {/* Under a folder a file keeps the room of the folder's mark, so names of one level start on one line. */}
        <Show when={as() === 'tree'}>
          <span class="tree-twisty" />
        </Show>
        <FileIcon path={file.path} />
        <span class="label" title={file.path}>
          {name}
        </span>
        {/* What git says of the file is in the colour of its name; the letter says it without colour. */}
        <Show when={props.marks.files.get(file.path)}>
          {(mark) => (
            <span class="git-letter" role="img" aria-label={MARK_WORDS[mark()].says} title={MARK_WORDS[mark()].says}>
              {MARK_WORDS[mark()].letter}
            </span>
          )}
        </Show>
        <ChangeBadges review={file} task={props.task} />
      </button>
    </Show>
  );
  const level = (nodes: ChangedNode<FileReview>[], depth: number): JSX.Element => (
    <For each={nodes}>
      {(node) =>
        node.kind === 'file' ? (
          fileRow(node.file, node.name, depth)
        ) : (
          <>
            <button
              type="button"
              class="tree-row"
              data-git={props.marks.folders.get(node.path)}
              style={{ 'padding-left': indent(depth) }}
              aria-expanded={!folded().has(node.path)}
              title={node.path}
              onClick={() => toggle(node.path)}
            >
              <Twisty />
              <FileIcon path={node.path} isDir={true} open={!folded().has(node.path)} />
              <span class="label">{node.name}</span>
            </button>
            <Show when={!folded().has(node.path)}>{level(node.children, depth + 1)}</Show>
          </>
        )
      }
    </For>
  );
  return (
    <div class="tree">
      <Show when={props.task.changed.length === 0}>
        <span class="tree-note">Nothing has changed since your last review.</span>
      </Show>
      <Show when={props.task.changed.length > 0}>
        <div class="tree-tools">
          <span class="tree-root">Changed</span>
          <div class="switcher changed-as" role="group" aria-label="Show the changed files as">
            <button
              type="button"
              aria-pressed={as() === 'list'}
              title="One list, each file with its whole path"
              onClick={() => choose('list')}
            >
              List
            </button>
            <button
              type="button"
              aria-pressed={as() === 'tree'}
              title="A tree of the folders the files are in; a folder folds"
              onClick={() => choose('tree')}
            >
              Tree
            </button>
          </div>
        </div>
      </Show>
      <Show
        when={as() === 'tree'}
        fallback={<For each={props.task.changed}>{(file) => fileRow(file, file.path, 0)}</For>}
      >
        {level(tree(), 0)}
      </Show>
    </div>
  );
}

/** What the task changed, as the list above the tree has it: over its whole branch, or what is not committed. */
type Touched = { files: GitFile[]; whole: boolean } | { problem: string };

/** For how long after a press another one makes the two a double press, in milliseconds: what systems start with. */
const SECOND_PRESS = 500;

/**
 * The short list above the tree of all files, as in the design "Code A": the files this task
 * changed, each with how many lines it adds and takes away; or the files open in the editor; or
 * both, each row saying which it is. A press on a row opens the file, or shows the tab it has; an
 * open file can be closed from here. Which files it lists, and whether it is folded, is kept.
 */
function TouchedList(props: {
  task: Task;
  /** On screen: the list reads what the task changed only then. */
  shown: boolean;
  git: GitWatch;
  /**
   * The files kept open in a tab, in the order of the tabs. A file only looked at is not among them:
   * one press on a row of the tree looks at a file, and the tree must not move before the second.
   */
  open: string[];
  current: string | null;
  dirty: (path: string) => boolean;
  onOpen: (path: string) => void;
  onClose: (path: string) => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  const titleId = createUniqueId();
  const [listed, setListed] = createSignal<Listed>(keptListed());
  const [folded, setFolded] = createSignal(keptFolded());
  const choose = (next: Listed) => {
    setListed(next);
    keepListed(next);
  };
  const fold = () => {
    setFolded(!folded());
    keepFolded(folded());
  };
  // What the task's branch changed since it left the branch it started from, committed or not, as
  // the core compares it for a race and for the panel of the task. What was read last is there at
  // once when the task is come back to, and is read again behind it.
  const [branch, setBranch] = createKept<{ files: GitFile[] } | { problem: string } | null>(
    `task:${taskId}:touched`,
    null,
  );
  const reads = newestOnly(
    () => gitFiles(taskId, 'branch'),
    (got) => setBranch({ files: got.files }),
    (error) => setBranch({ problem: message(error) }),
  );
  // Read again each time git is: a file was written, a commit made, the window was come back to.
  // Only while the list is on show and lists what the task changed.
  createEffect(
    on(
      () => [props.shown, folded(), listed(), props.git.state()] as const,
      ([shown, isFolded, now]) => {
        if (shown && !isFolded && now !== 'open') void reads.ask();
      },
    ),
  );
  const fresh = createMemo((): Touched | null => {
    const read = branch();
    if (read && 'files' in read) return { files: read.files, whole: true };
    // A task that works on the branch it started from, or whose start is not known: what is not committed.
    const git = props.git.state();
    if (read && git) return { files: git.files, whole: false };
    return read;
  });
  // While a press goes on in the side the list stands in (a drag in the tree, the presses that open a
  // file), what the list shows stays as it was: a row that came or went would move the tree under the
  // pointer, and the drop or the second press would land on another file. What changed shows after.
  // Between the two presses nothing is pressed, so a press beside the list goes on until no second one
  // can follow it. A press in the list itself ends when it is let go: what it did shows at once.
  let blockEl: HTMLDivElement | undefined;
  const [held, setHeld] = createSignal(false);
  onMount(() => {
    const block = blockEl;
    const side = block?.parentElement;
    if (!block || !side) return;
    let mayFollow = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hold = (event: PointerEvent) => {
      if (event.button !== 0) return;
      clearTimeout(timer);
      mayFollow = !(event.target instanceof Node && block.contains(event.target));
      setHeld(true);
    };
    const releaseAfter = (wait: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => setHeld(false), wait);
    };
    const letGo = () => releaseAfter(mayFollow ? SECOND_PRESS : 0);
    // After whatever the end of the press does, the drop and the click included.
    const release = () => releaseAfter(0);
    side.addEventListener('pointerdown', hold, true);
    side.addEventListener('dblclick', release);
    window.addEventListener('pointerup', letGo);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', release);
    onCleanup(() => {
      clearTimeout(timer);
      side.removeEventListener('pointerdown', hold, true);
      side.removeEventListener('dblclick', release);
      window.removeEventListener('pointerup', letGo);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', release);
    });
  });
  type Seen = { touched: Touched | null; open: string[]; uncommitted: Set<string> };
  const live = createMemo((): Seen => ({
    touched: fresh(),
    open: props.open,
    uncommitted: new Set((props.git.state()?.files ?? []).map((file) => file.path)),
  }));
  const seen = createMemo((before: Seen | undefined) => (held() && before ? before : live()));
  const touched = () => seen().touched;
  const whole = () => {
    const now = touched();
    return now !== null && 'files' in now ? now.whole : true;
  };
  const files = () => {
    const now = touched();
    return now !== null && 'files' in now ? now.files : [];
  };
  const rows = createMemo(() => listedRows(files(), seen().open, listed()));
  const rowOf = createMemo(() => new Map(rows().map((row) => [row.path, row])));
  // Rows are made once for each file: a press that opens a file leaves the keyboard on its row.
  const paths = createMemo(() => rows().map((row) => row.path), undefined, {
    equals: (a, b) => a.length === b.length && a.every((one, index) => one === b[index]),
  });
  const lines = createMemo(() => linesOf(files()));
  /** A file the task changed that is not committed yet: said only where the list holds committed files too. */
  const notCommitted = (row: ListedRow) => row.touched !== null && whole() && seen().uncommitted.has(row.path);
  const anyNotCommitted = () => rows().some(notCommitted);
  const wantsTouched = () => listed() !== 'open';
  const empty = () => {
    const now = touched();
    if (wantsTouched() && now === null) return 'Reading what this task changed';
    if (wantsTouched() && now !== null && 'problem' in now) return now.problem;
    return listedEmpty(listed(), whole());
  };

  /** What the files the list holds add and take away, all together. */
  const total = (): JSX.Element => (
    <Show when={wantsTouched() && lines().added + lines().removed > 0}>
      <span class="touched-lines" title="Lines added and taken away, over every file the task changed">
        <Show when={lines().added > 0}>
          <span class="plus">+{lines().added}</span>
        </Show>
        <Show when={lines().removed > 0}>
          <span class="minus">−{lines().removed}</span>
        </Show>
      </span>
    </Show>
  );
  /** Which a row of both lists is: changed by the task, open in the editor, or both. */
  const markOf = (row: ListedRow) => (row.touched && row.open ? 'both' : row.touched ? 'touched' : 'open');
  const MARK_SAYS = {
    touched: 'Changed by this task',
    open: 'Open in the editor',
    both: 'Changed by this task and open in the editor',
  } as const;
  /** One row: the file's name and its folder, how many lines it adds and takes away, and what it is. */
  const inside = (row: ListedRow, pressable: boolean): JSX.Element => (
    <>
      {/* Said first to whoever reads the row aloud: what a press does. */}
      <Show when={pressable}>
        <span class="sr-only">Open </span>
      </Show>
      <span class="touched-name">
        <FileIcon path={row.path} />
        <span class="touched-text">{fileName(row.path)}</span>
        <Show when={row.open && props.dirty(row.path)}>
          <span class="unsaved-dot" role="img" aria-label="not saved" />
        </Show>
      </span>
      <Show when={listed() === 'both'}>
        <span class="touched-mark" data-mark={markOf(row)} title={MARK_SAYS[markOf(row)]}>
          {markOf(row)}
        </span>
      </Show>
      <Show when={folderOfFile(row.path) || notCommitted(row)}>
        <span class="touched-where">
          <Show when={notCommitted(row)}>
            <span class="touched-ring" role="img" aria-label="Not committed" title="Not committed yet" />
          </Show>
          <span class="touched-folder">{folderOfFile(row.path)}</span>
        </span>
      </Show>
      <Show when={row.touched}>{(file) => <FileCount file={file()} />}</Show>
    </>
  );

  return (
    <div class="touched-block" ref={blockEl}>
      <div class="touched-head">
        <h3 class="touched-title" id={titleId}>
          {listedTitle(listed(), whole())}
        </h3>
        {/* Folded, the head still says how much the task changed. */}
        <Show when={folded()}>{total()}</Show>
        <button
          type="button"
          class="touched-fold"
          aria-expanded={!folded()}
          aria-label={folded() ? 'Unfold the list' : 'Fold the list'}
          title={folded() ? 'Unfold the list' : 'Fold the list'}
          onClick={fold}
        >
          <Chevron down={!folded()} />
        </button>
      </div>
      <Show when={!folded()}>
        <div class="touched-bar">
          <div class="switcher touched-as" role="group" aria-label="Which files to list">
            <button
              type="button"
              aria-pressed={listed() === 'touched'}
              title="The files this task changed"
              onClick={() => choose('touched')}
            >
              Touched
            </button>
            <button
              type="button"
              aria-pressed={listed() === 'open'}
              title="The files kept open in the editor"
              onClick={() => choose('open')}
            >
              Open
            </button>
            <button
              type="button"
              aria-pressed={listed() === 'both'}
              title="The files this task changed and the files kept open in the editor"
              onClick={() => choose('both')}
            >
              Both
            </button>
          </div>
          {total()}
        </div>
        <Show when={paths().length > 0} fallback={<p class="touched-note">{empty()}</p>}>
          <ul class="touched-list" aria-labelledby={titleId}>
            <For each={paths()}>
              {(path) => {
                const row = () => rowOf().get(path) ?? { path, touched: null, open: false };
                return (
                  <li class="touched-row" classList={{ current: path === props.current }}>
                    <Show
                      when={row().touched?.kind !== 'deleted'}
                      fallback={
                        <div class="touched-file gone" title={`${path} is deleted`}>
                          {inside(row(), false)}
                        </div>
                      }
                    >
                      <button
                        type="button"
                        class="touched-file"
                        title={path}
                        aria-current={path === props.current ? 'true' : undefined}
                        onClick={() => props.onOpen(path)}
                      >
                        {inside(row(), true)}
                      </button>
                    </Show>
                    <Show when={row().open && listed() !== 'touched'}>
                      <button
                        type="button"
                        class="touched-close"
                        aria-label={`Close the tab of ${path}`}
                        title="Close its tab"
                        onClick={() => props.onClose(path)}
                      >
                        <Icon.Close />
                      </button>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
        <Show when={wantsTouched() && files().length > 0}>
          <p class="touched-foot">
            <Show when={anyNotCommitted()}>
              <span class="touched-ring" aria-hidden="true" />
              <span class="touched-says">not committed</span>
            </Show>
            <button
              type="button"
              class="btn tiny ghost touched-changes"
              onClick={() => go(taskHref(taskId, 'changes'))}
            >
              Open Changes
            </button>
          </p>
        </Show>
      </Show>
    </div>
  );
}

type OpenFile = FileMeta & {
  path: string;
  loading: boolean;
  /** Why the file cannot be shown. */
  problem: string | null;
  /** The version the text was loaded or last saved with; `null` means "save over whatever is there". */
  version: string | null;
  language: string;
  saving: boolean;
  saveProblem: string | null;
  /** The file changed on disk while it has unsaved edits here. */
  stale: boolean;
  /**
   * The user chose their own text over what is on disk ("Keep mine"), and which version on disk
   * that was, once it has been read. That same version is not asked about a second time.
   */
  keptOver: { version: string | null } | null;
  /** The file could not be read when its unsaved text was brought back: it is gone, and why. */
  gone: string | null;
  /** Why the core keeps no copy of the unsaved text, when it does not. */
  backupProblem: string | null;
  /**
   * The file is only looked at: it was opened by one press in the tree and nothing was typed into it.
   * The next file that is looked at takes its tab. A press twice, on its row or on its tab, or a
   * key typed into it, keeps it open.
   */
  passing: boolean;
};

const blank: Omit<OpenFile, 'path' | 'language'> = {
  loading: true,
  problem: null,
  version: null,
  dirty: false,
  line: 1,
  column: 1,
  selection: null,
  agentLines: 0,
  saving: false,
  saveProblem: null,
  stale: false,
  keptOver: null,
  gone: null,
  backupProblem: null,
  passing: false,
};

/**
 * The panel under the views of a task: its terminals, what the project runs, its tests and its problems.
 * There is one for the task, whatever view is on show. Each tab says after its name how things stand.
 */
function BottomPanel(props: {
  task: Task;
  shown: boolean;
  /** Which of its tabs is in front. Kept by the code view, so the task opens with the same one. */
  tab: () => BottomTab;
  setTab: (tab: BottomTab) => void;
  /** What git says of the task's files: the Problems tab says which file is not committed. */
  git: GitWatch;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the code view hands over its own signal, which never changes
  const { tab, setTab } = props;
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  /** The task's agent by name, for the buttons that ask it something. Null for a task worked on by hand. */
  const agentName = () => (isByHand(props.task) ? null : (agentOf(props.task)?.name ?? 'the agent'));
  const canAsk = () => props.task.info.state === 'idle' || props.task.info.state === 'asleep';
  /** The terminal beside the list of problems, as the user asked for it. */
  const [sideBySide, setSideBySide] = createSignal(false);
  const split = () => sideBySide() && tab() === 'problems';
  /** Whether the terminals are in view: their own tab, or beside the problems. */
  const terminalVisible = () => props.shown && bottomOpen() && (tab() === 'terminal' || split());
  // The task's shells: each has a tab of its own in the row below. The first one is
  // started the first time the terminal is opened; all of them live on in the core.
  // With the last one closed there is nothing to show, so the panel folds away.
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const shells = watchShells(taskId, terminalVisible, () => setBottomOpen(false));
  /** The shell's own tab is in front: it is the one shown, and its tab is pressed. */
  const shellOn = (key: number) => props.shown && bottomOpen() && tab() === 'terminal' && shells.current() === key;
  /** The shell is on screen, in its tab or beside the problems. */
  const shellSeen = (key: number) => terminalVisible() && shells.current() === key;
  const pickShell = (key: number) => {
    if (shellOn(key)) setBottomOpen(false);
    else {
      shells.pick(key);
      setTab('terminal');
      setBottomOpen(true);
    }
  };
  const addShell = () => {
    shells.add();
    setTab('terminal');
    setBottomOpen(true);
  };
  // A shell another view started for the task (what a run printed, opened again) comes in front here.
  createEffect(
    on(
      terminalRequest,
      (request) => {
        if (!request || request.taskId !== taskId) return;
        shells.bring(request.termId).then(
          (there) => {
            if (!there) return;
            setTab('terminal');
            setBottomOpen(true);
          },
          // The core could not be asked: the shell is there all the same, and the next look brings it.
          () => {},
        );
      },
      { defer: true },
    ),
  );
  /** With one shell and another tab in front, the shell's tab has no ×: the row reads "Terminal, Run, Tests, Problems". */
  const closable = (key: number) => shellOn(key) || shells.tabs.length > 1;
  /** What a right click on a terminal or on its tab offers besides the clipboard. */
  const shellMenu = (key: number) =>
    shellItems({
      add: addShell,
      close: () => shells.close(key),
      show: shellOn(key) ? undefined : () => pickShell(key),
    });
  /** The shell shown beside the problems. */
  const currentShell = () => shells.tabs.find((shell) => shell.key === shells.current()) ?? null;
  /** Adds what the shell beside the problems printed last to the message, as its menu does. */
  const attachSplit = () => {
    const shell = currentShell();
    if (!shell) return;
    const name = shells.nameOf(shell);
    const terminal = terminalsOf(taskId).find((one) => one.name === name);
    if (terminal) attachOutput(taskId, terminal.name, terminal.read());
    else attachTerminal(taskId);
  };
  // The same for what the project runs: it is read when the tab is first opened.
  const [runUsed, setRunUsed] = createSignal(false);
  createEffect(() => {
    if (props.shown && bottomOpen() && tab() === 'run') setRunUsed(true);
  });

  const pick = (next: BottomTab) => {
    if (bottomOpen() && tab() === next) setBottomOpen(false);
    else {
      setTab(next);
      setBottomOpen(true);
    }
  };

  const startResize = (event: PointerEvent) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = bottomHeight();
    const move = (moved: PointerEvent) => setBottomHeight(startHeight + (startY - moved.clientY));
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  };

  const tabButton = (id: BottomTab, label: JSX.Element) => (
    <button type="button" class="bottom-tab" aria-pressed={bottomOpen() && tab() === id} onClick={() => pick(id)}>
      {label}
    </button>
  );

  return (
    <section class="bottom" aria-label="Terminal, run, tests and problems">
      <Show when={bottomOpen()}>
        <div
          class="bottom-grip"
          onPointerDown={startResize}
          role="separator"
          aria-orientation="horizontal"
          aria-label="Drag to resize the panel"
        />
      </Show>
      <div class="bottom-tabs">
        <For each={shells.tabs}>
          {(shell) => (
            <span
              class="bottom-shell"
              classList={{ on: shellOn(shell.key) }}
              onContextMenu={(event) => showMenu(event, shellMenu(shell.key), shells.nameOf(shell))}
              // The wheel closes what the × closes, where there is a ×.
              {...middleClick(() => closable(shell.key) && void shells.close(shell.key))}
            >
              <button
                type="button"
                class="bottom-tab"
                aria-pressed={shellOn(shell.key)}
                title={shell.running ? `Running: ${shell.running}` : undefined}
                onClick={() => pickShell(shell.key)}
              >
                {/* A shell that runs a command has a dot where the others have the sign of a terminal. */}
                <Show when={shell.running} fallback={<TerminalSign />}>
                  <span class="bottom-dot busy" aria-hidden="true" />
                </Show>
                {shells.nameOf(shell)}
              </button>
              {/* With one shell and another tab in front, the row reads "Terminal, Run, Tests, Problems" and no more. */}
              <Show when={closable(shell.key)}>
                <button
                  type="button"
                  class="bottom-close"
                  aria-label={`Close ${shells.nameOf(shell)}`}
                  title="Close this terminal"
                  onClick={() => void shells.close(shell.key)}
                >
                  <Icon.Close />
                </button>
              </Show>
            </span>
          )}
        </For>
        {/* Before the first shell there is still the tab that starts it. */}
        <Show when={shells.tabs.length === 0}>
          {tabButton(
            'terminal',
            <>
              <TerminalSign />
              Terminal
            </>,
          )}
        </Show>
        <button type="button" class="bottom-add" aria-label="New terminal" title="New terminal" onClick={addShell}>
          <Icon.Plus />
        </button>
        <span class="bottom-rule" aria-hidden="true" />
        {tabButton(
          'run',
          <>
            Run
            <RunTabState taskId={taskId} />
          </>,
        )}
        {/* How many tests are failing, as far as the last runs know, or that a run is under way. */}
        {tabButton(
          'tests',
          <>
            Tests
            <TestsTabState taskId={taskId} />
          </>,
        )}
        {tabButton(
          'problems',
          <>
            Problems
            <ProblemsTabState taskId={taskId} />
          </>,
        )}
        <span class="grow" />
        <Show when={bottomOpen() && tab() === 'problems'}>
          <button
            type="button"
            class="btn tiny bottom-side"
            aria-pressed={sideBySide()}
            title="A terminal beside the list of problems"
            onClick={() => setSideBySide(!sideBySide())}
          >
            <Icon.Split />
            Side by side
          </button>
        </Show>
        <Show when={bottomOpen()}>
          <button type="button" class="btn tiny ghost bottom-hide" onClick={() => setBottomOpen(false)}>
            Hide
            <FoldDownSign />
          </button>
        </Show>
      </div>
      <div
        class="bottom-body"
        classList={{ split: split() }}
        style={{ height: `${bottomHeight()}px`, display: bottomOpen() ? 'flex' : 'none' }}
      >
        <div
          class="bottom-fill shells"
          style={{ display: tab() === 'terminal' || split() ? 'flex' : 'none' }}
          role={split() ? 'region' : undefined}
          aria-label={split() ? 'Terminal beside the problems' : undefined}
        >
          <Show when={split()}>
            <div class="bottom-split-head">
              <TerminalSign />
              <strong class="bottom-split-name">{currentShell() ? shells.nameOf(currentShell()!) : 'Terminal'}</strong>
              <span class="grow" />
              <Show when={agentName()}>
                <button
                  type="button"
                  class="btn tiny ghost"
                  title="Adds what this terminal printed last to your message"
                  onClick={attachSplit}
                >
                  Add the output to your message
                </button>
              </Show>
              <button
                type="button"
                class="bottom-close"
                aria-label="Close the split"
                title="Close the split"
                onClick={() => setSideBySide(false)}
              >
                <Icon.Close />
              </button>
            </div>
          </Show>
          <Show when={shells.problem()}>
            <p class="banner danger flush" role="alert">
              {shells.problem()}
            </p>
          </Show>
          {/* The question is about the terminal in front: closing one that still runs something brings it there. */}
          <Show when={shells.asking()}>
            {(about) => (
              <div class="terminal-note" role="group" aria-label="Close this terminal?">
                <span class="grow">
                  <span class="mono">{about().running}</span> is still running in this terminal. Closing the terminal
                  stops it.
                </span>
                <button type="button" class="btn small" onClick={() => void shells.answer(true)}>
                  Close and stop it
                </button>
                <button type="button" class="btn small ghost" onClick={() => void shells.answer(false)}>
                  Keep it open
                </button>
              </div>
            )}
          </Show>
          <Suspense>
            <For each={shells.tabs}>
              {(shell) => (
                <Show when={shell.used}>
                  <div class="bottom-fill" style={{ display: shells.current() === shell.key ? 'flex' : 'none' }}>
                    <TerminalView
                      taskId={taskId}
                      visible={shellSeen(shell.key)}
                      shell={shell.termId}
                      onShell={(info) => shells.opened(shell.key, info)}
                      menu={() => shellMenu(shell.key)}
                      // What it printed can go with a message, where there is an agent to write to.
                      name={isByHand(props.task) ? undefined : () => shells.nameOf(shell)}
                    />
                  </div>
                </Show>
              )}
            </For>
          </Suspense>
        </div>
        <Show when={runUsed()}>
          <div class="bottom-fill run-fill" style={{ display: tab() === 'run' ? 'flex' : 'none' }}>
            <RunTab task={props.task} visible={props.shown && bottomOpen() && tab() === 'run'} />
          </div>
        </Show>
        <Show when={tab() === 'tests'}>
          <div class="bottom-fill tests-fill">
            <TestsTab
              taskId={taskId}
              onOpen={(path, line) => openInEditor(taskId, path, line)}
              agentName={agentName}
              canAsk={canAsk}
            />
          </div>
        </Show>
        <Show when={tab() === 'problems'}>
          <div class="bottom-fill problems-fill">
            <ProblemsTab
              taskId={taskId}
              onOpen={(path, line, column) => openInEditor(taskId, path, line, column)}
              agentName={agentName}
              canAsk={canAsk}
              changed={(path) => props.git.state()?.files.some((file) => file.path === path) ?? false}
            />
          </div>
        </Show>
      </div>
    </section>
  );
}

function CodeView(props: {
  task: Task;
  shown: boolean;
  git: GitWatch;
  /** Where the panel with the terminals stands while a view other than the code is on show. */
  under: () => HTMLElement | undefined;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task, so the id never changes under it
  const taskId = props.task.info.id;
  const agent = () => agentOf(props.task);
  const agentName = () => agent()?.name ?? 'the agent';
  /** What the ids of this view's tabs start with, so the list of tabs can name the tabs it owns. */
  const tabsId = createUniqueId();

  const [files, setFiles] = createStore<OpenFile[]>([]);
  const tabFolders = createMemo(() => foldersToName(files.map((file) => file.path)));
  const tabTip = createTabTip();
  // The code is shown in panes: one to start with, and more when the user cuts it. Every pane has
  // tabs of its own; `files` holds every file that is open in any of them.
  let paneCount = 1;
  const newPaneId = () => `p${++paneCount}`;
  const [grid, setGrid] = createSignal<Grid>(pane('p1'));
  /** The pane the user is in: a file opened from elsewhere opens there. */
  const [frontId, setFrontId] = createSignal('p1');
  const frontPane = () => paneOf(grid(), frontId()) ?? panesOf(grid())[0]!;
  /** The file in front in the pane the user is in. */
  const current = () => frontPane().current;
  const tabsOf = (id: string) => paneOf(grid(), id)?.tabs ?? [];
  const inPane = (id: string, change: (one: Pane) => Pane) => setGrid(mapPane(grid(), id, change));
  /**
   * Takes a new tree of panes after tabs went: a pane left without tabs goes too, and the user is
   * never left in a pane that is gone.
   */
  const settle = (next: Grid) => {
    const before = panesOf(grid()).map((one) => one.id);
    const tidy = withoutEmpty(next);
    setGrid(tidy);
    if (paneOf(tidy, frontId())) return;
    const earlier = before.slice(0, Math.max(0, before.indexOf(frontId()))).reverse();
    setFrontId(earlier.find((id) => paneOf(tidy, id)) ?? panesOf(tidy)[0]!.id);
  };
  // A search that was left open is open again when the user comes back to the task.
  const [listing, setListing] = createSignal<'all' | 'changed' | 'search'>(findOf(taskId).open ? 'search' : 'all');
  const pickListing = (next: 'all' | 'changed' | 'search') => {
    setListing(next);
    if (findOf(taskId).open !== (next === 'search')) setFind(taskId, { open: next === 'search' });
  };
  /** Counts up each time the search is asked for, so its box takes the keyboard each time. */
  const [findAsked, setFindAsked] = createSignal(0);
  const [problem, setProblem] = createSignal<string | null>(null);
  let panesEl: HTMLDivElement | undefined;
  let host: EditorHost | undefined;
  // Done once the files that were open the last time are open again.
  let restored: Promise<void> = Promise.resolve();
  // What language servers add to the open files. The editor works the same without any.
  const lsp = new LspSession({
    taskId,
    // eslint-disable-next-line solid/reactivity -- a task never moves to another project
    projectId: props.task.info.projectId,
    host: () => host,
    open: (path, line, column) => openInEditor(taskId, path, line, column),
    read: async (path) => (await readFile(taskId, path)).file.text,
  });

  const byPath = (path: string) => (file: OpenFile) => file.path === path;
  const fileAt = (path: string | null) => (path ? files.find((file) => file.path === path) : undefined);

  // The tests of the open files: where they are is asked of the core a moment after the text
  // stops changing, with the text as the editor has it.
  const testLooks = new Map<string, number>();
  const lookForTestsIn = (path: string, wait = 250) => {
    if (!mayHoldTests(path)) return;
    window.clearTimeout(testLooks.get(path));
    testLooks.set(
      path,
      window.setTimeout(() => {
        testLooks.delete(path);
        const text = host?.snapshot(path)?.text;
        if (text !== undefined) void lookForTests(taskId, path, text);
      }, wait),
    );
  };
  onCleanup(() => {
    for (const timer of testLooks.values()) window.clearTimeout(timer);
  });
  // Each mark is where its test is, and says how the test stands: asked for, running, or as it last went.
  createEffect(() => {
    const known = testsOf(taskId);
    for (const file of files) {
      const found = file.loading ? undefined : foundIn(taskId, file.path);
      const separator = found?.separator ?? separatorOf(file.path);
      host?.setTests(
        file.path,
        (found?.tests ?? []).map((test) => {
          const stands = standing(known, file.path, test, separator);
          return {
            line: test.line,
            endLine: test.endLine,
            name: test.name,
            group: test.group,
            state: stands.state,
            stale: stands.stale,
            label: markLabel(test.title, stands),
            message: stands.message,
          };
        }),
      );
    }
  });
  /** Runs a test from the code. What cannot be started is said above the code, where it was asked for. */
  const runTest = (path: string, name: string, group: boolean) => {
    askedAfter = testsOf(taskId)?.run?.at ?? 0;
    void runTests(taskId, { path, name, group }).catch((error: unknown) => {
      askedAfter = null;
      setProblem(message(error));
    });
  };
  // A run asked for from the code that could not tell how the tests went leaves the marks as they
  // were, which says nothing. So the Tests tab comes to the front: what the runner printed is there.
  let askedAfter: number | null = null;
  createEffect(() => {
    const run = testsOf(taskId)?.run;
    if (askedAfter === null || !run || run.at === askedAfter || run.state === 'running') return;
    askedAfter = null;
    if (run.problem) showTestsTab();
  });
  const shown = createMemo(() => fileAt(current()));

  // The message box offers the open files first, and the problems of the one in front.
  createEffect(() => setWork(taskId, { shown: current(), open: files.map((file) => file.path) }));

  /** Tells the rest of the interface what is being edited by hand. */
  const publish = () => {
    const file = shown();
    setWork(taskId, {
      editing: file && file.dirty ? { path: file.path, line: file.line } : null,
      unsaved: files.filter((entry) => entry.dirty).length,
    });
  };

  // What the browser noted of this task's tabs the last time, read at once: the tab of the panel
  // under the code is there from the first moment, so it never changes under a click.
  const tabsKey = `ae.tabs.${taskId}`;
  const noted = ((): unknown => {
    try {
      return JSON.parse(localStorage.getItem(tabsKey) ?? 'null');
    } catch {
      return null;
    }
  })();
  /** The tab of the panel under the code that is in front. */
  const [bottomTab, setBottomTab] = createSignal<BottomTab>(layoutFrom(noted).bottom ?? 'terminal');
  // A tab the user picks while the task is still being opened again is not taken back by what was kept.
  let bottomPicked = false;
  const pickBottomTab = (tab: BottomTab) => {
    bottomPicked = true;
    setBottomTab(tab);
  };
  const showTestsTab = () => {
    pickBottomTab('tests');
    setBottomOpen(true);
  };

  /** Every file with a tab, in the order the tabs are read: pane after pane, each named once. */
  const openTabs = () => [...new Set(panesOf(grid()).flatMap((one) => one.tabs))];
  /** The panes and the one the user is in, to be kept. With one pane there is nothing to keep but its tabs. */
  const panesKept = (): { panes?: Grid; front?: string } =>
    panesOf(grid()).length > 1 ? { panes: grid(), front: frontId() } : {};

  // The tabs, where each was left, and the text of every file not saved are kept by the core, so the
  // task opens as it was left: after another task, a reload, a quit of the app or a crash.
  const backups = createBackups({
    send: (put) => putUnsaved(taskId, put),
    layout: (): Layout => ({
      tabs: openTabs()
        // A file that cannot be read leaves no tab to come back to; a database is not read as text, and is shown.
        .filter((path) => !fileAt(path)?.problem || namedSqlite(path))
        .map((path) => ({ path, ...(host?.placeOf(path) ?? { anchor: 0, head: 0, top: 1 }) })),
      current: current(),
      bottom: bottomTab(),
      ...panesKept(),
      at: Date.now(),
    }),
    copy: (path) => {
      const file = fileAt(path);
      if (!file || file.problem) return null;
      if (file.loading) return undefined;
      if (!file.dirty && !file.gone) return null;
      const snapshot = host?.snapshot(path);
      if (!snapshot) return undefined;
      const keptOver = file.keptOver ? { version: file.keptOver.version } : null;
      // With the steps of undo, so that what was typed can be taken back step by step after coming back.
      return { path, text: snapshot.text, version: file.version, keptOver, undo: host?.undoOf(path) ?? undefined };
    },
    report: (outcome) => {
      for (const [path, why] of outcome) {
        if (path === null) {
          if (why) setProblem(why);
        } else if (fileAt(path)) {
          setFiles(byPath(path), 'backupProblem', why);
        }
      }
    },
  });
  // Until the tabs of the last visit are open again, what they were is not written over.
  let tabsBack = false;
  // The list of tabs is also noted by the browser, at once: a reload right after a change finds it
  // there even if the core has not had it yet. Places in the files go to the core only.
  /** The tabs changed: which are open, which is in front, or the tab of the panel under the code. */
  const rememberTabs = () => {
    if (!tabsBack) return;
    try {
      const note = {
        paths: openTabs(),
        current: current(),
        bottom: bottomTab(),
        ...panesKept(),
        // The tab of the file that is only looked at: a note of this window, like the list itself.
        passing: files.find((file) => file.passing)?.path ?? null,
        at: Date.now(),
      };
      localStorage.setItem(tabsKey, JSON.stringify(note));
    } catch {
      // Storage may be refused; the core keeps the tabs anyway.
    }
    backups.moved();
  };
  /** The caret or the scroll moved in a file. */
  const rememberPlace = () => {
    if (tabsBack) backups.moved();
  };

  /**
   * Opens a file in a tab, or shows the tab it has. `copy` is the text the user left in it unsaved,
   * brought back on top of what is on disk now; when the file changed on disk meanwhile the user is
   * asked whose version to keep, and when it is gone the text is shown all the same, to be saved
   * again or given up.
   *
   * `passing`: the file is only looked at. It takes the tab of the file that was only looked at
   * before it, so that going through files by one press each leaves one tab and not a row of them.
   * Opened without it, a file stays, and one that was only looked at stays from then on.
   */
  const open = async (path: string, copy?: FileCopy, passing = false, into?: string): Promise<boolean> => {
    const named = into !== undefined && paneOf(grid(), into) ? into : undefined;
    const known = fileAt(path);
    if (known) {
      // Open already. With no pane named, the pane that has it comes to the front: the user's own
      // when it has it. A pane that is named gets a tab of it too, beside the one it has elsewhere.
      const has = panesWith(grid(), path).map((one) => one.id);
      const target = named ?? (has.includes(frontId()) ? frontId() : (has[0] ?? frontId()));
      inPane(target, (one) => withTab(one, path));
      setFrontId(target);
      if (!passing && known.passing) {
        setFiles(byPath(path), 'passing', false);
        rememberTabs();
      }
      return !known.loading && !known.problem;
    }
    const target = named ?? frontId();
    // The file that is only looked at in this pane, when nothing was typed into it and no other pane has it.
    const before = passing
      ? tabsOf(target).find((tab) => {
          const file = fileAt(tab);
          return Boolean(file?.passing && !file.dirty && !file.saving && panesWith(grid(), tab).length === 1);
        })
      : undefined;
    if (before !== undefined) {
      // The same tab, for another file: nothing of the one before is kept, for nothing was typed into it.
      host?.close(before);
      setFiles(byPath(before), { ...blank, path, language: languageOf(path).name, passing: true });
      inPane(target, (one) => withTabInstead(one, before, path));
    } else {
      setFiles(files.length, { ...blank, path, language: languageOf(path).name, passing });
      inPane(target, (one) => withTab(one, path));
    }
    setFrontId(target);
    rememberTabs();
    let read: Awaited<ReturnType<typeof readFile>>;
    try {
      read = await readFile(taskId, path);
    } catch (error) {
      if (!copy || !fileAt(path) || !host) {
        setFiles(byPath(path), { loading: false, problem: message(error) });
        return false;
      }
      host.open(path, '', [], languageOf(path));
      host.restoreText(path, copy.text);
      host.restoreUndo(path, copy.text, copy.undo);
      lsp.opened(path);
      lookForTestsIn(path, 0);
      setFiles(byPath(path), { loading: false, version: null, gone: message(error) });
      return true;
    }
    const { file, review } = read;
    if (!fileAt(path) || !host) return false;
    host.open(path, file.text, review.runs, languageOf(path));
    let brought: Partial<OpenFile> = { version: file.version };
    if (copy) {
      // The text on disk as the editor reads it: line endings are its own.
      const disk = { text: host.snapshot(path)?.text ?? file.text, version: file.version };
      const how = restoreCase(copy, disk);
      if (how === 'clean') {
        // It reads as the disk does: nothing to bring back, and the copy can go.
        backups.touch(path);
      } else {
        host.restoreText(path, copy.text);
        // The steps of undo come back with the text they were written down for.
        host.restoreUndo(path, copy.text, copy.undo);
        brought =
          how === 'same'
            ? { version: copy.version, keptOver: copy.keptOver }
            : { version: versionToAsk(copy), stale: true, keptOver: null };
      }
    }
    lsp.opened(path);
    lookForTestsIn(path, 0);
    setFiles(byPath(path), { loading: false, agentLines: review.agentLines, ...brought });
    return true;
  };

  const save = async (path: string) => {
    const file = fileAt(path);
    let snapshot = host?.snapshot(path);
    if (!file || !snapshot || file.saving || file.loading || file.problem) return;
    if (!file.dirty && file.version !== null) return;
    setFiles(byPath(path), { saving: true, saveProblem: null });
    try {
      // A file that is gone is made again, with the folders it was in.
      if (file.gone) await createFile(taskId, path, false).catch(() => {});
      // The language server tidies the text first when it can do so quickly; if not, the file is saved as typed.
      await lsp.format(path);
      snapshot = host?.snapshot(path) ?? snapshot;
      const result = await writeFile(taskId, path, snapshot.text, file.version);
      setFiles(byPath(path), { version: result.file.version, stale: false, keptOver: null, gone: null });
      host?.markSaved(path, snapshot.doc, result.review.runs);
      lsp.saved(path);
      // Saved: its copy is not needed. The core throws it away too; this also stops one on its way.
      backups.touch(path);
      // A file of snippets of the project, saved: what it holds now is what is offered.
      if (isSnippetPath(path)) void readSnippets('');
    } catch (error) {
      const text = message(error);
      setFiles(byPath(path), { saveProblem: text, stale: text.includes('changed on disk') });
    } finally {
      setFiles(byPath(path), 'saving', false);
    }
  };

  const saveEverything = async () => {
    await Promise.all(files.filter((file) => file.dirty).map((file) => save(file.path)));
  };

  /**
   * Closes the tabs of files that are gone, in every pane. There is nothing left to save them to.
   * `keepPanes`: a pane left without tabs stays for now, because tabs are about to be put into it.
   */
  const drop = (paths: string[], keepPanes = false) => {
    const gone = new Set(paths);
    if (!files.some((file) => gone.has(file.path))) return;
    for (const file of files.filter((one) => gone.has(one.path))) host?.close(file.path);
    setFiles(files.filter((file) => !gone.has(file.path)));
    forgetClosed(taskId, paths);
    // What was not saved in them goes too: it was taken away on purpose, it must not come back at the next start.
    for (const path of gone) backups.touch(path);
    const next = mapPanes(grid(), (one) => paths.reduce<Pane>((left, path) => withoutTab(left, path), one));
    if (keepPanes) setGrid(next);
    else settle(next);
    rememberTabs();
    publish();
  };

  /** Files got new names: their tabs are opened again under them, in the panes they were in. */
  const follow = async (moved: { from: string; to: string }[]) => {
    const open_ = moved.filter((one) => fileAt(one.from));
    if (open_.length === 0) return;
    const front = frontId();
    const were = panesOf(grid());
    const to = new Map(open_.map((one) => [one.from, one.to]));
    drop([...to.keys()], true);
    for (const was of were) {
      for (const tab of was.tabs) {
        const name = to.get(tab);
        if (name !== undefined) await open(name, undefined, false, was.id);
      }
    }
    // Every pane has in front what it had, under its new name if it got one.
    let next = grid();
    for (const was of were) {
      const wanted = was.current === null ? null : (to.get(was.current) ?? was.current);
      next = mapPane(next, was.id, (one) =>
        wanted !== null && one.tabs.includes(wanted) ? withTab(one, wanted) : one,
      );
    }
    settle(next);
    if (paneOf(grid(), front)) setFrontId(front);
  };

  /** A file leaves the editor altogether: every tab of it goes, and nothing of it is kept. */
  const forget = (path: string) => {
    host?.close(path);
    setFiles(files.filter((file) => file.path !== path));
    settle(mapPanes(grid(), (one) => withoutTab(one, path)));
    rememberTabs();
    publish();
  };

  /**
   * Closes a tab. With a pane named, and the file open in another pane as well, only that pane's
   * tab goes. The last tab of a file closes the file: what was typed is saved first.
   */
  const close = async (path: string, from?: string) => {
    if (from !== undefined && panesWith(grid(), path).some((one) => one.id !== from)) {
      settle(mapPane(grid(), from, (one) => withoutTab(one, path)));
      noteClosed(taskId, { path, pane: from });
      rememberTabs();
      return;
    }
    // What was typed is never thrown away: closing a tab saves it first.
    if (fileAt(path)?.dirty) await save(path);
    if (fileAt(path)?.dirty) return; // the save was refused; the tab stays so nothing is lost
    // Closed by the user: the key that opens the closed tab again brings it back where it stood.
    for (const one of panesWith(grid(), path)) noteClosed(taskId, { path, pane: one.id });
    forget(path);
  };

  const openInItsPane = (tab: { path: string; pane: string }) => tabsOf(tab.pane).includes(tab.path);
  /** Opens again the tab that was closed last, in the pane it stood in while that pane is there. */
  const reopen = async () => {
    const tab = takeClosed(taskId, openInItsPane);
    if (!tab) return;
    await open(tab.path, undefined, false, tab.pane);
    focusSoon();
  };

  /** Looks at a file on disk again and brings the editor in line with it. */
  const refresh = async (path: string, force = false) => {
    const before = fileAt(path);
    if (!before || before.loading || before.problem || before.saving) return;
    try {
      const { file: disk, review } = await readFile(taskId, path);
      const now = fileAt(path);
      if (!now || !host) return;
      if (disk.version === now.version && !force) {
        host.setRuns(path, review.runs);
      } else if (!now.dirty || force) {
        host.replaceFromDisk(path, disk.text, review.runs);
        setFiles(byPath(path), { version: disk.version, stale: false, saveProblem: null, keptOver: null });
      } else if (now.keptOver && (now.keptOver.version === null || now.keptOver.version === disk.version)) {
        // What is on disk is what the user already said to write over. Word of that change may come
        // after the answer (the watch gathers for a moment), and anything else that has the file read
        // again finds the same: asking a second time would take the answer back.
        setFiles(byPath(path), 'keptOver', { version: disk.version });
      } else {
        setFiles(byPath(path), { stale: true, keptOver: null });
      }
      // The copy of what is not saved goes with what was learnt of the disk.
      if (fileAt(path)?.dirty) backups.touch(path);
    } catch (error) {
      // No answer is not "gone": the file is looked at again once the core is back. Closing the tab here
      // lost it for good, for in Firefox a page that is being left still hears its connection end.
      if (isConnectionLost(error)) return;
      // The file is gone. A tab without edits of its own goes with it; one with edits says so.
      const now = fileAt(path);
      if (now && !now.dirty) void close(path);
      else if (now) setFiles(byPath(path), 'gone', message(error));
    }
  };

  /** Gives up what was typed in a file and not saved: the file is shown as it is on disk, or its tab goes if it is gone. */
  const discard = async (path: string) => {
    const file = fileAt(path);
    if (!file) return;
    if (file.gone) {
      forget(path);
    } else {
      await refresh(path, true);
    }
    backups.touch(path);
  };

  const act = async (work: () => Promise<unknown>) => {
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(message(error));
    }
  };

  const keep = (path: string) =>
    act(async () => {
      await keepFile(taskId, path);
      host?.clearAgentMarks(path);
    });

  const undo = (path: string) =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      const result = await undoFile(taskId, path);
      if (result.review.exists) await refresh(path, true);
      else if (fileAt(path)) {
        forget(path);
        backups.touch(path);
      }
    });

  /** Asks the agent about lines of a file: they go along with the next message. */
  const ask = (path: string, fromLine: number, toLine: number, text: string) => {
    setWork(taskId, { quote: { path, fromLine, toLine, text } });
    document.getElementById(`msg-${taskId}`)?.focus();
  };
  /**
   * Shows the search of the whole project beside the code, with the caret in its box. With
   * something to look for, or a folder to look in, the search is made at once.
   */
  const openFind = (what: { query?: string; include?: string } = {}) => {
    if (what.query !== undefined) setFind(taskId, { query: what.query });
    if (what.include !== undefined) setFind(taskId, { include: what.include, naming: true });
    pickListing('search');
    setSideOpen('files', true);
    setFindAsked(findAsked() + 1);
    if (what.query !== undefined || (what.include !== undefined && findOf(taskId).query !== '')) void searchNow(taskId);
  };
  // The key that asks for the search, pressed anywhere in the task.
  createEffect(
    on(findRequest, () => {
      const request = takeFindRequest(taskId);
      if (!request) return;
      // What is selected on one line is what to look for: in the code when the caret is there, else on the page.
      const view = host?.view;
      const range = view?.hasFocus ? view.state.selection.main : null;
      const selected =
        range && view ? view.state.sliceDoc(range.from, range.to) : (window.getSelection()?.toString() ?? '');
      openFind({ query: request.query ?? seedOf(selected) ?? undefined, include: request.include });
    }),
  );

  /** A file that was only looked at stays from now on. */
  const pin = (path: string) => {
    if (fileAt(path)?.passing) setFiles(byPath(path), 'passing', false);
  };
  /** The keyboard goes to the editor of the pane the user is in, once that editor is on the page. */
  const focusSoon = () => requestAnimationFrame(() => host?.focus());

  /** Cuts a pane in two: the file in front, or the one named, is shown in the new pane as well. */
  const splitOff = (id: string, side: Side, path?: string) => {
    const from = paneOf(grid(), id);
    const file = path ?? from?.current;
    if (!from || !file || !fileAt(file)) return;
    const added = pane(newPaneId(), [file]);
    setGrid(split(grid(), id, side, added));
    setFrontId(added.id);
    pin(file);
    focusSoon();
  };

  /** Where each pane is, in shares of the room the code has. */
  const rects = createMemo(() => rectsOf(grid()));
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((one, index) => one === b[index]);
  // In an order that never changes while a pane lives: an editor moved in the page loses its scroll.
  const paneIds = createMemo(
    () =>
      panesOf(grid())
        .map((one) => one.id)
        .sort(),
    undefined,
    { equals: sameList },
  );
  const sashes = createMemo(() => new Map(sashesOf(grid()).map((sash) => [sash.key, sash])));
  const sashKeys = createMemo(() => [...sashes().keys()], undefined, { equals: sameList });
  const share = (value: number) => `${value * 100}%`;

  /** A tab, or a file of the tree, held over the code: where it is, and what a drop there would do. */
  const [carried, setCarried] = createSignal<{ path: string; x: number; y: number } | null>(null);
  const [aim, setAim] = createSignal<{ id: string; zone: Zone } | null>(null);
  /** How far the pointer moves with the button down before a press on a tab becomes a drag. */
  const CARRY_AFTER = 5;
  let stopCarry: (() => void) | undefined;
  onCleanup(() => stopCarry?.());

  /** What a drop at a point of the screen would do: in which pane, and on which side of it. */
  const aimAtPoint = (x: number, y: number): { id: string; zone: Zone } | null => {
    if (!props.shown) return null;
    const under = document.elementFromPoint(x, y);
    if (!under || !panesEl?.contains(under)) return null;
    const box = under.closest<HTMLElement>('[data-pane]');
    const id = box?.dataset.pane;
    if (!box || !id) return null;
    // Over the tabs of a pane the drop lands among them.
    if (under.closest('.tabs')) return { id, zone: 'middle' };
    const at = box.getBoundingClientRect();
    return { id, zone: zoneAt((x - at.left) / at.width, (y - at.top) / at.height) };
  };

  /**
   * A file is dropped on a pane. In the middle it joins the tabs of that pane; near an edge a new
   * pane is cut on that side for it. A tab that was dragged moves; a file from the tree is opened.
   */
  const land = (path: string, from: string | null, at: { id: string; zone: Zone }) => {
    if (at.zone === 'middle') {
      if (from === null) void open(path, undefined, false, at.id).then(focusSoon);
      if (from === null || from === at.id) return;
      const joined = mapPane(grid(), at.id, (one) => withTab(one, path));
      settle(mapPane(joined, from, (one) => withoutTab(one, path)));
      setFrontId(at.id);
    } else {
      // The only tab of a pane, dropped at an edge of that pane: it is alone in a pane already.
      if (from === at.id && tabsOf(from).length === 1) return;
      const added = pane(newPaneId(), from === null ? [] : [path]);
      const cut = split(grid(), at.id, at.zone, added);
      if (from === null) {
        setGrid(cut);
        void open(path, undefined, false, added.id).then(focusSoon);
        return;
      }
      settle(mapPane(cut, from, (one) => withoutTab(one, path)));
      setFrontId(added.id);
    }
    pin(path);
    rememberTabs();
    focusSoon();
  };

  /** A tab was pressed: if the pointer goes on with the button down, the tab is dragged. */
  const pressTab = (event: PointerEvent, path: string, from: string) => {
    if (event.button !== 0 || event.pointerType === 'touch') return;
    if (event.target instanceof Element && event.target.closest('.close')) return;
    const start = { x: event.clientX, y: event.clientY };
    const move = (moved: PointerEvent) => {
      if (!carried() && Math.hypot(moved.clientX - start.x, moved.clientY - start.y) < CARRY_AFTER) return;
      if (!carried()) {
        document.body.classList.add('tree-dragging');
        window.getSelection()?.removeAllRanges();
        tabTip.hide();
      }
      setCarried({ path, x: moved.clientX, y: moved.clientY });
      setAim(aimAtPoint(moved.clientX, moved.clientY));
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', dropped);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('blur', end);
      window.removeEventListener('keydown', key, true);
      document.body.classList.remove('tree-dragging');
      setCarried(null);
      setAim(null);
      stopCarry = undefined;
    };
    const dropped = () => {
      const [was, at] = [carried(), aim()];
      end();
      if (!was) return;
      // The press that ends a drag is not a click on the tab it started from.
      const swallow = (click: MouseEvent) => {
        click.stopPropagation();
        click.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      if (at) land(path, from, at);
    };
    const key = (pressed: KeyboardEvent) => {
      if (pressed.key !== 'Escape' || !carried()) return;
      pressed.preventDefault();
      pressed.stopPropagation();
      end();
    };
    stopCarry?.();
    stopCarry = end;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', dropped);
    window.addEventListener('pointercancel', end);
    window.addEventListener('blur', end);
    window.addEventListener('keydown', key, true);
  };

  // A file dragged from the tree is dropped the same way.
  onCleanup(
    registerCodeDrop(taskId, {
      aim: (x, y) => {
        const at = aimAtPoint(x, y);
        setAim(at);
        return at !== null;
      },
      drop: (x, y, path) => {
        const at = aimAtPoint(x, y);
        setAim(null);
        if (!at) return false;
        land(path, null, at);
        return true;
      },
      clear: () => setAim(null),
    }),
  );

  /** What git says of each file and folder, for the tree: read anew whenever git is. */
  const treeMarks = createMemo(() => gitMarks(props.git.state()?.files ?? []));
  /** The files with a failing test, for the tree: known anew after every run and every change. */
  const failing = createMemo(() => failingIn(testsOf(taskId)?.tests ?? []));

  /** What the lists of files and the tabs borrow for their menus. */
  const reviewing: FileReviewing = { keep, undo, dirty: (path) => fileAt(path)?.dirty ?? false };

  /** What is wrong in the files of snippets of the project, said in the line under the code. */
  const [snippetProblems, setSnippetProblems] = createSignal<FileProblem[]>([]);
  /** Reads the snippets the project brings, one read at a time, and offers them in every open file. */
  const readSnippets = oneAtATime(async () => {
    const read = await readProjectSnippets(taskId);
    host?.setProjectSnippets(read.snippets);
    setSnippetProblems(read.problems);
  });

  onMount(() => {
    host = new EditorHost({
      short: agent()?.short ?? 'Ag',
      onMeta: (path, meta) => {
        setFiles(byPath(path), meta);
        // A key typed into a file that was only looked at keeps it open.
        if (meta.dirty && fileAt(path)?.passing) {
          setFiles(byPath(path), 'passing', false);
          rememberTabs();
        }
        publish();
        lsp.changed(path);
      },
      onClosed: (path) => {
        lsp.closed(path);
        forgetTests(taskId, path);
      },
      onText: (path) => {
        backups.touch(path);
        lookForTestsIn(path);
      },
      onTest: (path, mark) => runTest(path, mark.name, mark.group),
      onPlace: rememberPlace,
      onSave: (path) => void save(path),
      onUserEdit: () => {
        // Two hands in one file make a mess: when the user starts typing, the agent's turn stops.
        if (props.task.info.state === 'running' && !workOf(taskId).pausedByTyping) {
          setWork(taskId, { pausedByTyping: true });
          void cancelTurn(taskId).catch(() => {});
        }
      },
      onAsk: ask,
      onSplit: (side) => splitOff(frontId(), side),
    });
    // A right click in the code, and the keys that stand in for one.
    const onCodeMenu = (event: MouseEvent) => {
      const id =
        event.target instanceof Element ? event.target.closest<HTMLElement>('[data-pane]')?.dataset.pane : undefined;
      const view = id === undefined ? undefined : host?.viewOf(id);
      const file = id === undefined ? undefined : fileAt(paneOf(grid(), id)?.current ?? null);
      if (!file || !host || !view || event.defaultPrevented) return;
      // Only the code itself: the box "Find" types into keeps the system's menu, and a note that
      // hangs over the code is a text like any other.
      if (leftToSystem(event) || !(event.target instanceof Element && event.target.closest('.cm-scroller'))) return;
      setFrontId(id!);
      const { items, label, at } = codeMenu(event, {
        view,
        path: file.path,
        dirty: file.dirty,
        agentLines: file.agentLines,
        agentName: agentName(),
        byHand: isByHand(props.task),
        ask,
        save: (path) => void save(path),
        keep,
        undo,
        findInProject: (query) => openFind({ query: query ?? undefined }),
      });
      // The editor gives itself the keyboard: that is what puts its caret back where it was.
      showMenu(event, items, label, { plain: true, at, giveBack: () => host?.focus() });
    };
    panesEl!.addEventListener('contextmenu', onCodeMenu);

    const stopSaver = registerSaver(taskId, saveEverything);
    // Asked for when the app is about to close.
    const stopFlusher = registerFlusher(taskId, backups.flush);
    void readSnippets('');
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    const stopEvents = core.onEvent((event) => {
      if (event.event === 'review.changed' && event.data.taskId === taskId) {
        for (const path of event.data.paths as string[]) {
          if (fileAt(path)) void refresh(path);
        }
      }
      // Something outside the editor wrote to the task's folder: the open files it touched are read again.
      if (event.event === 'files.disk' && event.data.taskId === taskId) {
        const open = files.map((file) => file.path);
        for (const path of filesToRead(event.data as DiskBatch, open)) void refresh(path);
      }
      // A file of snippets of the project was made, saved, renamed or removed, here or outside: they are read anew.
      const about = ['files.disk', 'files.changed', 'review.changed'].includes(event.event);
      if (about && event.data.taskId === taskId && touchesSnippets(event.data as DiskBatch)) void readSnippets('');
      // The core may be another one, and what happened meanwhile was not heard.
      if (event.event === 'link.open') void readSnippets('');
      // The core is back: whatever could not be kept while it was away is sent again.
      if (event.event === 'link.open') {
        for (const file of files) if (file.dirty || file.gone) backups.touch(file.path);
        rememberPlace();
        // What happened to the open files meanwhile was not heard either.
        for (const file of files) void refresh(file.path);
      }
    });
    // Coming back to the window: another program may have changed the files meanwhile.
    const onFocus = () => {
      for (const file of files) void refresh(file.path);
    };
    // The window is going, or may be about to (hidden, or closed by the system): what is not kept yet goes now.
    const onHidden = () => {
      if (document.visibilityState === 'hidden') void backups.flush();
    };
    const onPageHide = () => void backups.flush();
    const onLeave = (event: BeforeUnloadEvent) => {
      // The question is asked only when some edit is not kept by the core: everything else comes back.
      const kept = backups.settled() && !files.some((file) => file.dirty && file.backupProblem);
      void backups.flush();
      if (!kept && files.some((file) => file.dirty)) event.preventDefault();
    };
    // The key that opens the closed tab again, pressed anywhere in the task: it is taken on its way
    // down, before the code or a terminal makes something else of it.
    const onReopenKey = (event: KeyboardEvent) => {
      if (!isReopenKey(event, onMac)) return;
      event.preventDefault();
      event.stopPropagation();
      // Something lies over the task and has the keyboard, or the task is looked at as it was: not now.
      if (document.querySelector('[role="dialog"]') || workOf(taskId).lookBack !== null) return;
      if (!props.shown) go(taskHref(taskId, 'code'));
      void reopen();
    };
    window.addEventListener('keydown', onReopenKey, true);
    window.addEventListener('focus', onFocus);
    window.addEventListener('beforeunload', onLeave);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onHidden);

    // Open what was open the last time this task was on screen, with what was typed and not saved.
    restored = (async () => {
      let kept: Awaited<ReturnType<typeof readUnsaved>> | null = null;
      try {
        kept = await readUnsaved(taskId);
      } catch {
        // The core did not answer: the tabs the browser kept, if any.
      }
      const layout = layoutToRestore(kept?.layout, noted);
      const copies = new Map((kept?.files ?? []).map((copy) => [copy.path, copy]));
      for (const path of tabsToOpen(layout, copies.keys())) await open(path, copies.get(path));
      // A file that is gone meanwhile leaves no dead tab behind, unless it held text of the user's.
      // A database is not read as text either, but it is shown: its tab stays.
      const dead = files.filter((file) => file.problem && !namedSqlite(file.path)).map((file) => file.path);
      setFiles(files.filter((file) => !dead.includes(file.path)));
      let next = mapPanes(grid(), (one) => dead.reduce<Pane>((left, path) => withoutTab(left, path), one));
      for (const tab of layout.tabs) {
        const file = fileAt(tab.path);
        if (file && !file.loading) host?.place(tab.path, tab);
      }
      // The file that was only looked at is only looked at still, unless it came back with text of the user's.
      const looked = (noted as { passing?: unknown } | null)?.passing;
      if (typeof looked === 'string' && !copies.has(looked) && fileAt(looked) && !fileAt(looked)!.dirty) {
        setFiles(byPath(looked), 'passing', true);
      }
      // The panes as they were left. A file none of them names goes to the first.
      const back = gridFrom(
        layout.panes,
        files.map((file) => file.path),
      );
      if (back) {
        const named = new Set(panesOf(back).flatMap((one) => one.tabs));
        const first = panesOf(back)[0]!.id;
        const rest = files.map((file) => file.path).filter((path) => !named.has(path));
        next = mapPane(back, first, (one) => ({
          ...one,
          tabs: [...one.tabs, ...rest],
          current: one.current ?? rest[0] ?? null,
        }));
        // A new pane never takes the name of one that came back.
        paneCount = Math.max(paneCount, ...panesOf(next).map((one) => Number(/^p(\d+)$/.exec(one.id)?.[1] ?? 0)));
      } else {
        const wanted = layout.current;
        next = mapPane(next, frontId(), (one) =>
          wanted && one.tabs.includes(wanted) ? { ...one, current: wanted } : { ...one, current: one.tabs[0] ?? null },
        );
      }
      settle(next);
      if (back && layout.front !== undefined && paneOf(grid(), layout.front)) setFrontId(layout.front);
      // The browser's note gave the panel its tab at once; the core's is for when the browser has none.
      if (layout.bottom && !layoutFrom(noted).bottom && !bottomPicked) setBottomTab(layout.bottom);
    })()
      .catch(() => {})
      .finally(() => {
        tabsBack = true;
        rememberTabs();
      });

    onCleanup(() => {
      // The tabs as they are, and a copy of every unsaved file: should the save below be refused
      // (the file changed on disk meanwhile), the text is still there the next time.
      void backups.flush();
      // Leaving the task writes no file: only the user says when a file is saved. What was typed is
      // kept as a copy, and is there again, not saved, when the task is come back to.
      setWork(taskId, { editing: null, unsaved: 0 });
      stopSaver();
      stopFlusher();
      backups.dispose();
      stopEvents();
      window.removeEventListener('keydown', onReopenKey, true);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('beforeunload', onLeave);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onHidden);
      lsp.dispose();
      host?.destroy();
      host = undefined;
    });
  });

  // Which tabs each pane has, which is in front, where the panes are and which the user is in: all of it is kept.
  createEffect(() => {
    grid();
    frontId();
    shown();
    rememberTabs();
  });
  createEffect(on(bottomTab, rememberTabs, { defer: true }));

  // Something elsewhere asked to see a file: a search hit, a file named in the conversation.
  createEffect(
    on(openRequest, (request) => {
      if (!request || request.taskId !== taskId) return;
      // A hit of the search may lead here from another task or from Home, while the tabs of the
      // last visit are still being opened. Those come first: the file asked for is then the one
      // in front, and stays there.
      const asked = restored.then(() => open(request.path));
      void asked.then((ready) => {
        if (!ready || current() !== request.path) return;
        host?.show(request.path, frontId());
        if (request.line) host?.reveal(request.line, request.column ?? 1, request.length ?? 0);
        else host?.focus();
      });
    }),
  );

  /** One pane of the code: its tabs, what is to be said of the file in front, and its editor. */
  const PaneBox = (p: { id: string }): JSX.Element => {
    let el: HTMLDivElement | undefined;
    const me = () => paneOf(grid(), p.id);
    const here = () => me()?.current ?? null;
    const mine = createMemo(() =>
      (me()?.tabs ?? []).map((path) => fileAt(path)).filter((file): file is OpenFile => file !== undefined),
    );
    const showing = createMemo(() => fileAt(here()));
    const visible = () => {
      const file = showing();
      return Boolean(file && !file.loading && !file.problem);
    };
    const tip = (file: OpenFile, index: number) => ({
      id: `${tabsId}-tip-${p.id}-${index}`,
      path: file.path,
      dirty: file.dirty,
    });
    /** Which pane this is of how many, as one reads them: said only when there is more than one. */
    const place = () => {
      const all = panesOf(grid());
      return all.length > 1 ? `Pane ${all.findIndex((one) => one.id === p.id) + 1} of ${all.length}` : undefined;
    };
    // The file in front in the tabs of this pane is the one in its editor.
    createEffect(() => {
      if (!host || !el) return;
      host.addView(p.id, el);
      const file = showing();
      if (file && !file.loading && !file.problem) host.show(file.path, p.id);
      else host.hide(p.id);
    });
    createEffect(() => {
      if (frontId() === p.id) host?.front(p.id);
    });
    onCleanup(() => host?.removeView(p.id));
    const rect = () => rects().get(p.id) ?? { left: 0, top: 0, width: 1, height: 1 };
    return (
      <div
        class="pane"
        classList={{ front: frontId() === p.id }}
        data-pane={p.id}
        role={place() ? 'group' : undefined}
        aria-label={place()}
        style={{
          left: share(rect().left),
          top: share(rect().top),
          width: share(rect().width),
          height: share(rect().height),
        }}
        onPointerDown={() => setFrontId(p.id)}
        onFocusIn={() => setFrontId(p.id)}
      >
        <Show when={mine().length > 0}>
          <div class="tabs" role="group" aria-label="Open files">
            {/* A list of tabs may hold nothing but tabs, and each tab here has a Close button next to it.
                So the list is an element of its own that owns the tabs by their ids. */}
            <span
              role="tablist"
              aria-label="Open files"
              aria-owns={mine()
                .map((_, index) => `${tabsId}-${p.id}-${index}`)
                .join(' ')}
            />
            <For each={mine()}>
              {(file, index) => (
                <span
                  class="tab"
                  aria-current={file.path === here() ? 'true' : undefined}
                  onContextMenu={(event) =>
                    showMenu(
                      event,
                      tabItems(
                        file,
                        {
                          cwd: props.task.info.cwd,
                          open: mine(),
                          agentName: agentName(),
                          uncommitted: Boolean(props.git.state()?.files.some((one) => one.path === file.path)),
                        },
                        {
                          save,
                          close: (path) => close(path, p.id),
                          split: (path, side) => splitOff(p.id, side, path),
                          reopen: { can: hasClosed(taskId, openInItsPane), run: reopen },
                          discard: (path) => void discard(path),
                          keep,
                          undo,
                          showChanges: (path) => showChangesOf(taskId, path),
                          // By hand there is nobody to write to.
                          attach: isByHand(props.task)
                            ? undefined
                            : (path) => void addWaiting(taskId, { kind: 'path', path, folder: false }),
                        },
                      ),
                      file.path,
                    )
                  }
                  {...middleClick(() => void close(file.path, p.id))}
                  onPointerEnter={(event) =>
                    event.pointerType === 'mouse' && tabTip.show(event.currentTarget, tip(file, index()))
                  }
                  onPointerLeave={tabTip.hide}
                  onPointerDown={(event) => {
                    tabTip.hide();
                    pressTab(event, file.path, p.id);
                  }}
                >
                  <button
                    type="button"
                    class="open"
                    role="tab"
                    id={`${tabsId}-${p.id}-${index()}`}
                    aria-selected={file.path === here()}
                    aria-describedby={tabTip.shown()?.id === tip(file, index()).id ? tip(file, index()).id : undefined}
                    classList={{ passing: file.passing }}
                    aria-description={
                      file.passing
                        ? 'Only looked at: the next file you look at takes this tab. Press it twice to keep it open.'
                        : undefined
                    }
                    onClick={() => {
                      inPane(p.id, (one) => withTab(one, file.path));
                      setFrontId(p.id);
                    }}
                    onDblClick={() => {
                      // Pressed twice, a file that was only looked at stays.
                      setFiles(byPath(file.path), 'passing', false);
                      rememberTabs();
                    }}
                    onFocus={(event) =>
                      // Reached with the keyboard, the tab says its path at once; a click needs no telling.
                      event.currentTarget.matches(':focus-visible') &&
                      tabTip.show(event.currentTarget.parentElement!, tip(file, index()), 0)
                    }
                    onBlur={tabTip.hide}
                    onKeyDown={(event) => event.key === 'Escape' && tabTip.hide()}
                  >
                    <FileIcon path={file.path} />
                    <span>
                      {/* Two open files of one name: each tab writes the folder of its file in front. */}
                      <Show when={tabFolders()[file.path]}>
                        {(folder) => <span class="tab-where">{folder()}</span>}
                      </Show>
                      {baseName(file.path)}
                    </span>
                    <Show when={file.dirty}>
                      <span class="unsaved-dot" role="img" aria-label="not saved" />
                    </Show>
                  </button>
                  <button
                    type="button"
                    class="close"
                    aria-label={`Close ${tabFolders()[file.path] ? file.path : baseName(file.path)}`}
                    onClick={() => void close(file.path, p.id)}
                  >
                    <Icon.Close />
                  </button>
                </span>
              )}
            </For>
            <span class="grow" />
            <Show when={showing()}>
              {(file) => (
                <>
                  <LspBadge lsp={lsp} path={file().path} />
                  <span class="tab-note">{file().language}</span>
                  <button
                    type="button"
                    class="pane-split"
                    aria-label="Split to the right"
                    title={`Split to the right (${modKey}\\). With ${onMac ? 'Option' : 'Alt'} held: down`}
                    onClick={(event) => splitOff(p.id, event.altKey ? 'down' : 'right')}
                  >
                    <Icon.Split />
                  </button>
                </>
              )}
            </Show>
          </div>
        </Show>

        <Show when={showing()}>
          {(file) => (
            <>
              <Show when={file().agentLines > 0}>
                <div class="banner review">
                  <Chip agentId={props.task.info.agentId} short={agent()?.short ?? 'Ag'} />
                  <span class="grow">{agentName()} wrote the highlighted lines. You have not reviewed them yet.</span>
                  <button type="button" class="btn small" onClick={() => void keep(file().path)}>
                    Keep
                  </button>
                  <button
                    type="button"
                    class="btn small ghost"
                    disabled={file().dirty}
                    title={file().dirty ? 'Save your own edits first' : undefined}
                    onClick={() => void undo(file().path)}
                  >
                    Undo
                  </button>
                </div>
              </Show>
              <Show when={file().stale}>
                <div class="banner warn" role="alert">
                  <span class="grow">{baseName(file().path)} changed on disk while you were editing it.</span>
                  <button
                    type="button"
                    class="btn small"
                    onClick={() => void refresh(file().path, true).then(() => host?.focus())}
                  >
                    Load the version on disk
                  </button>
                  <button
                    type="button"
                    class="btn small ghost"
                    onClick={() => {
                      setFiles(byPath(file().path), {
                        stale: false,
                        version: null,
                        saveProblem: null,
                        keptOver: { version: null },
                      });
                      backups.touch(file().path);
                      // Back to the code, so the next key press, such as the one that saves, lands there.
                      host?.focus();
                    }}
                  >
                    Keep mine
                  </button>
                </div>
              </Show>
              <Show when={file().gone && !file().stale}>
                <div class="banner warn" role="alert" title={file().gone ?? undefined}>
                  <span class="grow">
                    {baseName(file().path)} is not on disk any more. What you typed in it is still here.
                  </span>
                  <button type="button" class="btn small" onClick={() => void save(file().path)}>
                    Save it again
                  </button>
                  <button
                    type="button"
                    class="btn small ghost"
                    onClick={() => void discard(file().path).then(() => host?.focus())}
                  >
                    Discard it
                  </button>
                </div>
              </Show>
              <Show when={file().saveProblem && !file().stale}>
                <p class="banner danger" role="alert">
                  <span class="grow">Not saved: {file().saveProblem}</span>
                </p>
              </Show>
            </>
          )}
        </Show>

        <Switch>
          <Match when={mine().length === 0}>
            <div class="center-note">
              <h2>Pick a file on the left</h2>
              <Show
                when={!isByHand(props.task)}
                fallback={<p>It opens here. Edit it like in any editor; {modKey}S saves.</p>}
              >
                <p>
                  It opens here, next to the conversation. Edit it like in any editor; {modKey}S saves, and{' '}
                  {agentName()} is told what you changed.
                </p>
              </Show>
              {/* With the files folded away there is nothing on the left to pick from. */}
              <Show when={!sideOpen('files')}>
                <button type="button" class="btn small" onClick={() => setSideOpen('files', true)}>
                  Show the files
                </button>
              </Show>
            </div>
          </Match>
          <Match when={showing()?.problem}>
            {/* A file that is not text may be a database of SQLite: then its tables are shown. Made anew for each file. */}
            <Show when={showing()!.path} keyed>
              {(path) => (
                <SqliteFile
                  taskId={taskId}
                  path={path}
                  toQueries={() => go(taskHref(taskId, 'preview'))}
                  otherwise={
                    <div class="center-note">
                      <h2>This file cannot be shown</h2>
                      <p>{showing()?.problem}</p>
                    </div>
                  }
                />
              )}
            </Show>
          </Match>
          <Match when={showing()?.loading}>
            <div class="center-note">
              <p>Reading the file</p>
            </div>
          </Match>
        </Switch>

        <div class="editor" ref={el} style={{ display: visible() ? undefined : 'none' }} />
      </div>
    );
  };

  /** The line between two panes: dragged, it gives one more room and the other less. */
  const SashBar = (p: { name: string }): JSX.Element => {
    const sash = () => sashes().get(p.name);
    const moveTo = (to: number) => {
      const one = sash();
      if (one) setGrid(moveSash(grid(), one.path, one.index, to));
    };
    const start = (event: PointerEvent) => {
      const first = sash();
      if (event.button !== 0 || !first) return;
      event.preventDefault();
      const rows = first.dir === 'column';
      const move = (moved: PointerEvent) => {
        const box = panesEl!.getBoundingClientRect();
        moveTo(rows ? (moved.clientY - box.top) / box.height : (moved.clientX - box.left) / box.width);
      };
      const end = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', end);
        window.removeEventListener('pointercancel', end);
        window.removeEventListener('blur', end);
        document.body.classList.remove('pane-resizing', 'rows');
      };
      document.body.classList.add('pane-resizing');
      if (rows) document.body.classList.add('rows');
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', end);
      window.addEventListener('pointercancel', end);
      window.addEventListener('blur', end);
    };
    const onKey = (event: KeyboardEvent) => {
      const one = sash();
      if (!one) return;
      const [less, more] = one.dir === 'row' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (event.key !== less && event.key !== more) return;
      event.preventDefault();
      const at = one.dir === 'row' ? one.rect.left : one.rect.top;
      moveTo(at + (event.key === more ? 0.02 : -0.02));
    };
    return (
      <Show when={sash()}>
        {(one) => (
          <div
            class={`pane-sash ${one().dir}`}
            role="separator"
            tabindex="0"
            aria-orientation={one().dir === 'row' ? 'vertical' : 'horizontal'}
            aria-label="Drag to give one pane more room and the other less"
            aria-valuenow={Math.round(one().share * 100)}
            aria-valuemin="0"
            aria-valuemax="100"
            title="Drag to resize. Press twice to share the room evenly"
            style={{
              left: share(one().rect.left),
              top: share(one().rect.top),
              width: one().dir === 'row' ? undefined : share(one().rect.width),
              height: one().dir === 'row' ? share(one().rect.height) : undefined,
            }}
            onPointerDown={start}
            onDblClick={() => setGrid(evenSash(grid(), one().path, one().index))}
            onKeyDown={onKey}
          />
        )}
      </Show>
    );
  };

  // The terminals, what the project runs and its problems are wanted under every view, not only
  // under the code. The panel is made once and moved: under the code it stands in the middle
  // column, as it always did; with another view on show it stands under that view. Being one and
  // the same, a terminal shows after the move what it showed before it.
  let underCode: HTMLDivElement | undefined;
  const panel = (
    <BottomPanel task={props.task} shown tab={bottomTab} setTab={pickBottomTab} git={props.git} />
  ) as HTMLElement;
  createEffect(() => {
    const place = props.shown ? underCode : props.under();
    if (place && panel.parentElement !== place) place.append(panel);
  });

  const editorVisible = () => {
    const file = shown();
    return Boolean(file && !file.loading && !file.problem);
  };

  return (
    <>
      <section
        class="files"
        aria-label="Files of this task"
        style={{
          // Folded away it is only not drawn: the tree keeps what was opened in it.
          display: props.shown && sideOpen('files') ? undefined : 'none',
          'flex-basis': `${sideWidth('files')}px`,
        }}
      >
        <div class="files-head">
          <h2 class="pane-title grow">Files</h2>
          <button type="button" class="seg" aria-pressed={listing() === 'all'} onClick={() => pickListing('all')}>
            All
          </button>
          <button
            type="button"
            class="seg"
            aria-pressed={listing() === 'changed'}
            onClick={() => pickListing('changed')}
          >
            Changed{props.task.changed.length > 0 ? ` ${props.task.changed.length}` : ''}
          </button>
          <button
            type="button"
            class="seg icon"
            aria-label="Find in the project"
            aria-pressed={listing() === 'search'}
            title={`Find in the project (${findKeys})`}
            onClick={() => (listing() === 'search' ? pickListing('all') : openFind())}
          >
            <Icon.Search />
          </button>
          <button
            type="button"
            class="side-fold"
            aria-label="Hide the files"
            title={`Hide the files (${sideKeys.files})`}
            onClick={() => foldSide('files')}
          >
            <Icon.SideLeft />
          </button>
        </div>
        {/* Over the tree of all files: what the task changed, what is open, or both. */}
        <Show when={listing() === 'all'}>
          <TouchedList
            task={props.task}
            shown={props.shown && sideOpen('files')}
            git={props.git}
            open={openTabs().filter((path) => !fileAt(path)?.passing)}
            current={current()}
            dirty={(path) => fileAt(path)?.dirty ?? false}
            onOpen={(path) => void open(path)}
            onClose={(path) => void close(path)}
          />
        </Show>
        <div class="tree-fill" style={{ display: listing() === 'all' ? undefined : 'none' }}>
          <FileTree
            task={props.task}
            current={current()}
            marks={treeMarks()}
            failing={failing()}
            onOpen={(path) => void open(path)}
            onLook={(path) => void open(path, undefined, true)}
            onMoved={(moved) => void follow(moved)}
            onGone={(paths) => void drop(paths)}
            review={reviewing}
            onFindIn={(folder) => openFind({ include: folderGlob(folder) })}
          />
        </div>
        <Show when={listing() === 'changed'}>
          <ChangedList
            task={props.task}
            current={current()}
            onOpen={(path) => void open(path)}
            onPutBack={(path) => void undo(path)}
            review={reviewing}
            marks={treeMarks()}
          />
        </Show>
        <Show when={listing() === 'search'}>
          <FindPanel
            task={props.task}
            shown={props.shown && sideOpen('files')}
            focus={findAsked()}
            unsaved={files.filter((file) => file.dirty).map((file) => file.path)}
            onOpen={(path, line, column, length) => openInEditor(taskId, path, line, column, length)}
            toEditor={() => host?.focus()}
            saveAll={saveEverything}
          />
        </Show>
      </section>
      <SideGrip
        side="files"
        label="Drag to make the files wider or narrower"
        hidden={!props.shown || !sideOpen('files')}
      />

      <section
        class={`center ${toneOf(props.task.info.agentId)}`}
        style={{ display: props.shown ? undefined : 'none' }}
      >
        <Show when={problem()}>
          <p class="banner danger" role="alert">
            <span class="grow">{problem()}</span>
            <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
              Dismiss
            </button>
          </p>
        </Show>

        <div class="panes" ref={panesEl} classList={{ split: paneIds().length > 1 }}>
          <tabTip.Tip />
          <For each={paneIds()}>{(id) => <PaneBox id={id} />}</For>
          <For each={sashKeys()}>{(name) => <SashBar name={name} />}</For>
          {/* Where a file that is being dragged would open: the pane, or the half a new pane would take. */}
          <Show when={aim()}>
            {(at) => {
              const lit = () => {
                const room = rects().get(at().id) ?? { left: 0, top: 0, width: 1, height: 1 };
                const zone = zoneRect(at().zone);
                return {
                  left: share(room.left + zone.left * room.width),
                  top: share(room.top + zone.top * room.height),
                  width: share(zone.width * room.width),
                  height: share(zone.height * room.height),
                };
              };
              return <div class="pane-drop" data-zone={at().zone} style={lit()} aria-hidden="true" />;
            }}
          </Show>
        </div>
        {/* The tab that is being dragged, by its name, next to the pointer. */}
        <Show when={carried()}>
          {(drag) => (
            <div class="tree-drag" style={{ left: `${drag().x + 12}px`, top: `${drag().y + 8}px` }} aria-hidden="true">
              {baseName(drag().path)}
            </div>
          )}
        </Show>

        <Show when={editorVisible() && shown()}>
          {(file) => (
            <div class="statusline">
              <span>
                Line {file().line}, column {file().column}
              </span>
              <span classList={{ unsaved: file().dirty }}>
                {file().saving ? 'Saving' : file().dirty ? `Not saved · ${modKey}S saves` : 'Saved'}
              </span>
              {/* Unsaved text is kept by the editor until it is saved; when it cannot be, that is said here. */}
              <Show when={file().dirty && file().backupProblem}>
                <span class="backup-problem" role="alert">
                  {file().backupProblem}
                </span>
              </Show>
              <IndentStatus indent={host?.indentInUse(file().path)} />
              <SnippetProblems problems={snippetProblems()} onOpen={(path) => void open(path)} />
              <LspStatus lsp={lsp} path={file().path} />
              <span class="grow" />
              {/* Worked on by hand, the task has nobody to ask. */}
              <Show when={!isByHand(props.task)}>
                <span>
                  Select code and press <span class="mono soft">{modKey}K</span> to ask {agentName()} about it
                </span>
              </Show>
            </div>
          )}
        </Show>

        {/* The panel with the terminals stands here while the code is on show: see `panel`. */}
        <div class="bottom-place" ref={underCode} />
      </section>
    </>
  );
}

/** How many files of each task are not committed, for the number next to "Changes". */
const [uncommitted, setUncommitted] = createStore<Record<string, number>>({});

/** The middle of the screen for one task: the view picked in the switcher. */
function TaskViews(props: { task: Task; view: View }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task, so the id never changes under it
  const git: GitWatch = watchGit(props.task.info.id);
  createEffect(() => setUncommitted(props.task.info.id, git.state()?.files.length ?? 0));
  const lookingBack = () => workOf(props.task.info.id).lookBack !== null;
  const changesMode = () => workOf(props.task.info.id).changes;
  const [under, setUnder] = createSignal<HTMLElement>();
  // The checks are kept current for as long as the task is on screen: their count is in the switcher.
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  onCleanup(watchChecks(props.task.info.id));
  // And the tests that were run from the code: the tree and the tab under the views show how they stand.
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  onCleanup(watchTests(props.task.info.id));
  // The plan too: its count is in the switcher, and what an agent proposes shows in the conversation.
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  onCleanup(watchPlan(props.task.info.id));

  return (
    <div class="task-middle">
      <div class="task-views">
        {/* The code view stays alive under the other views, so open files and unsaved edits survive. */}
        <CodeView task={props.task} shown={props.view === 'code' && !lookingBack()} git={git} under={under} />
        <Show when={lookingBack()}>
          <LookBackView task={props.task} />
        </Show>
        <Show when={props.view === 'changes' && !lookingBack()}>
          {/* A commit picked in the search is shown in place of the changes, until the user goes back to them.
                The view is made anew for each commit: what it reads late always belongs to the commit it was made for. */}
          <Show
            keyed
            when={commitShown(props.task.info.id)}
            fallback={
              <Show when={changesMode() === 'visit'} fallback={<ChangesView task={props.task} git={git} />}>
                <SpanView task={props.task} git={git} />
              </Show>
            }
          >
            {(hash) => <CommitView task={props.task} hash={hash} />}
          </Show>
        </Show>
        <Show when={props.view === 'checks' && !lookingBack()}>
          <ChecksView task={props.task} />
        </Show>
        <Show when={props.view === 'map' && !lookingBack()}>
          <MapView task={props.task} />
        </Show>
        <Show when={props.view === 'preview' && !lookingBack()}>
          <PreviewView task={props.task} />
        </Show>
        <Show when={props.view === RACE_VIEW && !lookingBack()}>
          <CompareView task={props.task} />
        </Show>
        <Show when={props.view === 'plan' && !lookingBack()}>
          <PlanView task={props.task} />
        </Show>
        <Show
          when={
            props.view !== 'code' &&
            props.view !== 'changes' &&
            props.view !== 'checks' &&
            props.view !== 'map' &&
            props.view !== 'preview' &&
            props.view !== RACE_VIEW &&
            props.view !== 'plan' &&
            !lookingBack()
          }
        >
          <section class="center">
            <div class="center-note">
              <h2>{viewNames[props.view]} is not built yet</h2>
              <p>{notBuilt[props.view]?.what}</p>
              <p>
                It arrives with milestone {notBuilt[props.view]?.milestone}. The conversation on the right already
                works.
              </p>
            </div>
          </section>
        </Show>
      </div>
      {/* The panel with the terminals, while a view other than the code is on show. The code view puts it here. */}
      <div class="bottom-place" ref={setUnder} />
    </div>
  );
}

/** One task: its files and code in the middle, its agent always on the right. */
export function TaskScreen(props: { id: string; view: View }): JSX.Element {
  const task = () => state.tasks[props.id];
  // The task last seen under this id. It keeps its value while this screen is
  // being taken down (the task was archived, or another screen was opened), so
  // whatever still reads it at that moment finds a task and not a hole.
  const held = createMemo<Task | undefined>((last) => task() ?? (last?.info.id === props.id ? last : undefined));
  const current = () => held()!;
  // Compare belongs to a race. Once a result is picked its task is an ordinary one: its changes are shown instead.
  createEffect(() => {
    if (props.view === RACE_VIEW && task() && !task()!.info.race) location.replace(taskHref(props.id, 'changes'));
  });

  // Coming to a task asks what happened since the last visit; going away from it
  // (to another screen, another task, another window) is where the next visit counts from.
  createEffect(
    on(
      () => (task() ? props.id : null),
      (id) => {
        if (!id) return;
        arrive(id);
        const onVisibility = () => (document.hidden ? leave(id) : arrive(id));
        const onHide = () => leave(id);
        document.addEventListener('visibilitychange', onVisibility);
        window.addEventListener('pagehide', onHide);
        onCleanup(() => {
          document.removeEventListener('visibilitychange', onVisibility);
          window.removeEventListener('pagehide', onHide);
          leave(id);
        });
      },
    ),
  );

  // While a task is on screen, what arrives counts as read. The core keeps the mark,
  // so "what changed since you were last here" can be told later.
  createEffect(() => {
    const current = task();
    if (!current || current.lastSeq < 0 || current.lastSeq <= current.info.seenSeq) return;
    const { id } = current.info;
    const seq = current.lastSeq;
    const timer = setTimeout(() => void markSeen(id, seq).catch(() => {}), 800);
    onCleanup(() => clearTimeout(timer));
  });

  // The files stand beside the code only: the other views have a column of their own there, or none.
  const filesShown = () => props.view === 'code' && workOf(props.id).lookBack === null;
  // A side is folded away and brought back from the keyboard too, wherever the keys are being typed:
  // the key is taken on its way down, before the code or a terminal makes something else of it.
  onMount(() => {
    const onKey = (event: KeyboardEvent) => {
      // The first run covers the page: nothing behind it is to move unseen.
      if (!task() || onboardingCovers()) return;
      // Find in the whole project, from anywhere in the task: the code, a terminal, the box of the conversation.
      if (isFindKey(event, onMac)) {
        event.preventDefault();
        event.stopPropagation();
        // Something lies over the task and has the keyboard: the search over everything, a tour.
        // A search opened under it would take the keyboard where nobody sees it.
        if (document.querySelector('[role="dialog"]')) return;
        // The search stands beside the code: that view comes to the front, and its left side unfolds.
        if (workOf(props.id).lookBack !== null) setWork(props.id, { lookBack: null });
        if (props.view !== 'code') go(taskHref(props.id, 'code'));
        showFind(props.id);
        return;
      }
      const typedInto = event.target instanceof Element ? event.target.closest('.terminal') : null;
      const side = sideOfKey(event, onMac, typedInto !== null);
      if (!side || (side === 'files' && !filesShown())) return;
      event.preventDefault();
      event.stopPropagation();
      setSideOpen(side, !sideOpen(side));
    };
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => window.removeEventListener('keydown', onKey, true));
  });

  // The issue the task works on, whole, at the side of the editor: its description, what was written
  // under it and its pictures are read here, without leaving for the tracker in a browser.
  const issueDetails = createDetails();
  const readIssue = (issue: TaskIssue, projectId: string) => {
    const source = ownTracker(issue.source);
    if (issueDetails.opened()) {
      issueDetails.close();
      return;
    }
    issueDetails.open({
      // The name the Issues screen keeps it under: what was read there is here at once.
      id: `issue:${source ?? projectId}:${issue.key}`,
      title: issue.title,
      projectId,
      ask: () => core.request<Detail>('issues.detail', { projectId, key: issue.key, source }),
    });
  };
  // Another task has another issue, or none: the panel of the one before is closed. Another view of
  // the same task leaves it open: the id is asked for again then, and is the same.
  const shownId = createMemo(() => props.id);
  createEffect(on(shownId, () => issueDetails.close(), { defer: true }));

  return (
    <Show
      when={task()}
      fallback={
        <main class="page">
          <div class="page-inner">
            <h1 class="headline">{state.ready ? 'This task is not here' : 'Connecting to the core'}</h1>
            <Show when={state.ready}>
              <p class="soft">
                It may have been archived. <a href="#/">Go to Home</a>
              </p>
            </Show>
          </div>
        </main>
      }
    >
      <>
        <div class="subbar">
          <span class="project">{projectName(current().info.projectId)}</span>
          <Show when={canMove(props.id)}>
            <button
              type="button"
              class="btn tiny ghost"
              title="Move this task to another project's folder: the backend's task that turned out to be the frontend's"
              onClick={() => askToMove(props.id)}
            >
              Move…
            </button>
          </Show>
          <h1 title={current().info.title}>{current().info.title}</h1>
          <nav class="switcher" aria-label="Views of this task">
            <For each={current().info.race ? [RACE_VIEW, ...VIEWS] : VIEWS}>
              {(view) => (
                <a href={taskHref(props.id, view)} aria-current={view === props.view ? 'page' : undefined}>
                  {viewNames[view]}
                  <Show when={view === 'code' && workOf(props.id).unsaved > 0}>
                    <span class="count" title="files with unsaved edits">
                      {workOf(props.id).unsaved}
                    </span>
                  </Show>
                  <Show when={view === 'checks' && (checksOf(props.id)?.total ?? 0) > 0}>
                    <span
                      class="count plain"
                      classList={{ bad: (checksOf(props.id)?.failed ?? 0) > 0 }}
                      title="lines of “Done when” that are done"
                    >
                      {checksOf(props.id)!.done} of {checksOf(props.id)!.total}
                    </span>
                  </Show>
                  <Show when={view === 'plan' && (planOf(props.id)?.counts.total ?? 0) > 0}>
                    <span class="count plain" title="blocks of the plan that are built or done by you">
                      {planOf(props.id)!.counts.built + (planOf(props.id)!.counts.done ?? 0)} of{' '}
                      {planOf(props.id)!.counts.total}
                    </span>
                  </Show>
                  <Show when={view === 'changes' && (uncommitted[props.id] ?? 0) > 0}>
                    <span class="count plain" title="files that are not committed">
                      {uncommitted[props.id]}
                    </span>
                  </Show>
                </a>
              )}
            </For>
          </nav>
          <Show when={current().info.issue}>
            {(issue) => (
              <button
                type="button"
                class="issue-chip"
                aria-expanded={issueDetails.opened() !== null}
                aria-label={`Read ${issue().key} here: ${issue().title}`}
                title={`${issue().title}. Read it here: the description, the comments and the pictures`}
                onClick={() => readIssue(issue(), current().info.projectId)}
              >
                {issue().key}
              </button>
            )}
          </Show>
          <Show when={current().info.branch}>
            <span class="mono muted" style={{ 'font-size': '12px' }}>
              {current().info.branch}
            </span>
          </Show>
          {/* A block an agent proposed stands still until the user says yes or no: said here, on every view. */}
          <Show when={(planOf(props.id)?.counts.proposed ?? 0) > 0}>
            <a class="task-plan-waits" href={taskHref(props.id, 'plan')}>
              {planOf(props.id)!.counts.proposed === 1
                ? '1 block waits for your yes'
                : `${planOf(props.id)!.counts.proposed} blocks wait for your yes`}
            </a>
          </Show>
          <span class="grow" />
          <span class="state" classList={{ needs: stageOfTask(current()) === 'needs' }}>
            {stageWord(stageOfTask(current()))}
          </span>
          {/* The sides of the task are folded away and brought back here: these two never leave the screen. */}
          <span class="side-toggles" role="group" aria-label="Sides of this task">
            <Show when={filesShown()}>
              <button
                type="button"
                id={sideToggleId('files')}
                class="side-toggle"
                aria-label="Show the files"
                aria-pressed={sideOpen('files')}
                title={`${sideOpen('files') ? 'Hide the files' : 'Show the files'} (${sideKeys.files})`}
                onClick={() => setSideOpen('files', !sideOpen('files'))}
              >
                <Icon.SideLeft />
              </button>
            </Show>
            <button
              type="button"
              id={sideToggleId('agent')}
              class="side-toggle"
              aria-label="Show the conversation"
              aria-pressed={sideOpen('agent')}
              title={`${sideOpen('agent') ? 'Hide the conversation' : 'Show the conversation'} (${sideKeys.agent})`}
              onClick={() => setSideOpen('agent', !sideOpen('agent'))}
            >
              <Icon.SideRight />
            </button>
          </span>
        </div>

        {/* Looking back: the line of the task's points stands over the middle and the conversation both. */}
        <Show when={workOf(props.id).lookBack !== null ? props.id : null} keyed>
          {(id) => (
            <Show when={state.tasks[id]}>
              <LookBackBar task={current()} />
            </Show>
          )}
        </Show>

        <div class="workbench">
          {/* Everything that belongs to one task is made anew for another task, and kept while the views change:
                open files and unsaved edits survive a look at the changes. */}
          <Show when={props.id} keyed>
            {(id) => (
              <Show when={state.tasks[id]}>
                <TaskViews task={current()} view={props.view} />
              </Show>
            )}
          </Show>
          <SideGrip side="agent" label="Drag to make the conversation wider or narrower" hidden={!sideOpen('agent')} />
          <AgentPane task={current()} />
        </div>
        <DetailDock>
          <IssuePanel details={issueDetails} />
        </DetailDock>
      </>
    </Show>
  );
}
