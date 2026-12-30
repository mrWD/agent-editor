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
import { go, taskHref } from '../app/router';
import { checksOf, loadChecks } from '../core/checks';
import { brokenJobs, getPipeline, startWaiting, summary, type CiInfo } from '../core/ci';
import { core } from '../core/client';
import { copyText } from '../core/clipboard';
import {
  apartFrom,
  fixPrompt,
  gateOf,
  initials,
  issueFrom,
  issueTone,
  linkPlace,
  noteAbout,
  notesWords,
  peopleLines,
  pictureFrom,
  pipelineFailed,
  requestKind,
  requestStands,
  reviewWords,
  standingOf,
  standingOfDetail,
  startedWords,
  waitingOf,
  type Detail,
  type Gate as GateFacts,
  type Standing,
} from '../core/details';
import { askToFixChecks } from '../core/fixing';
import { arrange, openMenu, openMenuAt, type MenuItem } from '../core/menu';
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
  type Task,
} from '../core/store';
import { sizeOf } from '../core/sizes';
import { refreshRequests, requests, stageOfTask } from '../core/requests';
import { stageWord } from '../core/stages';
import { openInEditor } from '../core/work';
import { ago, Chip } from './bits';
import { Grip } from './Grip';
import { HostMark, RequestMark } from './HostMark';
import { Markdown } from './Markdown';
import { Chevron, PipelineCard } from './PipelineCard';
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
  /** For an issue: the task that works on it as things are now. The panel says how it goes, and leads to it. */
  worksOnIt?: () => string | null;
  /** For an issue: how a task is started on it while none works on it. */
  start?: StartOn;
  /** What else can be done with it, for "More" in the panel. */
  more?: () => MenuItem[];
};

