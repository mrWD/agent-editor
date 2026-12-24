import {
  createEffect,
  createSignal,
  For,
  Index,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  type Accessor,
  type JSX,
} from 'solid-js';
import { taskHref } from '../app/router';
import { checksOf, loadChecks } from '../core/checks';
import { getPipeline, startWaiting, summary, type CiInfo } from '../core/ci';
import { core } from '../core/client';
import {
  fixPrompt,
  gateOf,
  listed,
  noteAbout,
  notesWords,
  peopleLines,
  pictureFrom,
  requestKind,
  standingOf,
  standingOfDetail,
  startedWords,
  waitingOf,
  type Detail,
  type Gate as GateFacts,
  type Standing,
} from '../core/details';
import { trackerName } from '../core/trackers';
import { recall, remember } from '../core/kept';
import {
  agentOf,
  approveRequest,
  getRequest,
  gitDiffOver,
  gitFiles,
  projectName,
  requestApproval,
  requestComments,
  sendPrompt,
  setRequestReady,
  state,
  type Approval,
  type FileDiff,
  type RequestInfo,
  type ReviewComment,
  type SpanFile,
} from '../core/store';
import { sizeOf } from '../core/sizes';
import { refreshRequests } from '../core/requests';
import { ago } from './bits';
import { Grip } from './Grip';
import { Markdown } from './Markdown';
import { PipelineCard } from './PipelineCard';
import { ToolProblem } from './ToolProblem';

/** What a panel was opened on: what to call it meanwhile, whose it is, and how the tracker is asked for it. */
export type Opened = {
  /** A name of its own among everything that can be opened: what was read last is kept under it. */
  id: string;
  title: string;
  /** The project it belongs to: its pictures are fetched with that project's sign-in. */
  projectId: string;
  /** For a request: the task whose request it is. Its changes and its checks are read from the task. */
  taskId?: string;
  ask: () => Promise<Detail>;
  /** What can be done with it, shown where the head of the panel says how it stands. */
  foot?: () => JSX.Element;
};