/** How a task is started on an issue: where, with whom, and what may be picked instead. */
export type StartOn = {
  busy: () => boolean;
  run: () => void;
  /** The name of the project it would start in. */
  project: () => string;
  agent: () => { id: string; name: string; short: string } | undefined;
  change: () => MenuItem[];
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

/** A panel on the screen: what it is of, and the key of what it shows. */
type OnScreen = { what: 'issue' | 'request'; key: () => string | undefined };

/** The panels that are open, in the order they were opened: Escape closes the newest, and that one says so. */
const [onScreen, setOnScreen] = createSignal<OnScreen[]>([]);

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

/** The sign of a link that leaves the editor. */
function OutMark(): JSX.Element {
  return (
    <svg {...drawn} width="12" height="12">
      <path d="M6 3H3v10h10v-3M9 3h4v4M13 3L7 9" />
    </svg>
  );
}

function AgainMark(): JSX.Element {
  return (
    <svg {...drawn} width="12" height="12">
      <path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3" />
    </svg>
  );
}

/** Opens a menu under the button that was pressed. */
function menuUnder(event: MouseEvent, items: MenuItem[], label: string) {
  const button = event.currentTarget as HTMLElement;
  const box = button.getBoundingClientRect();
  openMenuAt({
    x: box.left,
    y: box.bottom + 4,
    rows: arrange(items),
    label,
    byKeys: event.detail === 0,
    opener: button,
  });
}

/** "More": what can be done with an issue or a request besides the one thing it waits for. */
function More(props: { label: string; items: () => MenuItem[] }): JSX.Element {
  let button: HTMLButtonElement | undefined;
  return (
    <button
      type="button"
      class="btn"
      ref={button}
      aria-haspopup="menu"
      aria-expanded={openMenu() !== null && openMenu()!.opener === button}
      onClick={(event) => menuUnder(event, props.items(), props.label)}
    >
      More
      <Chevron down />
    </button>
  );
}

/** What "More" holds for anything a tracker keeps: read it again, and its address to hand on. */
const commonItems = (details: Details, onAgain?: () => void): MenuItem[] => {
  const known = details.detail();
  return [
    {
      group: 'view',
      label: 'Read again',
      disabled: details.loading() ? 'It is being read' : undefined,
      run: () => {
        details.again();
        onAgain?.();
      },
    },
    ...(known
      ? ([
          { group: 'clipboard', label: 'Copy link', run: () => copyText(known.url) },
          { group: 'clipboard', label: `Copy ${known.key}`, run: () => copyText(known.key) },
          ...(known.branch
            ? [{ group: 'clipboard', label: 'Copy the name of the branch', run: () => copyText(known.branch!) }]
            : []),
        ] as MenuItem[])
      : []),
  ];
};

/**
 * The frame of a side panel. In its head: what it is and its key, a link that opens it in the
 * tracker, and a button that closes the panel. Under the head, in one scroll: the title, where it
 * comes from, how it stands, and what the panel shows of it.
 */
function Frame(props: {
  details: Details;
  /** What the panel is of, for whoever cannot see it: "issue", "request". Its width is kept under the same name. */
  what: 'issue' | 'request';
  /** Under the title: where it comes from. */
  from?: JSX.Element;
  /** How it stands, and what moves it on. */
  status?: JSX.Element;
  /** Done with "Read again", besides reading it anew from the tracker. */
  onAgain?: () => void;
  children: JSX.Element;
}): JSX.Element {
  const me: OnScreen = {
    // eslint-disable-next-line solid/reactivity -- a panel is of an issue or of a request for as long as it is there
    what: props.what,
    key: () => detail()?.key,
  };
  /** The one opened last is the one Escape closes. */
  const newest = () => onScreen()[onScreen().length - 1] === me;
  let closeButton: HTMLButtonElement | undefined;
  let scroll: HTMLDivElement | undefined;
  const detail = () => props.details.detail();
  const title = () => detail()?.title ?? props.details.opened()?.title ?? '';
  const kind = () => {
    const known = detail();
    if (props.what === 'issue') return 'Issue';
    return known ? requestKind(known.source) : 'Request';
  };

  onMount(() => {
    setOnScreen((now) => [...now, me]);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !newest()) return;
      event.preventDefault();
      props.details.close();
    };
    document.addEventListener('keydown', onKey);
    onCleanup(() => {
      document.removeEventListener('keydown', onKey);
      setOnScreen((now) => now.filter((one) => one !== me));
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
        <span class="detail-token">
          <Show when={props.what === 'issue'} fallback={<RequestMark />}>
            <HostMark host={detail()?.source ?? 'github'} />
          </Show>
          <span class="detail-kind">{kind()}</span>
          <Show when={detail()}>{(known) => <span class="detail-key mono">{known().key}</span>}</Show>
        </span>
        <span class="grow" />
        <Show when={detail()}>
          {(known) => (
            <a
              class="btn tiny ghost"
              href={known().url}
              target="_blank"
              rel="noreferrer"
              title="Open it in the browser"
            >
              Open in {trackerName[known().source]}
              <OutMark />
            </a>
          )}
        </Show>
        <button
          type="button"
          class="btn tiny ghost detail-close"
          ref={closeButton}
          aria-label={`Close the ${props.what}`}
          aria-keyshortcuts={newest() ? 'Escape' : undefined}
          title={newest() ? 'Close. Escape closes the one opened last' : 'Close'}
          onClick={() => props.details.close()}
        >
          <svg {...drawn}>
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
          <Show when={newest()}>
            <kbd aria-hidden="true">Esc</kbd>
          </Show>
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
            <button
              type="button"
              class="btn tiny"
              disabled={props.details.loading()}
              onClick={() => {
                props.details.again();
                props.onAgain?.();
              }}
            >
              Read again
            </button>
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

/**
 * What the head of a panel says first: a chip with how it stands and what it waits for, in one line;
 * the one press that moves it on, with "More" beside it; and a word on what that press does.
 */
function Status(props: {
  tone: Standing['tone'] | 'going';
  chip?: string;
  title?: JSX.Element;
  acts: JSX.Element;
  note?: JSX.Element;
  children?: JSX.Element;
}): JSX.Element {
  return (
    <section class="detail-status" aria-label="Where it stands">
      <Show when={props.chip}>
        <div class="detail-standing">
          <span class={`detail-chip ${props.tone}`}>{props.chip}</span>
          <h3 class="detail-status-title">{props.title}</h3>
        </div>
      </Show>
      <div class="detail-acts">{props.acts}</div>
      <Show when={props.note}>
        <p class="detail-note-line">{props.note}</p>
      </Show>
      {props.children}
    </section>
  );
}

/** A line of what stands before the merge. `you`: it waits for the user, who can clear it from here; `failed`: it broke. */
type Line = Omit<GateFacts, 'state'> & { state: GateFacts['state'] | 'you' | 'failed'; act?: JSX.Element };

const MARKS: Record<Line['state'], string> = { good: '✓', bad: '!', failed: '✕', wait: '', you: '' };

function LineMark(props: { state: Line['state'] }): JSX.Element {
  return (
    <span class={`gate-mark ${props.state}`} aria-hidden="true">
      {MARKS[props.state]}
    </span>
  );
}

/**
 * What stands before the merge, folded into one row: a mark for each line and how many are left.
 * Unfolded, a line each: what it is about and how it stands. It is unfolded by itself while
 * something failed, until the user folds it.
 */
function BeforeMerge(props: { lines: Line[] }): JSX.Element {
  const [chosen, setChosen] = createSignal<boolean | null>(null);
  const shown = () => chosen() ?? props.lines.some((line) => line.state === 'failed');
  const left = () => props.lines.filter((line) => line.state !== 'good').length;
  return (
    <div class="detail-gates">
      <button type="button" class="detail-fold" aria-expanded={shown()} onClick={() => setChosen(!shown())}>
        <span class="detail-fold-name">Before it can merge</span>
        <span class="detail-fold-marks">
          <Index each={props.lines}>{(line) => <LineMark state={line().state} />}</Index>
        </span>
        <span class="detail-fold-left">{left() === 0 ? 'All clear' : `${left()} of ${props.lines.length} left`}</span>
        <span class="detail-fold-do">
          {shown() ? 'Hide' : 'Show'}
          <Chevron down={!shown()} up={shown()} />
        </span>
      </button>
      <Show when={shown()}>
        <div class="detail-lines" role="group" aria-label="Before it can merge">
          <Index each={props.lines}>
            {(line) => (
              <div class={`gate ${line().state}`}>
                <LineMark state={line().state} />
                <span class="gate-title">{line().title}</span>
                <span class="gate-note">{line().note}</span>
                {line().act}
              </div>
            )}
          </Index>
        </div>
      </Show>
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

function LinkMark(): JSX.Element {
  return (
    <svg {...drawn}>
      <path d="M7 9.5a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.8.8M9 6.5a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.8-.8" />
    </svg>
  );
}

/** What it says and who is on it: the people, the branch, the issue, the labels, the description and what is attached. */
function Overview(props: {
  what: 'issue' | 'request';
  detail: Detail;
  details: Details;
  onAgain?: () => void;
  projectId: string;
  taskId?: string;
}): JSX.Element {
  const issue = () => (props.taskId ? state.tasks[props.taskId]?.info.issue : null);
  /** The issue is read beside its request already, where the panels stand side by side. */
  const beside = (key: string) => onScreen().some((one) => one.what === 'issue' && one.key() === key);
  return (
    <>
      <dl class="detail-facts">
        {/* The people of an issue are said under its title. */}
        <Show when={props.what === 'request' && peopleLines(props.detail).length > 0}>
          <dt>People</dt>
          <dd class="detail-people">{peopleLines(props.detail).join(' · ')}</dd>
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
                <a class="detail-link mono" href={known().url} target="_blank" rel="noreferrer" title={known().title}>
                  {known().key}
                </a>{' '}
                <span class="fine">
                  {beside(known().key) ? 'open at the left' : `in ${trackerName[known().source]}`}
                </span>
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
        <dt>Changed</dt>
        <dd class="detail-changed">
          <Show when={props.detail.updatedAt > 0}>{ago(props.detail.updatedAt)}</Show>
          <button
            type="button"
            class="btn tiny ghost detail-again"
            classList={{ turning: props.details.loading() }}
            aria-label={`Read again from ${trackerName[props.detail.source]}`}
            disabled={props.details.loading()}
            onClick={() => {
              props.details.again();
              props.onAgain?.();
            }}
          >
            <AgainMark />
            {props.details.loading() ? 'Reading' : 'Read again'}
          </button>
        </dd>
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
        <section class="detail-attached" aria-label="Attached">
          <h3 class="detail-caps">Attached</h3>
          <ul class="detail-links">
            <For each={props.detail.links}>
              {(link) => (
                <li>
                  <a href={link.url} target="_blank" rel="noreferrer">
                    <Show when={/\/(merge_requests|pull|pull-requests)\/\d+/.test(link.url)} fallback={<LinkMark />}>
                      <RequestMark />
                    </Show>
                    <span class="detail-link-name">{link.title || link.url}</span>
                    <span class="fine">{linkPlace(link.url)}</span>
                  </a>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </>
  );
}

/** One thing somebody wrote: who, when, what about, and what it says. */
function Written(props: { author: string; at: number; class?: string; about?: JSX.Element; children: JSX.Element }) {
  return (
    <article class={`detail-note ${props.class ?? ''}`}>
      <span class="detail-who" aria-hidden="true">
        {initials(props.author)}
      </span>
      <p class="detail-note-head">
        <span class="who">{props.author || 'Somebody'}</span>
        <Show when={props.at > 0}>
          <span class="fine">{ago(props.at)}</span>
        </Show>
      </p>
      <div class="detail-note-body">
        {props.about}
        {props.children}
      </div>
    </article>
  );
}

/** What was written under it, oldest first, with the way to answer where it lives. */
function Notes(props: { title: string; notes: Detail['notes']; detail: Detail; projectId: string }): JSX.Element {
  return (
    <section class="detail-notes" aria-label="Comments">
      <div class="detail-part-head">
        <h3 class="detail-caps">{props.title}</h3>
        <a class="btn tiny ghost" href={props.detail.url} target="_blank" rel="noreferrer">
          Reply in {trackerName[props.detail.source]}
          <OutMark />
        </a>
      </div>
      <For each={props.notes}>
        {(note) => (
          <Written
            author={note.author}
            at={note.at}
            about={
              <Show when={noteAbout(note)}>
                <span class="detail-about" classList={{ mono: note.kind === 'comment' }}>
                  {noteAbout(note)}
                </span>
              </Show>
            }
          >
            <Show when={note.body.trim() !== ''}>
              <Markdown text={note.body} pictures={pictureFrom(props.projectId)} />
            </Show>
          </Written>
        )}
      </For>
    </section>
  );
}

/**
 * How an issue stands: its state in the tracker and what happens with it, whether its request or
 * the agent on its task; then the way to that task, or the way to start one. What can be done is
 * there even when the tracker could not be read.
 */
function IssueStatus(props: { details: Details; what: Opened; onRequest?: (task: Task) => void }): JSX.Element {
  const detail = () => props.details.detail();
  const taskId = () => props.what.worksOnIt?.() ?? null;
  const task = () => (taskId() ? state.tasks[taskId()!] : undefined);
  const request = () => (taskId() ? requests[taskId()!] : undefined);
  const starting = () => (taskId() ? undefined : props.what.start);
  const requestKey = (known: { number: number; url: string }) =>
    `${known.url.includes('/merge_requests/') ? '!' : '#'}${known.number}`;
  const stage = () => (task() ? stageOfTask(task()!) : null);
  const goes = () => (
    <Switch>
      <Match when={task() && request()}>
        {(known) => (
          <>
            Its {known().request.url.includes('/merge_requests/') ? 'merge request' : 'pull request'}{' '}
            <Show
              when={props.onRequest}
              fallback={
                <a class="detail-request" href={taskHref(taskId()!, 'changes')}>
                  {requestKey(known().request)}
                </a>
              }
            >
              {(open) => (
                <button type="button" class="detail-request" onClick={() => open()(task()!)}>
                  {requestKey(known().request)}
                </button>
              )}
            </Show>{' '}
            {requestStands(known())}
          </>
        )}
      </Match>
      <Match when={task()}>
        {(known) => (
          <>
            <Show when={agentOf(known())}>
              {(agent) => (
                <>
                  <Chip agentId={agent().id} short={agent().short} />{' '}
                </>
              )}
            </Show>
            {agentOf(known())?.name ?? 'A task'} works on it ·{' '}
            <span classList={{ 'detail-turn': ['needs', 'turn'].includes(stage()!) }}>{stageWord(stage()!)}</span>
          </>
        )}
      </Match>
      <Match when={taskId()}>A task works on it</Match>
      <Match when={starting()}>No task yet</Match>
      {/* Read from its own task: the agent and the request are on the screen already. */}
      <Match when={true}>This task works on it</Match>
    </Switch>
  );
  return (
    <Status
      tone={issueTone(detail()?.state ?? '')}
      chip={detail()?.state}
      title={goes()}
      acts={
        <>
          <Show when={taskId()}>
            {(id) => (
              <a
                class="btn primary"
                href={taskHref(id())}
                title="Open its task: the agent, the code, the changes and the preview"
              >
                Open task
              </a>
            )}
          </Show>
          <Show when={starting()}>
            {(start) => (
              <button
                type="button"
                class="btn primary"
                title="Start a task on it: the agent, the code, the changes and the preview"
                disabled={start().busy()}
                onClick={() => start().run()}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M2.5 1.5l6 3.5-6 3.5z" fill="currentColor" />
                </svg>
                Start a task
              </button>
            )}
          </Show>
          <More
            label="More about the issue"
            items={() => [...(props.what.more?.() ?? []), ...commonItems(props.details)]}
          />
        </>
      }
      note={
        <Show when={starting()}>
          {(start) => (
            <span class="detail-starts">
              Starts in <b>{start().project()}</b>
              <Show when={start().agent()}>
                {(agent) => (
                  <>
                    {' '}
                    with <Chip agentId={agent().id} short={agent().short} /> <b>{agent().name}</b>
                  </>
                )}
              </Show>
              <Show when={start().change().length > 1}>
                <button
                  type="button"
                  class="btn tiny ghost"
                  aria-haspopup="menu"
                  aria-label="Change how the task starts"
                  onClick={(event) => menuUnder(event, start().change(), 'How the task starts')}
                >
                  Change
                </button>
              </Show>
            </span>
          )}
        </Show>
      }
    />
  );
}

/** An issue in full, in a panel at the side of the screen. The list it was opened from stays where it is. */
export function IssuePanel(props: {
  details: Details;
  /** Opens the request of the issue's task beside it, where there is room for two panels. */
  onRequest?: (task: Task) => void;
}): JSX.Element {
  const [tab, setTab] = createSignal<Tab>('overview');
  // Another issue in the same panel opens on what it says.
  createEffect(
    on(
      () => props.details.opened()?.id,
      () => setTab('overview'),
      { defer: true },
    ),
  );
  const notes = () => props.details.detail()?.notes ?? [];
  return (
    <Show when={props.details.opened()}>
      {(what) => (
        <Frame
          details={props.details}
          what="issue"
          from={
            <Show when={props.details.detail()}>
              {(detail) => <>{issueFrom(detail(), projectName(what().projectId))}</>}
            </Show>
          }
          status={
            <Show when={props.details.detail() || what().start || what().worksOnIt}>
              <IssueStatus details={props.details} what={what()} onRequest={props.onRequest} />
            </Show>
          }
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
                    { id: 'comments', name: 'Comments', count: notes().length },
                  ]}
                />
                <div class="detail-body" role="tabpanel" aria-label={tab() === 'overview' ? 'Overview' : 'Comments'}>
                  <Show
                    when={tab() === 'comments'}
                    fallback={
                      <Overview what="issue" detail={detail()} details={props.details} projectId={what().projectId} />
                    }
                  >
                    <Notes title={notesWords(notes())} notes={notes()} detail={detail()} projectId={what().projectId} />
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

/** How many lines came and went: "+31 −4". What is none is left out. */
function Sizes(props: { added: number; removed: number }): JSX.Element {
  return (
    <span class="detail-sizes mono">
      <Show when={props.added > 0 || props.removed === 0}>
        <span class="plus">+{props.added}</span>
      </Show>
      <Show when={props.removed > 0}>
        {' '}
        <span class="minus">−{props.removed}</span>
      </Show>
    </span>
  );
}

/** One file a request changes. Pressed, it shows what changed in it. */
function ChangedFile(props: { taskId: string; file: SpanFile }): JSX.Element {
  const [diff, setDiff] = createSignal<FileDiff | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [shown, setShown] = createSignal(false);
  const read = (event: Event) => {
    setShown((event.currentTarget as HTMLDetailsElement).open);
    if (!shown() || diff()) return;
    gitDiffOver(props.taskId, props.file.path, 'branch')
      .then(setDiff)
      .catch((error) => setProblem(message(error)));
  };
  return (
    <details class="detail-file" onToggle={read}>
      <summary>
        <Chevron down={shown()} />
        <span class="detail-path mono" title={props.file.path}>
          <span class="detail-folder">{props.file.path.slice(0, props.file.path.lastIndexOf('/') + 1)}</span>
          <span class="detail-file-name">{props.file.path.slice(props.file.path.lastIndexOf('/') + 1)}</span>
        </span>
        <Show when={props.file.kind !== 'modified'}>
          <span class="tag">{props.file.kind === 'added' ? 'new' : 'removed'}</span>
        </Show>
        <Sizes added={props.file.added} removed={props.file.removed} />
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
            <div class="diff" role="group" aria-label={`Change to ${props.file.path}`} tabindex="0">
              <For each={known().hunks}>
                {(hunk) => (
                  <>
                    <p class="detail-hunk">
                      Lines {hunk.fromLine}–{hunk.toLine}
                    </p>
                    <For each={hunk.lines}>
                      {(line) => (
                        <div class="diff-line" classList={{ plus: line.kind === 'add', minus: line.kind === 'remove' }}>
                          <span class="detail-no" aria-hidden="true">
                            {line.newNo ?? line.oldNo}
                          </span>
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
            <div class="detail-part-head">
              <h3 class="detail-caps">
                {known().length === 0
                  ? 'The branch changes nothing yet'
                  : `${known().length} ${known().length === 1 ? 'file' : 'files'}`}
              </h3>
              <Show when={known().length > 0}>
                <Sizes
                  added={known().reduce((sum, file) => sum + file.added, 0)}
                  removed={known().reduce((sum, file) => sum + file.removed, 0)}
                />
              </Show>
              <span class="fine detail-copy">this computer's copy of the branch</span>
            </div>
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
        {(known) => <PipelineCard task={known()} pushes="" inPanel />}
      </Show>
    </section>
  );
}

/** What reviewers wrote about lines of the change and nobody has settled yet, with the press that hands it to the agent. */
function LineComments(props: {
  comments: ReviewComment[];
  taskId: string;
  projectId: string;
  /** Why the agent cannot be asked right now, if it cannot. */
  cannotAsk?: string;
  busy: boolean;
  onAsk: () => void;
}): JSX.Element {
  const openInCode = (comment: ReviewComment) => {
    go(taskHref(props.taskId, 'code'));
    setTimeout(() => openInEditor(props.taskId, comment.path!, comment.line ?? undefined), 0);
  };
  return (
    <Show when={props.comments.length > 0}>
      <section class="detail-notes" aria-label="Comments on lines">
        <div class="detail-part-head">
          <h3 class="detail-caps open">Open on lines · {props.comments.length}</h3>
          <button
            type="button"
            class="btn tiny"
            disabled={props.busy || props.cannotAsk !== undefined}
            title={props.cannotAsk}
            onClick={() => props.onAsk()}
          >
            Ask agent to fix {props.comments.length === 1 ? 'this' : 'these'}
          </button>
        </div>
        <For each={props.comments}>
          {(comment) => (
            <Written
              author={comment.author}
              at={comment.at}
              about={
                <Show when={comment.path}>
                  {(path) => (
                    <button
                      type="button"
                      class="detail-about mono"
                      title={`Open ${path()} in the code`}
                      onClick={() => openInCode(comment)}
                    >
                      {path().slice(path().lastIndexOf('/') + 1)}
                      {comment.line ? `:${comment.line}` : ''}
                    </button>
                  )}
                </Show>
              }
            >
              <Markdown text={comment.body} pictures={pictureFrom(props.projectId)} />
            </Written>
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

/** Why the agent of a task cannot be asked for anything right now, or `undefined` when it can. */
function whyNotAsk(taskId: string): string | undefined {
  const task = state.tasks[taskId];
  if (task?.info.state === 'idle' || task?.info.state === 'asleep') return undefined;
  const name = (task && agentOf(task)?.name) || 'The agent';
  return task?.info.state === 'waiting_permission'
    ? `${name} waits for your answer in its conversation.`
    : `${name} is working. Ask when its turn ends.`;
}

/**
 * How the request of a task stands, at the head of its panel: what it waits for in words, the one
 * press that clears it where one can be made from here, and, folded, a line for each thing between
 * it and its merge. The merge itself is the Changes view's: this panel only reads and clears.
 */
function RequestStatus(props: { facts: RequestFacts; taskId: string; details: Details }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each request, so neither the facts nor the task change under it
  const [facts, taskId] = [props.facts, props.taskId];
  const detail = () => props.details.detail();
  const request = () => facts.info()?.request ?? null;
  const host = () => facts.info()?.host?.name ?? 'The host';
  const target = () => facts.info()?.defaults?.base ?? detail()?.base ?? 'main';
  const local = () => checksOf(taskId);
  const task = () => state.tasks[taskId];
  const agentName = () => {
    const known = task();
    return (known && agentOf(known)?.name) || 'The agent';
  };
  const word = () => facts.info()?.host?.word ?? 'request';
  const busy = () => Boolean(facts.busy());
  const waiting = () => waitingOf(facts.pipeline());
  const broken = () => brokenJobs(facts.pipeline());

  const standing = (): Standing | null => {
    const known = request();
    if (known && facts.info()?.host) {
      const failed = broken().map((job) => job.name);
      return standingOf(known, local(), Boolean(facts.info()?.ready), host(), target(), waiting(), failed);
    }
    const whole = detail();
    return whole ? standingOfDetail(whole) : null;
  };

  /** The line of the pipeline, with the jobs that failed or wait for a person by what they are. */
  const pipelineLine = (checks: GateFacts): Line => {
    const waits = waiting();
    const known = facts.pipeline();
    const jobs = known?.pipeline?.runs.flatMap((run) => run.jobs) ?? [];
    const started = facts.started();
    // What was started is on its way: the line waits with it, as the pipeline says.
    const going = jobs.some((job) => job.state === 'running' || job.state === 'pending');
    const state: Line['state'] =
      checks.state === 'bad'
        ? 'failed'
        : started?.tone === 'bad'
          ? 'bad'
          : waits?.holds
            ? waits.act
              ? 'you'
              : 'wait'
            : started && going
              ? 'wait'
              : checks.state;
    // How the other jobs stand, as the pipeline has them; without it, what the host said of the checks.
    const rest = waits ? waits.rest : jobs.length > 0 ? summary(jobs, known!.host) : checks.note;
    const note =
      (checks.state === 'bad' && !waits && pipelineFailed(known)) || [waits?.words, rest].filter(Boolean).join(' · ');
    return { title: 'Pipeline', state, note };
  };
  const lines = (): Line[] => {
    const known = request();
    if (known?.state !== 'open') return [];
    const said = gateOf(known, host());
    const gate = (title: string) => said.find((one) => one.title === title)!;
    const here = local();
    const found: Line[] = [];
    if (known.draft) found.push({ title: 'Draft', state: 'bad', note: 'Opened as a draft' });
    if ((here?.total ?? 0) > 0) {
      found.push({
        title: 'Checks here',
        state: here!.failed > 0 ? 'failed' : here!.running > 0 ? 'wait' : 'good',
        note:
          here!.failed > 0
            ? `${here!.failed} failed on this computer`
            : `${here!.done} of ${here!.total} lines of “Done when” are done`,
        act: (
          <a class="btn tiny ghost" href={taskHref(taskId, 'checks')}>
            Open
          </a>
        ),
      });
    }
    found.push(pipelineLine(gate('Checks')));
    const conflicts = gate('Conflicts');
    found.push(
      {
        title: 'Review',
        state: gate('Review').state,
        note: reviewWords(known.review, {
          reviewers: detail()?.reviewers ?? [],
          approvedBy: facts.approval()?.by ?? [],
          threads: facts.comments().length,
        }),
      },
      { ...conflicts, state: conflicts.state === 'bad' ? 'failed' : conflicts.state },
    );
    return found;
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

  /** The one thing that moves it on from here, by what it waits for first: the same order as the words above it. */
  type Step = 'ready' | 'here' | 'update' | 'fixChecks' | 'fixComments' | 'release' | 'merge';
  const step = (): Step | null => {
    const known = request();
    if (known?.state !== 'open') return null;
    if (known.draft) return 'ready';
    if ((local()?.failed ?? 0) > 0) return 'here';
    if (known.mergeable === false) return 'update';
    if (known.checks.state === 'failed') return 'fixChecks';
    if (known.review === 'changes_requested') return facts.comments().length > 0 ? 'fixComments' : null;
    if (waiting()?.holds && waiting()!.act) return 'release';
    return standing()?.tone === 'ready' ? 'merge' : null;
  };
  const asks = () => step() === 'fixChecks' || step() === 'fixComments';
  const note = () => {
    // A draft says all there is to it in its line and on its button.
    if (step() === 'ready') return '';
    if (!asks()) return standing()?.hint ?? '';
    const cannot = whyNotAsk(taskId);
    if (cannot) return cannot;
    if (step() === 'fixComments') {
      const count = facts.comments().length;
      return `${agentName()} is given ${count === 1 ? 'the open comment' : `the ${count} open comments`} and asked to make the changes.`;
    }
    const many = broken().length > 1;
    const logs = facts.pipeline()?.can.readLog ? (many ? ', with their logs,' : ', with its log,') : '';
    return broken().length === 0
      ? `${agentName()} is told that the checks failed, and asked to fix it and push.`
      : `${agentName()} is told which ${many ? 'jobs' : 'job'} failed${logs} and asked to fix it and push.`;
  };
  /** Hands the agent what stands in the way: the jobs that failed with their logs, or the open comments. */
  const askToFix = () =>
    step() === 'fixChecks'
      ? askToFixChecks(taskId, request()!.url)
      : sendPrompt(taskId, fixPrompt(facts.comments(), word()));
  const release = (primary: boolean) => (
    <Show when={waiting()?.act ? waiting() : null}>
      {(waits) => (
        <button
          type="button"
          class="btn"
          classList={{ armed: armed(), primary: primary && !armed() }}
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
    </Show>
  );
  const items = (): MenuItem[] => [
    { group: 'open', label: 'Open the task’s changes', run: () => go(taskHref(taskId, 'changes')) },
    ...(facts.approval()?.canTakeBack
      ? [
          {
            group: 'edit',
            label: 'Take back your approval',
            disabled: busy() ? 'Something else is being done' : undefined,
            run: () => facts.act('approve', () => approveRequest(taskId, false)),
          } as const,
        ]
      : []),
    ...commonItems(props.details, facts.again),
  ];

  return (
    <Show when={standing()}>
      {(said) => (
        <Status
          tone={said().tone}
          chip={said().chip}
          title={said().title}
          note={note()}
          acts={
            <>
              <Switch>
                <Match when={step() === 'ready'}>
                  <button
                    type="button"
                    class="btn primary"
                    disabled={busy()}
                    title={`Take the ${word()} out of draft on ${host()}. ${said().hint}`}
                    onClick={() => void facts.act('ready', () => setRequestReady(taskId, true))}
                  >
                    {facts.busy() === 'ready' ? 'Asking' : 'Mark as ready'}
                  </button>
                </Match>
                <Match when={step() === 'here'}>
                  <a class="btn primary" href={taskHref(taskId, 'checks')}>
                    Open the checks
                  </a>
                </Match>
                <Match when={step() === 'update' || step() === 'merge'}>
                  {/* Read over the Changes view itself, the panel makes room for what it leads to. */}
                  <a class="btn primary" href={taskHref(taskId, 'changes')} onClick={() => props.details.close()}>
                    {step() === 'merge' ? 'Merge in Changes' : 'Open Changes'}
                  </a>
                </Match>
                <Match when={asks()}>
                  <button
                    type="button"
                    class="btn primary"
                    disabled={busy() || whyNotAsk(taskId) !== undefined}
                    onClick={() => void facts.act('fix', askToFix)}
                  >
                    {facts.busy() === 'fix' ? 'Asking' : 'Ask agent to fix'}
                  </button>
                </Match>
                <Match when={step() === 'release'}>{release(true)}</Match>
              </Switch>
              <Show when={request()?.state === 'open' && step() !== 'release'}>{release(false)}</Show>
              <Show when={request()?.state === 'open' && waiting()?.url}>
                {(url) => (
                  <a
                    class="btn"
                    href={url()}
                    target="_blank"
                    rel="noreferrer"
                    title="Only the reviewers of the environment may approve it"
                  >
                    Open on {host()}
                  </a>
                )}
              </Show>
              <Show when={facts.approval()?.canApprove}>
                <button
                  type="button"
                  class="btn"
                  disabled={busy()}
                  title={`Approve the ${word()} on ${host()} in your name`}
                  onClick={() => void facts.act('approve', () => approveRequest(taskId, true))}
                >
                  {facts.busy() === 'approve' ? 'Approving' : 'Approve'}
                </button>
              </Show>
              <More label="More about the request" items={items} />
            </>
          }
        >
          <Show when={facts.started()}>
            {(came) => (
              <p class={`gate-said ${came().tone}`} role="status">
                {came().words}
              </p>
            )}
          </Show>
          <Show when={facts.problem()}>{(problem) => <ToolProblem said={problem()} />}</Show>
          <Show when={lines().length > 0}>
            <BeforeMerge lines={lines()} />
          </Show>
        </Status>
      )}
    </Show>
  );
}

/** The panel of a request no task here is on: what the tracker says of it, and what was written under it. */
function RequestOnly(props: { details: Details; what: Opened }): JSX.Element {
  const [tab, setTab] = createSignal<Tab>('overview');
  const notes = () => props.details.detail()?.notes ?? [];
  return (
    <Frame
      details={props.details}
      what="request"
      from={<>{projectName(props.what.projectId)}</>}
      status={
        <Show when={props.details.detail()}>
          {(detail) => (
            <Status
              tone={standingOfDetail(detail()).tone}
              chip={standingOfDetail(detail()).chip}
              title={standingOfDetail(detail()).title}
              note={standingOfDetail(detail()).hint}
              acts={<More label="More about the request" items={() => commonItems(props.details)} />}
            />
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
                { id: 'comments', name: 'Comments', count: notes().length },
              ]}
            />
            <div class="detail-body" role="tabpanel" aria-label={tab() === 'overview' ? 'Overview' : 'Comments'}>
              <Show
                when={tab() === 'comments'}
                fallback={
                  <Overview what="request" detail={detail()} details={props.details} projectId={props.what.projectId} />
                }
              >
                <Notes title={notesWords(notes())} notes={notes()} detail={detail()} projectId={props.what.projectId} />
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
  /** What was written under it, apart from the comments on lines that are shown on their own. */
  const notes = () => apartFrom(props.details.detail()?.notes ?? [], facts.comments());
  const word = () => facts.info()?.host?.word ?? 'request';
  const askAboutLines = () => sendPrompt(props.taskId, fixPrompt(facts.comments(), word()));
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
      status={<RequestStatus facts={facts} taskId={props.taskId} details={props.details} />}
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
            count: notes().length + facts.comments().length,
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
              {(detail) => (
                <Overview
                  what="request"
                  detail={detail()}
                  details={props.details}
                  onAgain={facts.again}
                  projectId={props.what.projectId}
                  taskId={props.taskId}
                />
              )}
            </Show>
          </Match>
          <Match when={tab() === 'comments'}>
            <LineComments
              comments={facts.comments()}
              taskId={props.taskId}
              projectId={props.what.projectId}
              busy={facts.busy() !== null}
              cannotAsk={whyNotAsk(props.taskId)}
              onAsk={() => void facts.act('fix', askAboutLines)}
            />
            <Show when={props.details.detail()}>
              {(detail) => (
                <Notes
                  title={
                    facts.comments().length > 0 && notes().length > 0
                      ? `On the ${word()} · ${notes().length}`
                      : notesWords(notes())
                  }
                  notes={notes()}
                  detail={detail()}
                  projectId={props.what.projectId}
                />
              )}
            </Show>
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