export type Details = {
  opened: Accessor<Opened | null>;
  detail: Accessor<Detail | null>;
  loading: Accessor<boolean>;
  problem: Accessor<string | null>;
  open: (what: Opened) => void;
  close: () => void;
  again: () => void;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * What a screen needs to show one issue or request at its side: which is open, what the tracker
 * said about it, and whether it is being asked. What was read last time is shown at once and
 * read again behind that; an answer for something that is no longer open is dropped.
 */
export function createDetails(): Details {
  const [opened, setOpened] = createSignal<Opened | null>(null);
  const [detail, setDetail] = createSignal<Detail | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  let asked = 0;

  const read = async (what: Opened) => {
    const mine = ++asked;
    setLoading(true);
    setProblem(null);
    try {
      const found = await what.ask();
      remember(`detail:${what.id}`, found);
      if (mine === asked) setDetail(found);
    } catch (error) {
      if (mine === asked) setProblem(message(error));
    } finally {
      if (mine === asked) setLoading(false);
    }
  };

  return {
    opened,
    detail,
    loading,
    problem,
    open: (what) => {
      setOpened(what);
      setDetail(recall<Detail>(`detail:${what.id}`));
      void read(what);
    },
    close: () => {
      asked += 1;
      setOpened(null);
      setLoading(false);
    },
    again: () => {
      const what = opened();
      if (what) void read(what);
    },
  };
}

/** The least width left to what a panel stands beside, however wide the panel is dragged. */
const LEAST_BESIDE = 280;

/** The panels that are open, in the order they were opened: Escape closes the newest. */
const open: symbol[] = [];

const drawn = {
  width: '14',
  height: '14',
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.6',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
} as const;

/** The mark of what a panel is of: a branch that goes into another for a request, a ring for an issue. */
function KindMark(props: { what: 'issue' | 'request' }): JSX.Element {
  return (
    <svg {...drawn} class="detail-kind-mark">
      <Show
        when={props.what === 'request'}
        fallback={
          <>
            <circle cx="8" cy="8" r="5.5" />
            <circle cx="8" cy="8" r="1.2" fill="currentColor" />
          </>
        }
      >
        <circle cx="4" cy="3.5" r="1.5" />
        <circle cx="4" cy="12.5" r="1.5" />
        <circle cx="12" cy="12.5" r="1.5" />
        <path d="M4 5v6M12 11V6.5a2 2 0 0 0-2-2H7.5M9 3L7.5 4.5 9 6" />
      </Show>
    </svg>
  );
}

/**
 * The frame of a side panel. In its head: what it is and its key, a link that opens it in the
 * tracker, a button that reads it again and one that closes the panel. Under the head, in one
 * scroll: the title, where it comes from, how it stands, and what the panel shows of it.
 */
function Frame(props: {
  details: Details;
  /** What the panel is of, for whoever cannot see it: "issue", "request". Its width is kept under the same name. */
  what: 'issue' | 'request';
  /** Under the title: where it comes from. */
  from?: JSX.Element;
  /** How it stands, and what moves it on. */
  status?: JSX.Element;
  /** Pressed with "Read again", besides reading it anew from the tracker. */
  onAgain?: () => void;
  children: JSX.Element;
}): JSX.Element {
  const me = Symbol('panel');
  let closeButton: HTMLButtonElement | undefined;
  let scroll: HTMLDivElement | undefined;
  const detail = () => props.details.detail();
  const title = () => detail()?.title ?? props.details.opened()?.title ?? '';
  const tracker = () => {
    const known = detail();
    return known ? trackerName[known.source] : 'the tracker';
  };
  const kind = () => {
    const known = detail();
    if (props.what === 'issue') return 'Issue';
    return known ? requestKind(known.source) : 'Request';
  };

  onMount(() => {
    open.push(me);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || open[open.length - 1] !== me) return;
      event.preventDefault();
      props.details.close();
    };
    document.addEventListener('keydown', onKey);
    onCleanup(() => {
      document.removeEventListener('keydown', onKey);
      open.splice(open.indexOf(me), 1);
    });
    closeButton?.focus();
  });
  // Another one in the same panel starts at its top.
  createEffect(
    on(
      () => props.details.opened()?.id,
      () => scroll?.scrollTo({ top: 0 }),
      { defer: true },
    ),
  );

  return (
    <aside
      class="detail"
      aria-label={`Details of ${props.what} ${detail()?.key ?? title()}`}
      style={{ width: `${sizeOf(props.what)}px` }}
    >
      <Grip
        name={props.what}
        edge="left"
        label={`Drag to make the panel of the ${props.what} wider or narrower`}
        room={() => window.innerWidth - LEAST_BESIDE}
      />
      <div class="detail-head">
        <KindMark what={props.what} />
        <span class="detail-kind">{kind()}</span>
        <Show when={detail()}>
          {(known) => (
            <a
              class="detail-key mono"
              href={known().url}
              target="_blank"
              rel="noreferrer"
              title="Open it in the browser"
            >
              {known().key}
            </a>
          )}
        </Show>
        <span class="grow" />
        <Show when={detail()}>
          {(known) => (
            <a
              class="btn tiny ghost detail-out"
              href={known().url}
              target="_blank"
              rel="noreferrer"
              title="Open it in the browser"
            >
              Open in {trackerName[known().source]}
              <svg {...drawn} width="12" height="12">
                <path d="M6 3H3v10h10v-3M9 3h4v4M13 3L7 9" />
              </svg>
            </a>
          )}
        </Show>
        <button
          type="button"
          class="btn tiny ghost detail-icon"
          classList={{ turning: props.details.loading() }}
          aria-label={`Read it again from ${tracker()}`}
          title={props.details.loading() ? 'Reading' : 'Read again'}
          disabled={props.details.loading()}
          onClick={() => {
            props.details.again();
            props.onAgain?.();
          }}
        >
          <svg {...drawn}>
            <path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3" />
          </svg>
        </button>
        <button
          type="button"
          class="btn tiny ghost detail-icon"
          ref={closeButton}
          aria-label={`Close the ${props.what}`}
          title="Close"
          onClick={() => props.details.close()}
        >
          <svg {...drawn}>
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      <div class="detail-scroll" ref={scroll}>
        <div class="detail-top">
          <h2 class="detail-title">{title()}</h2>
          <Show when={props.from}>
            <p class="fine detail-from">{props.from}</p>
          </Show>
        </div>
        <Show when={props.details.problem()}>
          <p class="banner danger detail-flat" role="alert">
            <span class="grow">{props.details.problem()}</span>
          </p>
        </Show>
        <Show when={!detail() && props.details.loading()}>
          <p class="fine detail-flat">Asking the tracker</p>
        </Show>
        {props.status}
        {props.children}
      </div>
    </aside>
  );
}

/** What the head of a panel says first: a chip with how it stands, what it waits for, and what clears it. */
function Status(props: { standing: Standing; children?: JSX.Element }): JSX.Element {
  return (
    <section class={`detail-status ${props.standing.tone}`} aria-label="Where it stands">
      <div class="detail-status-top">
        <span class="detail-chip">{props.standing.chip}</span>
        <h3 class="detail-status-title">{props.standing.title}</h3>
      </div>
      <Show when={props.standing.hint}>
        <p class="detail-status-hint">{props.standing.hint}</p>
      </Show>
      {props.children}
    </section>
  );
}

/** A line of what stands before the merge. `you`: it waits for the user, who can clear it from here. */
type Line = Omit<GateFacts, 'state'> & { state: GateFacts['state'] | 'you' };

/** One line of what stands before the merge: a mark, what it is about, how it stands, and what clears it. */
function Gate(props: Line & { children?: JSX.Element }): JSX.Element {
  return (
    <div class={`gate ${props.state}`}>
      <span class={`gate-mark ${props.state}`} aria-hidden="true">
        {{ good: '✓', bad: '!', wait: '…', you: '' }[props.state]}
      </span>
      <span class="gate-title">{props.title}</span>
      <span class="fine grow">{props.note}</span>
      {props.children}
    </div>
  );
}

type Tab = 'overview' | 'comments' | 'changes' | 'checks';

/** A tab of a panel: its name, and what is counted in it or wants a look there. */
type TabOf = {
  id: Tab;
  name: string;
  count?: number | null;
  /** Something in it that is still open, as a small amber word: "2 open". */
  badge?: string | null;
  /** A dot that says it wants a look, with what it says in words. */
  dot?: { tone: 'wait' | 'bad'; words: string } | null;
};

function Tabs(props: { label: string; tabs: TabOf[]; chosen: Tab; onChoose: (tab: Tab) => void }): JSX.Element {
  // By place, not by value: a count that comes in later changes the words of a tab, never the tab itself.
  return (
    <div class="detail-tabs" role="tablist" aria-label={props.label}>
      <Index each={props.tabs}>
        {(one) => (
          <button
            type="button"
            role="tab"
            aria-selected={props.chosen === one().id}
            onClick={() => props.onChoose(one().id)}
          >
            {one().name}
            <Show when={one().count}>
              {(count) => (
                <>
                  {' '}
                  <span class="detail-count mono">{count()}</span>
                </>
              )}
            </Show>
            <Show when={one().badge}>
              {(badge) => (
                <>
                  {' '}
                  <span class="detail-badge">{badge()}</span>
                </>
              )}
            </Show>
            <Show when={one().dot}>
              {(dot) => (
                <>
                  {' '}
                  <span class={`detail-dot ${dot().tone}`} role="img" aria-label={dot().words} />
                </>
              )}
            </Show>
          </button>
        )}
      </Index>
    </div>
  );
}

/** What it says and who is on it: the people, the branch, the issue, the labels, the description and what is attached. */
function Overview(props: { detail: Detail; projectId: string; taskId?: string }): JSX.Element {
  const issue = () => (props.taskId ? state.tasks[props.taskId]?.info.issue : null);
  return (
    <>
      <dl class="detail-facts">
        <Show when={peopleLines(props.detail).length > 0}>
          <dt>People</dt>
          <dd class="detail-people">
            <For each={peopleLines(props.detail)}>{(line) => <span>{line}</span>}</For>
          </dd>
        </Show>
        <Show when={props.detail.branch}>
          <dt>Branch</dt>
          <dd class="fine mono detail-branch">
            {props.detail.branch} → {props.detail.base}
          </dd>
        </Show>
        <Show when={issue()}>
          {(known) => (
            <>
              <dt>Issue</dt>
              <dd>
                <a class="detail-link" href={known().url} target="_blank" rel="noreferrer" title={known().title}>
                  {known().key}
                </a>{' '}
                <span class="fine">in {trackerName[known().source]}</span>
              </dd>
            </>
          )}
        </Show>
        <Show when={props.detail.labels.length > 0}>
          <dt>Labels</dt>
          <dd class="detail-labels">
            <For each={props.detail.labels}>{(label) => <span class="tag">{label}</span>}</For>
          </dd>
        </Show>
        <Show when={props.detail.updatedAt > 0}>
          <dt>Changed</dt>
          <dd class="soft">{ago(props.detail.updatedAt)}</dd>
        </Show>
      </dl>
      <section class="detail-text" aria-label="Description">
        <div class="detail-text-head">
          <h3 class="detail-caps">Description</h3>
          <a class="btn tiny ghost" href={props.detail.url} target="_blank" rel="noreferrer">
            Edit in {trackerName[props.detail.source]}
          </a>
        </div>
        <Show when={props.detail.body.trim() !== ''} fallback={<p class="soft">It has no description.</p>}>
          <Markdown text={props.detail.body} pictures={pictureFrom(props.projectId)} />
        </Show>
      </section>
      <Show when={props.detail.links.length > 0}>
        <ul class="detail-links" aria-label="Attached">
          <For each={props.detail.links}>
            {(link) => (
              <li>
                <a href={link.url} target="_blank" rel="noreferrer">
                  {link.title || link.url}
                </a>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </>
  );
}

/** What was written under it, oldest first. */
function Notes(props: { detail: Detail; projectId: string }): JSX.Element {
  return (
    <section class="detail-notes" aria-label="Comments">
      <h3 class="detail-sub">{notesWords(props.detail.notes)}</h3>
      <For each={props.detail.notes}>
        {(note) => (
          <article class="detail-note" classList={{ review: note.kind === 'review' }}>
            <p class="detail-note-head">
              <span class="who">{note.author || 'Somebody'}</span>
              <Show when={noteAbout(note)}>
                <span class="tag" classList={{ mono: note.kind === 'comment' }}>
                  {noteAbout(note)}
                </span>
              </Show>
              <span class="fine">{ago(note.at)}</span>
            </p>
            <Show when={note.body.trim() !== ''}>
              <Markdown text={note.body} pictures={pictureFrom(props.projectId)} />
            </Show>
          </article>
        )}
      </For>
    </section>
  );
}

/**
 * How an issue stands, in one line: its state in the tracker, who has it, and what can be done with
 * it. What can be done is there even when the tracker could not be read.
 */
function IssueStatus(props: { detail: Detail | null; foot?: () => JSX.Element }): JSX.Element {
  return (
    <Show when={props.detail || props.foot}>
      <section class="detail-status quiet" aria-label="Where it stands">
        <div class="detail-status-top">
          <Show when={props.detail} fallback={<span class="grow" />}>
            {(detail) => (
              <>
                <span class="detail-chip">{detail().state}</span>
                <span class="soft grow">
                  {detail().assignees.length > 0
                    ? `Assigned to ${listed(detail().assignees)}`
                    : 'Nobody is assigned to it'}
                </span>
              </>
            )}
          </Show>
          <Show when={props.foot}>{(foot) => <span class="detail-status-do">{foot()()}</span>}</Show>
        </div>
      </section>
    </Show>
  );
}

/** An issue in full, in a panel at the side of the screen. The list it was opened from stays where it is. */
export function IssuePanel(props: { details: Details }): JSX.Element {
  const [tab, setTab] = createSignal<Tab>('overview');
  // Another issue in the same panel opens on what it says.
  createEffect(
    on(
      () => props.details.opened()?.id,
      () => setTab('overview'),
      { defer: true },
    ),
  );
  const notes = () => props.details.detail()?.notes.length ?? 0;
  return (
    <Show when={props.details.opened()}>
      {(what) => (
        <Frame
          details={props.details}
          what="issue"
          status={<IssueStatus detail={props.details.detail()} foot={what().foot} />}
        >
          <Show when={props.details.detail()}>
            {(detail) => (
              <>
                <Tabs
                  label="Parts of the issue"
                  chosen={tab()}
                  onChoose={setTab}
                  tabs={[
                    { id: 'overview', name: 'Overview' },
                    { id: 'comments', name: 'Comments', count: notes() },
                  ]}
                />
                <div class="detail-body" role="tabpanel" aria-label={tab() === 'overview' ? 'Overview' : 'Comments'}>
                  <Show
                    when={tab() === 'comments'}
                    fallback={<Overview detail={detail()} projectId={what().projectId} />}
                  >
                    <Notes detail={detail()} projectId={what().projectId} />
                  </Show>
                </div>
              </>
            )}
          </Show>
        </Frame>
      )}
    </Show>
  );
}

/** One file a request changes. Pressed, it shows what changed in it. */
function ChangedFile(props: { taskId: string; file: SpanFile }): JSX.Element {
  const [diff, setDiff] = createSignal<FileDiff | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const read = (event: Event) => {
    if (!(event.currentTarget as HTMLDetailsElement).open || diff()) return;
    gitDiffOver(props.taskId, props.file.path, 'branch')
      .then(setDiff)
      .catch((error) => setProblem(message(error)));
  };
  return (
    <details class="detail-file" onToggle={read}>
      <summary>
        <span class="mono grow">{props.file.path}</span>
        <Show when={props.file.kind !== 'modified'}>
          <span class="tag">{props.file.kind === 'added' ? 'new' : 'removed'}</span>
        </Show>
        <span class="fine mono">
          +{props.file.added} −{props.file.removed}
        </span>
      </summary>
      <Show when={problem()}>
        <p class="soft">{problem()}</p>
      </Show>
      <Show
        when={diff()}
        fallback={
          <Show when={!problem()}>
            <p class="fine">Reading the change</p>
          </Show>
        }
      >
        {(known) => (
          <Show
            when={!known().binary}
            fallback={<p class="soft">It is not text, so its change is not shown line by line.</p>}
          >
            <div class="diff" role="group" aria-label={`Change to ${props.file.path}`}>
              <For each={known().hunks}>
                {(hunk) => (
                  <>
                    <div class="diff-line at">
                      <span class="sign" />
                      <span>
                        Lines {hunk.fromLine}–{hunk.toLine}
                      </span>
                    </div>
                    <For each={hunk.lines}>
                      {(line) => (
                        <div class="diff-line" classList={{ plus: line.kind === 'add', minus: line.kind === 'remove' }}>
                          <span class="sign">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ''}</span>
                          <span>{line.text}</span>
                        </div>
                      )}
                    </For>
                  </>
                )}
              </For>
            </div>
          </Show>
        )}
      </Show>
    </details>
  );
}

/** What the request changes, file by file: everything on the task's branch since it started. */
function Changes(props: { taskId: string; files: SpanFile[] | null; problem: string | null }): JSX.Element {
  return (
    <section class="detail-changes" aria-label="Changes">
      <Show when={props.problem}>
        <p class="soft">{props.problem}</p>
      </Show>
      <Show
        when={props.files}
        fallback={
          <Show when={!props.problem}>
            <p class="fine">Reading what the branch changes</p>
          </Show>
        }
      >
        {(known) => (
          <>
            <h3 class="detail-sub">
              {known().length === 0
                ? 'The branch changes nothing yet'
                : `${known().length} ${known().length === 1 ? 'file' : 'files'} changed on this computer's copy of the branch`}
            </h3>
            <For each={known()}>{(file) => <ChangedFile taskId={props.taskId} file={file} />}</For>
          </>
        )}
      </Show>
    </section>
  );
}

/** The pipeline of the request's branch, job by job. What stands before its merge is said at the head of the panel. */
function Checks(props: { taskId: string }): JSX.Element {
  const task = () => state.tasks[props.taskId];
  return (
    <section class="detail-checks" aria-label="Checks">
      <Show when={task()} fallback={<p class="soft">The task of this request is gone, and its pipeline with it.</p>}>
        {(known) => <PipelineCard task={known()} pushes="" />}
      </Show>
    </section>
  );
}

/** What reviewers wrote about lines of the change and nobody has settled yet. */
function LineComments(props: { comments: ReviewComment[] }): JSX.Element {
  return (
    <Show when={props.comments.length > 0}>
      <section class="detail-notes" aria-label="Comments on lines">
        <h3 class="detail-sub">{props.comments.length} on lines of the change, not settled yet</h3>
        <For each={props.comments}>
          {(comment) => (
            <article class="detail-note">
              <p class="detail-note-head">
                <span class="who">{comment.author || 'Somebody'}</span>
                <Show when={comment.path}>
                  <span class="tag mono">
                    {comment.path}
                    {comment.line ? `:${comment.line}` : ''}
                  </span>
                </Show>
              </p>
              <Markdown text={comment.body} />
            </article>
          )}
        </For>
      </section>
    </Show>
  );
}

/** A button that was pressed once waits this long for its second press, then forgets the first. */
const ARMED_FOR = 4_000;
/** The host shows what was started a moment after: the pipeline is read once more then. */
const LOOK_AGAIN_AFTER = 2_500;

/**
 * What is known of the request of a task besides what the tracker says of it as a whole: whether it
 * can merge and what stands in the way, who approved it, what reviewers wrote on its lines, what
 * its branch changes, and which jobs of its pipeline wait for a person. Read when the panel opens
 * and again when the core says the request changed.
 */
function createRequestFacts(taskId: string, onChanged: () => void) {
  const kept = `task:${taskId}:request`;
  const [info, setInfo] = createSignal<RequestInfo | null>(recall<RequestInfo>(kept));
  const [approval, setApproval] = createSignal<Approval | null>(null);
  const [comments, setComments] = createSignal<ReviewComment[]>([]);
  const [pipeline, setPipeline] = createSignal<CiInfo | null>(null);
  /** What came of the last "Start all", in words, until the panel is read again by hand. */
  const [started, setStarted] = createSignal<{ tone: 'good' | 'bad'; words: string } | null>(null);
  const [files, setFiles] = createSignal<SpanFile[] | null>(null);
  const [filesProblem, setFilesProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);

  const readPipeline = () =>
    getPipeline(taskId)
      .then(setPipeline)
      // Without it the line of the checks says what the host said of them as a whole.
      .catch(() => setPipeline(null));

  const load = async (fresh = false) => {
    try {
      const got = remember(kept, await getRequest(taskId, fresh));
      setInfo(got);
      if (got.request?.state === 'open') {
        requestApproval(taskId)
          .then((found) => setApproval(found.approval))
          // Without it only the buttons of the review are missing.
          .catch(() => setApproval(null));
        requestComments(taskId)
          .then((found) => setComments(found.comments))
          // The comments on the request as a whole are still there to read.
          .catch(() => {});
        void readPipeline();
      } else {
        setApproval(null);
        setComments([]);
        setPipeline(null);
      }
    } catch (error) {
      setProblem(message(error));
    }
  };

  /** Starts every job that waits for a person, says what came of it, and reads the pipeline again a moment later. */
  const startAll = async () => {
    if (busy()) return;
    setBusy('start');
    setStarted(null);
    try {
      const got = await startWaiting(taskId);
      setPipeline(got);
      setStarted(startedWords(got.started, got.host));
      setTimeout(() => void readPipeline(), LOOK_AGAIN_AFTER);
    } catch (error) {
      setStarted({ tone: 'bad', words: message(error) });
    } finally {
      setBusy(null);
    }
  };

  onMount(() => {
    void load();
    gitFiles(taskId, 'branch')
      .then((found) => setFiles(found.files))
      .catch((error) => setFilesProblem(message(error)));
    // The checks of this computer stand in the way as much as the host's: read once if nothing read them yet.
    if (!checksOf(taskId)) loadChecks(taskId).catch(() => {});
    const stop = core.onEvent((event) => {
      if (event.event === 'mr.changed' && event.data.taskId === taskId) void load();
      if (event.event === 'tools.changed') void load();
    });
    onCleanup(stop);
  });

  /** Does one thing at a time, says what went wrong, and reads the request again afterwards. */
  const act = async (name: string, work: () => Promise<unknown>) => {
    if (busy()) return;
    setBusy(name);
    setProblem(null);
    try {
      await work();
      await load(true);
      onChanged();
      void refreshRequests();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(null);
    }
  };

  /** Read again by hand: what came of the last press is old news then. */
  const again = () => {
    setStarted(null);
    void load(true);
  };

  return {
    info,
    approval,
    comments,
    pipeline,
    started,
    files,
    filesProblem,
    busy,
    problem,
    load,
    again,
    act,
    startAll,
  };
}

type RequestFacts = ReturnType<typeof createRequestFacts>;

/**
 * How the request of a task stands, at the head of its panel: what it waits for in words, and a
 * line for each thing between it and its merge with the press that clears it, where one can be
 * made from here. The merge itself is the Changes view's: this panel only reads and clears.
 */
function RequestStatus(props: {
  facts: RequestFacts;
  taskId: string;
  detail: Detail | null;
  onTab: (tab: Tab) => void;
  foot?: () => JSX.Element;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each request, so neither the facts nor the task change under it
  const [facts, taskId] = [props.facts, props.taskId];
  const request = () => facts.info()?.request ?? null;
  const host = () => facts.info()?.host?.name ?? 'The host';
  const target = () => facts.info()?.defaults?.base ?? props.detail?.base ?? 'main';
  const local = () => checksOf(taskId);
  const task = () => state.tasks[taskId];
  const agentName = () => {
    const known = task();
    return (known && agentOf(known)?.name) || 'the agent';
  };
  const canAsk = () => task()?.info.state === 'idle' || task()?.info.state === 'asleep';
  const word = () => facts.info()?.host?.word ?? 'request';
  const busy = () => Boolean(facts.busy());

  const standing = (): Standing | null => {
    const known = request();
    if (known && facts.info()?.host) {
      return standingOf(known, local(), Boolean(facts.info()?.ready), host(), target(), waiting());
    }
    return props.detail ? standingOfDetail(props.detail) : null;
  };
  const gates = () => {
    const known = request();
    return known ? gateOf(known, host()) : [];
  };
  const gate = (title: string) => gates().find((one) => one.title === title);
  const hereState = (): GateFacts['state'] =>
    (local()?.failed ?? 0) > 0 ? 'bad' : (local()?.running ?? 0) > 0 ? 'wait' : 'good';
  const waiting = () => waitingOf(facts.pipeline());
  /** The line of the host's checks, with the jobs that wait for a person. What came of starting them is said under it. */
  const checksGate = (checks: GateFacts): Line => {
    const waits = waiting();
    const started = facts.started();
    if (!waits && !started) return checks;
    const known = facts.pipeline();
    const jobs = known?.pipeline?.runs.flatMap((run) => run.jobs) ?? [];
    // How the other jobs stand, as the pipeline has them; without it, what the host said of the checks.
    const rest = waits ? waits.rest : jobs.length > 0 ? summary(jobs, known!.host) : checks.note;
    const note = [waits?.words, rest].filter(Boolean).join(' · ');
    // What was started is on its way: the line waits with it, as the pipeline says.
    const going = jobs.some((job) => job.state === 'running' || job.state === 'pending');
    const state: Line['state'] =
      started?.tone === 'bad' || checks.state === 'bad'
        ? 'bad'
        : waits?.holds
          ? waits.act
            ? 'you'
            : 'wait'
          : started && going
            ? 'wait'
            : checks.state;
    return { ...checks, state, note };
  };
  /** The button that was pressed once and waits for its second press. */
  const [armed, setArmed] = createSignal(false);
  let disarm: ReturnType<typeof setTimeout> | undefined;
  const arm = (on: boolean) => {
    clearTimeout(disarm);
    setArmed(on);
    // Not every browser gives a pressed button the keyboard, so leaving it is not always told: time is.
    if (on) disarm = setTimeout(() => setArmed(false), ARMED_FOR);
  };
  onCleanup(() => clearTimeout(disarm));

  return (
    <Show when={standing()}>
      {(said) => (
        <Status standing={said()}>
          <Show when={request()?.state === 'open' ? request() : null}>
            {(open) => (
              <div class="detail-gates" role="group" aria-label="Before it can merge">
                <Show when={open().draft}>
                  <Gate state="bad" title="Draft" note="Opened as a draft">
                    <button
                      type="button"
                      class="btn tiny primary"
                      disabled={busy()}
                      title={`Take the ${word()} out of draft on ${host()}: reviewers are told it is ready`}
                      onClick={() => void facts.act('ready', () => setRequestReady(taskId, true))}
                    >
                      {facts.busy() === 'ready' ? 'Asking' : 'Mark as ready'}
                    </button>
                  </Gate>
                </Show>
                <Show when={(local()?.total ?? 0) > 0}>
                  <Gate
                    state={hereState()}
                    title="Checks here"
                    note={
                      (local()?.failed ?? 0) > 0
                        ? `${local()!.failed} failed on this computer`
                        : `${local()!.done} of ${local()!.total} lines of “Done when” are done`
                    }
                  >
                    <a class="btn tiny" href={taskHref(taskId, 'checks')}>
                      Open
                    </a>
                  </Gate>
                </Show>
                <Show when={gate('Checks')}>
                  {(checks) => (
                    <>
                      <Gate {...checksGate(checks())}>
                        <Switch
                          fallback={
                            <Show when={checks().state !== 'good'}>
                              <button type="button" class="btn tiny" onClick={() => props.onTab('checks')}>
                                See the jobs
                              </button>
                            </Show>
                          }
                        >
                          <Match when={waiting()?.act ? waiting() : null}>
                            {(waits) => (
                              <button
                                type="button"
                                class="btn tiny"
                                classList={{ armed: armed() }}
                                disabled={busy()}
                                title={waits().hint}
                                aria-label={armed() ? `Press again: ${waits().label}` : waits().label}
                                onClick={() => {
                                  if (!armed()) return arm(true);
                                  arm(false);
                                  void facts.startAll();
                                }}
                                onBlur={() => armed() && arm(false)}
                              >
                                {facts.busy() === 'start' ? 'Asking' : armed() ? 'Press again' : waits().label}
                              </button>
                            )}
                          </Match>
                          <Match when={waiting()?.url}>
                            {(url) => (
                              <a
                                class="btn tiny"
                                href={url()}
                                target="_blank"
                                rel="noreferrer"
                                title="Only the reviewers of the environment may approve it"
                              >
                                Open on {host()}
                              </a>
                            )}
                          </Match>
                        </Switch>
                      </Gate>
                      <Show when={facts.started()}>
                        {(said) => (
                          <p class={`gate-said ${said().tone}`} role="status">
                            {said().words}
                          </p>
                        )}
                      </Show>
                    </>
                  )}
                </Show>
                <Show when={gate('Review')}>
                  {(review) => (
                    <Gate
                      {...review()}
                      note={
                        facts.approval()?.by.length
                          ? `${review().note} · approved by ${facts.approval()!.by.join(', ')}`
                          : review().note
                      }
                    >
                      <Show when={open().review === 'changes_requested' && facts.comments().length > 0}>
                        <button
                          type="button"
                          class="btn tiny"
                          disabled={busy() || !canAsk()}
                          title={canAsk() ? undefined : `${agentName()} is working. Ask when its turn ends.`}
                          onClick={() =>
                            void facts.act('fix', () => sendPrompt(taskId, fixPrompt(facts.comments(), word())))
                          }
                        >
                          Ask {agentName()} to fix
                        </button>
                      </Show>
                      <Show when={facts.approval()?.canApprove}>
                        <button
                          type="button"
                          class="btn tiny"
                          disabled={busy()}
                          title={`Approve the ${word()} on ${host()} in your name`}
                          onClick={() => void facts.act('approve', () => approveRequest(taskId, true))}
                        >
                          {facts.busy() === 'approve' ? 'Approving' : 'Approve'}
                        </button>
                      </Show>
                      <Show when={facts.approval()?.canTakeBack}>
                        <button
                          type="button"
                          class="btn tiny ghost"
                          disabled={busy()}
                          title={`Take back your approval on ${host()}`}
                          onClick={() => void facts.act('approve', () => approveRequest(taskId, false))}
                        >
                          Take back approval
                        </button>
                      </Show>
                    </Gate>
                  )}
                </Show>
                <Show when={gate('Conflicts')}>{(conflicts) => <Gate {...conflicts()} />}</Show>
              </div>
            )}
          </Show>
          <Show when={facts.problem()}>{(said) => <ToolProblem said={said()} />}</Show>
          <Show when={props.foot}>{(foot) => <div class="detail-status-do">{foot()()}</div>}</Show>
        </Status>
      )}
    </Show>
  );
}

/** The panel of a request no task here is on: what the tracker says of it, and what was written under it. */
function RequestOnly(props: { details: Details; what: Opened }): JSX.Element {
  const [tab, setTab] = createSignal<Tab>('overview');
  const notes = () => props.details.detail()?.notes.length ?? 0;
  return (
    <Frame
      details={props.details}
      what="request"
      from={<>{projectName(props.what.projectId)}</>}
      status={
        <Show when={props.details.detail()}>
          {(detail) => (
            <Status standing={standingOfDetail(detail())}>
              <Show when={props.what.foot}>{(foot) => <div class="detail-status-do">{foot()()}</div>}</Show>
            </Status>
          )}
        </Show>
      }
    >
      <Show when={props.details.detail()}>
        {(detail) => (
          <>
            <Tabs
              label="Parts of the request"
              chosen={tab()}
              onChoose={setTab}
              tabs={[
                { id: 'overview', name: 'Overview' },
                { id: 'comments', name: 'Comments', count: notes() },
              ]}
            />
            <div class="detail-body" role="tabpanel" aria-label={tab() === 'overview' ? 'Overview' : 'Comments'}>
              <Show
                when={tab() === 'comments'}
                fallback={<Overview detail={detail()} projectId={props.what.projectId} />}
              >
                <Notes detail={detail()} projectId={props.what.projectId} />
              </Show>
            </div>
          </>
        )}
      </Show>
    </Frame>
  );
}

/** The panel of the request of a task: how it stands at its head, and four tabs under that. */
function TaskRequest(props: { details: Details; what: Opened; taskId: string }): JSX.Element {
  const [tab, setTab] = createSignal<Tab>('overview');
  // eslint-disable-next-line solid/reactivity -- made anew for each request, so the task never changes under it
  const facts = createRequestFacts(props.taskId, () => props.details.again());
  const task = () => state.tasks[props.taskId];
  const notes = () => props.details.detail()?.notes.length ?? 0;
  const hostChecks = () => facts.info()?.request?.checks;
  const checksDot = (): TabOf['dot'] => {
    const checks = hostChecks();
    if (!checks || facts.info()?.request?.state !== 'open') return null;
    if (checks.state === 'failed') return { tone: 'bad', words: `${checks.failed} failed` };
    const waits = waitingOf(facts.pipeline());
    if (waits) return { tone: 'wait', words: `${waits.count} ${waits.count === 1 ? 'job waits' : 'jobs wait'}` };
    if (checks.state === 'pending') return { tone: 'wait', words: `${checks.pending} running` };
    return null;
  };
  const tabName: Record<Tab, string> = {
    overview: 'Overview',
    comments: 'Comments',
    changes: 'Changes',
    checks: 'Checks',
  };
  return (
    <Frame
      details={props.details}
      what="request"
      onAgain={facts.again}
      from={
        <Show when={task()} fallback={projectName(props.what.projectId)}>
          {(known) => (
            <>
              From the task{' '}
              <a class="detail-link" href={taskHref(props.taskId)}>
                {known().info.title}
              </a>{' '}
              · {projectName(known().info.projectId)}
              <Show when={agentOf(known())}>{(agent) => <> · {agent().name}</>}</Show>
            </>
          )}
        </Show>
      }
      status={
        <RequestStatus
          facts={facts}
          taskId={props.taskId}
          detail={props.details.detail()}
          onTab={setTab}
          foot={props.what.foot}
        />
      }
    >
      <Tabs
        label="Parts of the request"
        chosen={tab()}
        onChoose={setTab}
        tabs={[
          { id: 'overview', name: 'Overview' },
          {
            id: 'comments',
            name: 'Comments',
            count: notes(),
            badge: facts.comments().length > 0 ? `${facts.comments().length} open` : null,
          },
          { id: 'changes', name: 'Changes', count: facts.files()?.length ?? null },
          { id: 'checks', name: 'Checks', dot: checksDot() },
        ]}
      />
      <div class="detail-body" role="tabpanel" aria-label={tabName[tab()]}>
        <Switch>
          <Match when={tab() === 'overview'}>
            <Show when={props.details.detail()}>
              {(detail) => <Overview detail={detail()} projectId={props.what.projectId} taskId={props.taskId} />}
            </Show>
          </Match>
          <Match when={tab() === 'comments'}>
            <Show when={props.details.detail()}>
              {(detail) => <Notes detail={detail()} projectId={props.what.projectId} />}
            </Show>
            <LineComments comments={facts.comments()} />
          </Match>
          <Match when={tab() === 'changes'}>
            <Changes taskId={props.taskId} files={facts.files()} problem={facts.filesProblem()} />
          </Match>
          <Match when={tab() === 'checks'}>
            <Checks taskId={props.taskId} />
          </Match>
        </Switch>
      </div>
    </Frame>
  );
}

/**
 * A pull or merge request in full, in a panel of its own at the side of the screen. Its head says
 * what it waits for, with the press that clears it; under that, what it says, what was written
 * under it, what it changes and its pipeline, a tab each. A request no task here is on has the
 * first two only: what it changes and its checks are the host's to show.
 */
export function RequestPanel(props: { details: Details }): JSX.Element {
  return (
    // Made anew for each request that is opened: it starts on its Overview, with its own facts.
    <Show when={props.details.opened()} keyed>
      {(what) => (
        <Show when={what.taskId} fallback={<RequestOnly details={props.details} what={what} />}>
          {(taskId) => <TaskRequest details={props.details} what={what} taskId={taskId()} />}
        </Show>
      )}
    </Show>
  );
}

/**
 * Where the side panels stand: at the right edge of the screen. `beside` gives them room of their
 * own next to a list, so every row of the list can still be pressed; without it they lie over
 * what is at that edge.
 */
export function DetailDock(props: { beside?: boolean; children: JSX.Element }): JSX.Element {
  return (
    <div class="detail-dock" classList={{ beside: props.beside }}>
      {props.children}
    </div>
  );
}
