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
import { go, taskHref } from '../app/router';
import { checksOf, loadChecks } from '../core/checks';
import {
  checksLine,
  fixPrompt,
  gateOf,
  listed,
  pictureFrom,
  requestKind,
  standingOf,
  standingOfDetail,
  trackerName,
  waitingOf,
  type Detail,
  type Gate as GateFacts,
  type Standing,
} from '../core/details';
import { askToFixChecks } from '../core/fixing';
import { remember } from '../core/kept';
import { askToMove, canMove } from '../core/moving';
import { refreshRequests, requests, stageOfTask } from '../core/requests';
import { sizeOf } from '../core/sizes';
import { stageWord } from '../core/stages';
import {
  changedSum,
  checksHereWords,
  doneWhenOf,
  freeNow,
  nextStep,
  readyWords,
  splitPath,
  storyName,
  taskNow,
  type Next,
} from '../core/story';
import {
  agentOf,
  approveRequest,
  cancelTurn,
  gitFiles,
  mergeRequest,
  projectName,
  replyToComment,
  sendPrompt,
  setRequestReady,
  state,
  type ReviewComment,
  type SpanFile,
  type Task,
} from '../core/store';
import { openInEditor, setWork } from '../core/work';
import { ago, Chip } from './bits';
import {
  ARMED_FOR,
  Checks,
  createRequestFacts,
  DetailDock,
  FileDiffOf,
  Gate,
  Notes,
  Overview,
  type RequestFacts,
} from './DetailPanel';
import { Grip } from './Grip';
import { Markdown } from './Markdown';
import { HostMark, RequestMark, requestWords, type Previews, type Story, type StoryRequest } from './Previews';
import { ToolProblem } from './ToolProblem';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The least width left to the list beside the story, however wide the story is dragged. */
const LEAST_BESIDE = 280;
/** How many files of the branch are shown before "Show all". */
const FIRST_FILES = 3;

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

function OutMark(): JSX.Element {
  return (
    <svg {...drawn} width="12" height="12">
      <path d="M6 3H3v10h10v-3M9 3h4v4M13 3L7 9" />
    </svg>
  );
}

/** Where the story stands at the right of the screen: beside the list, which keeps the room that is left. */
export function PreviewDock(props: { previews: Previews }): JSX.Element {
  return (
    <DetailDock beside>
      {/* Made anew for each story that is opened: it starts where it was asked to, with its parts folded. */}
      <Show when={props.previews.story()} keyed>
        {(story) => <StoryPanel previews={props.previews} story={story} />}
      </Show>
    </DetailDock>
  );
}

/** What a part of the story shows unfolded: the parts a press opens, and where each one is. */
type Folds = {
  issueText: boolean;
  issueNotes: boolean;
  allFiles: boolean;
  requestText: boolean;
  requestNotes: boolean;
  jobs: boolean;
};

/**
 * One issue and its request as one story, in one panel: in its head, which issue and which request
 * with an arrow between them, "Read again" and "Close"; then what waits now and the press that moves
 * it on; then three steps: what was asked, what was done so far, and where the request stands.
 */
function StoryPanel(props: { previews: Previews; story: Story }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each story, so neither changes under it
  const [previews, story] = [props.previews, props.story];
  let closeButton: HTMLButtonElement | undefined;
  let scroll: HTMLDivElement | undefined;
  /** The step of each part, to go to when its chip in the head is pressed. */
  const steps: Partial<Record<'issue' | 'request', HTMLElement>> = {};
  const [current, setCurrent] = createSignal(previews.on().part);
  /** Bumped by "Read again": what the story reads of the task reads anew too. */
  const [readAt, setReadAt] = createSignal(0);
  const request = () => story.request();
  const words = () => {
    const known = request();
    return known ? requestWords(known) : null;
  };
  const issueDetail = () => previews.issue.detail();
  const requestDetail = () => previews.request.detail();
  const title = () =>
    story.issue
      ? // A tracker that gives no title for it leaves the one the list had.
        issueDetail()?.title || story.issue.title
      : requestDetail()?.title || request()?.title || previews.request.opened()?.title || '';
  const hosts = () => {
    const where = { github: 'GitHub', gitlab: 'GitLab', linear: 'Linear', sentry: 'Sentry' };
    const names = [
      story.issue ? (issueDetail() ? trackerName[issueDetail()!.source] : where[story.issue.host]) : '',
      request() ? (request()!.url.includes('/merge_requests/') ? 'GitLab' : 'GitHub') : '',
    ];
    return listed([...new Set(names.filter(Boolean))]);
  };
  const loading = () => previews.issue.loading() || previews.request.loading();

  /** Stops keeping the request's step in view once the user has gone somewhere of their own. */
  let stopSettling = () => {};
  let content: HTMLDivElement | undefined;
  const goTo = (part: 'issue' | 'request', smooth = true) => {
    setCurrent(part);
    const step = steps[part];
    if (!step || !scroll) return;
    const top = scroll.scrollTop + step.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12;
    scroll.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
  };

  onMount(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      previews.close();
    };
    document.addEventListener('keydown', onKey);
    onCleanup(() => document.removeEventListener('keydown', onKey));
    closeButton?.focus();
    // Opened on the request: its step is brought into view, and kept there while what is read comes in
    // above it, until the user scrolls or presses a chip, or a moment has passed.
    if (previews.on().part !== 'request' || !story.issue || !content || !scroll) return;
    let settling = true;
    const settle = () => settling && goTo('request', false);
    const stop = () => (settling = false);
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(settle);
    watch?.observe(content);
    requestAnimationFrame(settle);
    const done = setTimeout(stop, 3000);
    scroll.addEventListener('wheel', stop, { passive: true });
    scroll.addEventListener('touchstart', stop, { passive: true });
    scroll.addEventListener('keydown', stop);
    onCleanup(() => {
      clearTimeout(done);
      watch?.disconnect();
    });
    stopSettling = stop;
  });

  const again = () => {
    previews.issue.again();
    previews.request.again();
    setReadAt(Date.now());
  };

  return (
    <aside
      class="detail story"
      aria-label={storyName(story.issue?.key ?? null, words()?.long ?? null)}
      style={{ width: `${sizeOf('story')}px` }}
    >
      <Grip
        name="story"
        edge="left"
        label="Drag to make the story wider or narrower"
        room={() => window.innerWidth - LEAST_BESIDE}
      />
      <div class="detail-head story-head">
        <Show when={story.issue}>
          {(issue) => (
            <button
              type="button"
              class="story-token"
              aria-current={current() === 'issue' ? 'true' : undefined}
              aria-label={`Issue ${issue().key}`}
              title="Go to what was asked"
              onClick={() => {
                stopSettling();
                goTo('issue');
              }}
            >
              <HostMark host={issue().host} />
              <span class="story-token-word">Issue</span>
              <span class="mono">{issue().key}</span>
            </button>
          )}
        </Show>
        <Show when={story.issue && (words() || !story.ended)}>
          <svg {...drawn} width="12" height="12" class="story-arrow">
            <path d="M6.5 4.5L10 8l-3.5 3.5" />
          </svg>
        </Show>
        <Show
          when={request()}
          fallback={
            <Show when={story.issue && !story.ended}>
              <span class="fine story-none">no request yet</span>
            </Show>
          }
        >
          {(known) => (
            <button
              type="button"
              class="story-token"
              aria-current={current() === 'request' ? 'true' : undefined}
              aria-label={words()!.long.charAt(0).toUpperCase() + words()!.long.slice(1)}
              title="Go to where it stands"
              onClick={() => {
                stopSettling();
                goTo('request');
              }}
            >
              <RequestMark />
              <span class="story-token-word">
                {requestKind(known().url.includes('/merge_requests/') ? 'gitlab' : 'github')}
              </span>
              <span class="mono">{words()!.short.replace(/^(MR|PR) /, '')}</span>
            </button>
          )}
        </Show>
        <span class="grow" />
        <button
          type="button"
          class="btn tiny ghost detail-icon"
          classList={{ turning: loading() }}
          aria-label={`Read it again from ${hosts() || 'the tracker'}`}
          title={loading() ? 'Reading' : 'Read again'}
          disabled={loading()}
          onClick={again}
        >
          <svg {...drawn}>
            <path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3" />
          </svg>
        </button>
        <button
          type="button"
          class="btn tiny ghost story-close"
          ref={closeButton}
          aria-keyshortcuts="Escape"
          title="Close. Escape closes it too"
          onClick={() => previews.close()}
        >
          <svg {...drawn}>
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
          Close
          <kbd class="story-kbd">Esc</kbd>
        </button>
      </div>
      <div class="detail-scroll story-scroll" ref={scroll}>
        <div class="story-content" ref={content}>
          <div class="detail-top">
            <h2 class="detail-title">{title()}</h2>
            <From story={story} detail={issueDetail()} />
          </div>
          <Show
            when={story.taskId()}
            keyed
            fallback={
              <Body previews={previews} story={story} task={null} facts={null} said={null} work={null} steps={steps} />
            }
          >
            {(taskId) => <TaskSide previews={previews} story={story} taskId={taskId} readAt={readAt()} steps={steps} />}
          </Show>
        </div>
      </div>
    </aside>
  );
}

/** The line under the title: who asked, and who works on it where; for a request alone, the task it comes from. */
function From(props: { story: Story; detail: Detail | null }): JSX.Element {
  const task = () => {
    const id = props.story.taskId();
    return id ? state.tasks[id] : undefined;
  };
  const agent = () => {
    const known = task();
    return known ? (agentOf(known)?.name ?? known.info.agentId) : '';
  };
  return (
    <Show
      when={props.story.issue}
      fallback={
        <Show when={task()}>
          {(known) => (
            <p class="fine detail-from">
              From the task{' '}
              <a class="detail-link" href={taskHref(known().info.id)}>
                {known().info.title}
              </a>{' '}
              · {projectName(known().info.projectId)}
              <Show when={agent()}> · {agent()}</Show>
            </p>
          )}
        </Show>
      }
    >
      <p class="fine detail-from">
        {[
          props.detail?.author ? `${props.detail.author} asked` : '',
          // Where it is from, unless it is the project its task works in, which is said next.
          task() && props.story.from === projectName(task()!.info.projectId) ? '' : (props.story.from ?? ''),
          task()
            ? `you work on it with ${agent()} in ${projectName(task()!.info.projectId)}`
            : props.story.ended
              ? ''
              : 'nobody works on it yet',
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
    </Show>
  );
}

/** What the story reads of the task itself: the files its branch changes, and its own checks. */
function createWork(taskId: string) {
  const [files, setFiles] = createSignal<SpanFile[] | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const read = () =>
    gitFiles(taskId, 'branch')
      .then((found) => {
        setFiles(found.files);
        setProblem(null);
      })
      .catch((error) => setProblem(message(error)));
  onMount(() => {
    void read();
    if (!checksOf(taskId)) loadChecks(taskId).catch(() => {});
  });
  // A turn that ended may have changed the branch.
  createEffect(
    on(
      () => state.tasks[taskId]?.info.state,
      () => void read(),
      { defer: true },
    ),
  );
  return { files, problem, read };
}
type Work = ReturnType<typeof createWork>;

/** The story of an issue a task works on: what the task did, and what is known of its request. */
function TaskSide(props: {
  previews: Previews;
  story: Story;
  taskId: string;
  readAt: number;
  steps: Partial<Record<'issue' | 'request', HTMLElement>>;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const work = createWork(props.taskId);
  const task = () => state.tasks[props.taskId] ?? null;
  /** The task whose request is the story's: a request of the issue on another branch has none. */
  const own = () => (props.previews.request.opened()?.taskId === props.taskId ? props.taskId : null);
  createEffect(
    on(
      () => props.readAt,
      () => {
        void work.read();
        loadChecks(props.taskId).catch(() => {});
      },
      { defer: true },
    ),
  );
  return (
    <Show
      when={own()}
      keyed
      fallback={
        <Body
          previews={props.previews}
          story={props.story}
          task={task()}
          facts={null}
          said={null}
          work={work}
          steps={props.steps}
        />
      }
    >
      {(taskId) => (
        <WithFacts previews={props.previews} taskId={taskId} readAt={props.readAt}>
          {(facts, said) => (
            <Body
              previews={props.previews}
              story={props.story}
              task={task()}
              facts={facts}
              said={said}
              work={work}
              steps={props.steps}
            />
          )}
        </WithFacts>
      )}
    </Show>
  );
}

/** Reads what stands before the merge of a task's request while the story is open, and again on "Read again". */
function WithFacts(props: {
  previews: Previews;
  taskId: string;
  readAt: number;
  children: (facts: RequestFacts, said: Said) => JSX.Element;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each request
  const facts = createRequestFacts(props.taskId, () => props.previews.request.again(), { files: false });
  // eslint-disable-next-line solid/reactivity -- made anew for each request
  const said = createStanding(facts, props.taskId, () => props.previews.request.detail());
  createEffect(
    on(
      () => props.readAt,
      () => facts.again(),
      { defer: true },
    ),
  );
  // What the host says now and what the lists of Home and Issues knew differ: they are read again, so the
  // stage of the task, its card and its row say the same as the story.
  createEffect(
    on(
      () => facts.info()?.request,
      (now) => {
        const known = requests[props.taskId]?.request;
        if (!now || !known) return;
        const differ =
          now.state !== known.state ||
          now.draft !== known.draft ||
          now.mergeable !== known.mergeable ||
          now.review !== known.review ||
          now.checks.state !== known.checks.state;
        if (differ) void refreshRequests();
      },
      { defer: true },
    ),
  );
  return <>{props.children(facts, said)}</>;
}

/** What is said of a request's pipeline, review and the rest, read once for the box and the steps. */
function createStanding(facts: RequestFacts, taskId: string, detail: () => Detail | null) {
  const request = () => facts.info()?.request ?? null;
  const host = () => facts.info()?.host?.name ?? 'The host';
  const target = () => facts.info()?.defaults?.base ?? detail()?.base ?? 'main';
  const local = () => checksOf(taskId);
  const waiting = () => waitingOf(facts.pipeline());
  const next = (): Next | null => {
    const known = request();
    return known && facts.info()?.host ? nextStep(known, local(), Boolean(facts.info()?.ready), waiting()) : null;
  };
  const standing = (): Standing | null => {
    const known = request();
    if (known && facts.info()?.host) {
      const said = standingOf(known, local(), Boolean(facts.info()?.ready), host(), target(), waiting());
      if (next() !== 'ready') return said;
      // It merges from here: the box says what clears it, and leaves the merge to its button.
      const review =
        known.review === 'review_required'
          ? ` ${host()} still asks for a review: it may refuse the merge without one.`
          : '';
      return { ...said, hint: `${readyWords(facts.approval()?.by ?? [], known.checks, known.mergeable)}${review}` };
    }
    // A task is on its branch: what the tracker said of it as a whole, without saying that none is,
    // and while the host is still asked, that it is.
    const said = detail();
    if (!facts.info()) {
      return {
        tone: 'wait',
        chip: said ? (said.draft ? 'Draft' : said.state) : 'Open',
        title: 'Reading where it stands',
        hint: '',
      };
    }
    return said ? { ...standingOfDetail(said), hint: '' } : null;
  };
  return { request, host, target, local, waiting, next, standing, word: () => facts.info()?.host?.word ?? 'request' };
}
type Said = ReturnType<typeof createStanding>;

/** The box at the head of the story, and the three steps under it. */
function Body(props: {
  previews: Previews;
  story: Story;
  task: Task | null;
  facts: RequestFacts | null;
  said: Said | null;
  work: Work | null;
  steps: Partial<Record<'issue' | 'request', HTMLElement>>;
}): JSX.Element {
  const [folds, setFolds] = createSignal<Folds>({
    issueText: false,
    issueNotes: false,
    allFiles: false,
    requestText: false,
    requestNotes: false,
    jobs: false,
  });
  const fold = (name: keyof Folds, open?: boolean) => setFolds({ ...folds(), [name]: open ?? !folds()[name] });
  /** Unfolds a part of the request and brings it into view. */
  const show = (name: 'requestNotes' | 'jobs') => {
    fold(name, true);
    requestAnimationFrame(() =>
      document.getElementById(`story-${name}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
    );
  };
  const request = () => props.story.request();
  const hasRequest = () => request() !== null;
  const stepTone = {
    done: (): 'ok' | 'now' | 'no' => {
      if (!props.task) return 'no';
      return !hasRequest() && ['needs', 'turn'].includes(stageOfTask(props.task)) ? 'now' : 'ok';
    },
    stands: (): 'ok' | 'now' | 'no' | '' => {
      if (!hasRequest()) return 'no';
      const tone =
        props.said?.standing()?.tone ??
        (props.previews.request.detail() ? standingOfDetail(props.previews.request.detail()!).tone : 'wait');
      return tone === 'bad' ? 'now' : tone === 'ready' ? 'ok' : '';
    },
  };
  const number = (part: 'asked' | 'done' | 'stands') =>
    (props.story.issue ? { asked: 1, done: 2, stands: 3 } : { asked: 0, done: 1, stands: 2 })[part];

  return (
    <>
      <NowBox
        previews={props.previews}
        story={props.story}
        task={props.task}
        facts={props.facts}
        said={props.said}
        show={show}
      />
      <ol class="story-steps" aria-label="From the issue to the merge">
        <Show when={props.story.issue}>
          <li class="story-step" ref={(el) => (props.steps.issue = el)}>
            <span class="story-num ok" aria-hidden="true">
              {number('asked')}
            </span>
            <Asked previews={props.previews} story={props.story} task={props.task} folds={folds()} fold={fold} />
          </li>
        </Show>
        <li class="story-step">
          <span class={`story-num ${stepTone.done()}`} aria-hidden="true">
            {stepTone.done() === 'no' ? '' : number('done')}
          </span>
          <DoneSoFar story={props.story} task={props.task} work={props.work} folds={folds()} fold={fold} />
        </li>
        <li class="story-step" ref={(el) => (props.steps.request = el)}>
          <span class={`story-num ${stepTone.stands()}`} aria-hidden="true">
            {stepTone.stands() === 'no' ? '' : number('stands')}
          </span>
          <WhereItStands
            previews={props.previews}
            story={props.story}
            task={props.task}
            facts={props.facts}
            said={props.said}
            folds={folds()}
            fold={fold}
            show={show}
          />
        </li>
      </ol>
    </>
  );
}

/** A press that may start something that deploys: the first press arms it, the second does it. */
function createArmed() {
  const [armed, setArmed] = createSignal(false);
  let disarm: ReturnType<typeof setTimeout> | undefined;
  const arm = (yes: boolean) => {
    clearTimeout(disarm);
    setArmed(yes);
    // Not every browser gives a pressed button the keyboard, so leaving it is not always told: time is.
    if (yes) disarm = setTimeout(() => setArmed(false), ARMED_FOR);
  };
  onCleanup(() => clearTimeout(disarm));
  return { armed, arm };
}

/** The jobs that wait for a person, started or approved from here: a second press does it. */
function JobsButton(props: { facts: RequestFacts; said: Said; primary?: boolean; tiny?: boolean }): JSX.Element {
  const { armed, arm } = createArmed();
  return (
    <Show when={props.said.waiting()?.act ? props.said.waiting() : null}>
      {(waits) => (
        <button
          type="button"
          class="btn"
          classList={{ small: !props.tiny, tiny: props.tiny, primary: props.primary, armed: armed() }}
          disabled={Boolean(props.facts.busy())}
          title={waits().hint}
          aria-label={armed() ? `Press again: ${waits().label}` : waits().label}
          onClick={() => {
            if (!armed()) return arm(true);
            arm(false);
            void props.facts.startAll();
          }}
          onBlur={() => armed() && arm(false)}
        >
          {props.facts.busy() === 'start' ? 'Asking' : armed() ? 'Press again' : waits().label}
        </button>
      )}
    </Show>
  );
}

/** "Ask agent to fix": the agent is told what failed, or what reviewers asked for, and fixes it. */
function FixButton(props: {
  facts: RequestFacts;
  task: Task;
  what: 'checks' | 'comments';
  word: string;
  primary?: boolean;
}): JSX.Element {
  const canAsk = () => props.task.info.state === 'idle' || props.task.info.state === 'asleep';
  const agent = () => agentOf(props.task)?.name ?? 'The agent';
  return (
    <button
      type="button"
      class="btn small"
      classList={{ primary: props.primary }}
      disabled={Boolean(props.facts.busy()) || !canAsk()}
      title={
        canAsk()
          ? props.what === 'checks'
            ? 'Tell the agent which jobs failed and ask it to fix them and push'
            : 'Tell the agent what the reviewers asked for and ask it to make the changes'
          : `${agent()} is working. Ask when its turn ends.`
      }
      onClick={() => {
        const [taskId, ask] = [
          props.task.info.id,
          props.what === 'checks' ? null : fixPrompt(props.facts.comments(), props.word),
        ];
        void props.facts.act('fix', () => (ask === null ? askToFixChecks(taskId) : sendPrompt(taskId, ask)));
      }}
    >
      {props.facts.busy() === 'fix' ? 'Asking' : 'Ask agent to fix'}
    </button>
  );
}

/** What the agent asked or said last, in a line, for the box of a task without a request. */
function lastWords(task: Task): string {
  for (let i = task.feed.length - 1; i >= 0; i--) {
    const entry = task.feed[i]!;
    if (entry.kind === 'permission' && !entry.answered) return entry.title;
    if (entry.kind === 'agent') {
      const said = entry.text.replace(/\s+/g, ' ').trim();
      return said.length > 160 ? `${said.slice(0, 159)}…` : said;
    }
    if (entry.kind === 'user') break;
  }
  return task.info.state === 'running' ? `Last sign of life ${ago(task.lastAt)}.` : '';
}

/**
 * What waits now and who for, in a line of words, with the one next press and one second. For an
 * issue nobody works on, the press starts a task; for a request that can merge, it merges.
 */
function NowBox(props: {
  previews: Previews;
  story: Story;
  task: Task | null;
  facts: RequestFacts | null;
  said: Said | null;
  show: (name: 'requestNotes' | 'jobs') => void;
}): JSX.Element {
  const issueDetail = () => props.previews.issue.detail();
  const agent = () => (props.task ? (agentOf(props.task)?.name ?? 'The agent') : 'The agent');
  const standing = (): Standing | null => {
    if (props.said) return props.said.standing();
    const requestDetail = props.previews.request.detail();
    if (props.task) {
      // A request of the issue that no task here is on says less than where the task stands.
      return taskNow(stageOfTask(props.task), agent(), lastWords(props.task));
    }
    if (props.story.ended) return { tone: 'ready', chip: 'Merged', title: props.story.ended, hint: '' };
    if (requestDetail && !props.story.issue) return standingOfDetail(requestDetail);
    if (props.story.issue) {
      return freeNow(issueDetail()?.state ?? '', props.story.issue.key, Boolean(props.story.start?.moves));
    }
    return null;
  };
  const [squash, setSquash] = createSignal(true);
  const [remove, setRemove] = createSignal(true);
  const [archive, setArchive] = createSignal(true);

  return (
    <Show when={standing()}>
      {(now) => (
        <section class={`detail-status story-now ${now().tone}`} aria-label="Now">
          <div class="detail-status-top">
            <span class="story-now-word" aria-hidden="true">
              Now
            </span>
            <span class="detail-chip">{now().chip}</span>
            <h3 class="detail-status-title">{now().title}</h3>
          </div>
          <Show when={now().hint}>
            <p class="detail-status-hint">{now().hint}</p>
          </Show>
          <Switch>
            {/* An issue nobody works on: a task is started on it, where and with what the pickers say. */}
            <Match when={!props.task && props.story.start && !props.story.ended ? props.story.start : null}>
              {(start) => (
                <div class="story-acts">
                  <button
                    type="button"
                    class="btn small primary"
                    disabled={start().disabled()}
                    title="Start a task on it: the agent works on it on a branch of its own"
                    onClick={() => start().press()}
                  >
                    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                      <path d="M2.5 1.5l6 3.5-6 3.5z" fill="currentColor" />
                    </svg>
                    {start().starting() ? 'Starting' : 'Start a task'}
                  </button>
                  {start().pickers()}
                </div>
              )}
            </Match>
            {/* The task's own request: what clears what stands in its way, or the merge. */}
            <Match
              when={
                props.facts && props.said && props.task
                  ? { facts: props.facts, said: props.said, task: props.task }
                  : null
              }
            >
              {(known) => (
                <RequestActs
                  previews={props.previews}
                  facts={known().facts}
                  said={known().said}
                  task={known().task}
                  show={props.show}
                  squash={squash()}
                  remove={remove()}
                  archive={archive()}
                  setSquash={setSquash}
                  setRemove={setRemove}
                  setArchive={setArchive}
                />
              )}
            </Match>
            {/* A task without a request of its own: what its stage asks for, as on Home. */}
            <Match when={props.task}>{(task) => <TaskActs story={props.story} task={task()} />}</Match>
          </Switch>
          <Show when={props.facts?.problem()}>{(problem) => <ToolProblem said={problem()} />}</Show>
        </section>
      )}
    </Show>
  );
}

/** The presses of a task that has no request of its own: answer it, stop its turn, reply to it, open a request. */
function TaskActs(props: { story: Story; task: Task }): JSX.Element {
  const id = () => props.task.info.id;
  const stage = () => stageOfTask(props.task);
  return (
    <Switch>
      <Match when={stage() === 'needs'}>
        <div class="story-acts">
          <a
            class="btn small primary"
            href={taskHref(id())}
            title="Open the task, where the agent's question is answered"
          >
            Answer
          </a>
        </div>
      </Match>
      <Match when={stage() === 'running'}>
        <div class="story-acts">
          <button type="button" class="btn small" onClick={() => void cancelTurn(id())}>
            Stop this turn
          </button>
        </div>
      </Match>
      <Match when={stage() === 'turn'}>
        <div class="story-acts">
          <a class="btn small primary" href={taskHref(id())} title="Open the task and tell the agent what is next">
            Reply
          </a>
          <Show when={props.task.info.branch && !props.story.request()}>
            <a
              class="btn small"
              href={taskHref(id(), 'changes')}
              title="Open the task's Changes where its branch is pushed and its request is opened"
              onClick={() => {
                remember(`task:${id()}:request.create`, true);
                setWork(id(), { changes: 'request' });
              }}
            >
              Create {props.story.requestShort?.() ?? 'a request'}
            </a>
          </Show>
        </div>
      </Match>
    </Switch>
  );
}

/** The presses at the head of a task's request: the one next and a second, or the merge with its choices. */
function RequestActs(props: {
  previews: Previews;
  facts: RequestFacts;
  said: Said;
  task: Task;
  show: (name: 'requestNotes' | 'jobs') => void;
  squash: boolean;
  remove: boolean;
  archive: boolean;
  setSquash: (on: boolean) => void;
  setRemove: (on: boolean) => void;
  setArchive: (on: boolean) => void;
}): JSX.Element {
  const taskId = () => props.task.info.id;
  const busy = () => Boolean(props.facts.busy());
  const word = () => props.said.word();
  const host = () => props.said.host();
  const merge = () => {
    const [id, options, close] = [
      taskId(),
      { squash: props.squash, deleteBranch: props.remove, archive: props.archive },
      props.previews.close,
    ];
    void props.facts.act('merge', async () => {
      await mergeRequest(id, options);
      void refreshRequests();
      // An archived task is gone from every list, and its story with it.
      if (options.archive) close();
    });
  };
  /** Takes the request out of draft, or puts it back. */
  const ready = (yes: boolean) => {
    const id = taskId();
    void props.facts.act('ready', () => setRequestReady(id, yes));
  };
  const jobs = (
    <button type="button" class="btn small" onClick={() => props.show('jobs')}>
      See the jobs
    </button>
  );
  return (
    <Switch>
      <Match when={props.said.next() === 'draft'}>
        <div class="story-acts">
          <button
            type="button"
            class="btn small primary"
            disabled={busy()}
            title={`Take the ${word()} out of draft on ${host()}: reviewers are told it is ready`}
            onClick={() => ready(true)}
          >
            {props.facts.busy() === 'ready' ? 'Asking' : 'Mark as ready'}
          </button>
          <JobsButton facts={props.facts} said={props.said} />
        </div>
      </Match>
      <Match when={props.said.next() === 'failedHere'}>
        <div class="story-acts">
          <a class="btn small primary" href={taskHref(taskId(), 'checks')}>
            Open Checks
          </a>
        </div>
      </Match>
      <Match when={props.said.next() === 'conflicts'}>
        <div class="story-acts">
          <a
            class="btn small primary"
            href={taskHref(taskId(), 'changes')}
            title="Update the branch in the task's Changes"
          >
            Open Changes
          </a>
        </div>
      </Match>
      <Match when={props.said.next() === 'checksFailed'}>
        <div class="story-acts">
          <FixButton facts={props.facts} task={props.task} what="checks" word={word()} primary />
          {jobs}
        </div>
      </Match>
      <Match when={props.said.next() === 'changes'}>
        <div class="story-acts">
          <Show when={props.facts.comments().length > 0}>
            <FixButton facts={props.facts} task={props.task} what="comments" word={word()} primary />
          </Show>
          <button
            type="button"
            class="btn small"
            classList={{ primary: props.facts.comments().length === 0 }}
            onClick={() => props.show('requestNotes')}
          >
            Read them
          </button>
        </div>
      </Match>
      <Match when={props.said.next() === 'jobs'}>
        <div class="story-acts">
          <JobsButton facts={props.facts} said={props.said} primary />
          {jobs}
        </div>
      </Match>
      <Match when={props.said.next() === 'jobsElsewhere' ? props.said.waiting()?.url : null}>
        {(url) => (
          <div class="story-acts">
            <a
              class="btn small primary"
              href={url()}
              target="_blank"
              rel="noreferrer"
              title="Only the reviewers of the environment may approve it"
            >
              Open on {host()}
            </a>
          </div>
        )}
      </Match>
      <Match when={props.said.next() === 'manualUnread' || props.said.next() === 'pending'}>
        <div class="story-acts">{jobs}</div>
      </Match>
      <Match when={props.said.next() === 'ready'}>
        <div class="story-merge-how" role="group" aria-label="When it merges">
          <label>
            <input
              type="checkbox"
              checked={props.squash}
              onChange={(event) => props.setSquash(event.currentTarget.checked)}
            />
            Squash the commits
          </label>
          <label>
            <input
              type="checkbox"
              checked={props.remove}
              onChange={(event) => props.setRemove(event.currentTarget.checked)}
            />
            Delete the branch
          </label>
          <label>
            <input
              type="checkbox"
              checked={props.archive}
              onChange={(event) => props.setArchive(event.currentTarget.checked)}
            />
            Archive the task
          </label>
        </div>
        <div class="story-acts">
          <button type="button" class="btn small primary" disabled={busy()} onClick={merge}>
            {props.facts.busy() === 'merge' ? 'Merging' : `Merge into ${props.said.target()}`}
          </button>
          <button
            type="button"
            class="btn small ghost"
            disabled={busy()}
            title={`Put the ${word()} back into draft on ${host()}`}
            onClick={() => ready(false)}
          >
            {props.facts.busy() === 'ready' ? 'Asking' : 'Back to draft'}
          </button>
        </div>
      </Match>
    </Switch>
  );
}

/** The head of a step: what it is, a few words beside it, and what it leads to at its end. */
function StepHead(props: { title: string; children?: JSX.Element; end?: JSX.Element }): JSX.Element {
  return (
    <div class="story-part-head">
      <h3 class="story-caps">{props.title}</h3>
      {props.children}
      <span class="grow" />
      {props.end}
    </div>
  );
}

/** A box of what is not there yet, in quiet words. */
function Empty(props: { children: JSX.Element }): JSX.Element {
  return <p class="story-empty">{props.children}</p>;
}

/**
 * Step 1, what was asked: who asked and when, the issue with its state and labels, its description
 * folded to a few lines, how much of its "Done when" the task confirmed, and what was written under it.
 */
function Asked(props: {
  previews: Previews;
  story: Story;
  task: Task | null;
  folds: Folds;
  fold: (name: keyof Folds, open?: boolean) => void;
}): JSX.Element {
  const detail = () => props.previews.issue.detail();
  const projectId = () => props.story.issue!.projectId;
  const doneWhen = () => (props.task ? doneWhenOf(checksOf(props.task.info.id)) : null);
  let text: HTMLDivElement | undefined;
  /** Whether the description is longer than the few lines it is folded to. */
  const [long, setLong] = createSignal(false);
  const measure = () => {
    if (text && !props.folds.issueText) setLong(text.scrollHeight > text.clientHeight + 2);
  };
  // Pictures come in after the words: the description is measured again whenever its size changes.
  const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  createEffect(
    on(
      () => detail()?.body,
      () =>
        queueMicrotask(() => {
          watch?.disconnect();
          if (text) {
            watch?.observe(text);
            if (text.firstElementChild) watch?.observe(text.firstElementChild);
          }
          measure();
        }),
    ),
  );
  onCleanup(() => watch?.disconnect());
  return (
    <section class="story-part" aria-label="Asked">
      <StepHead
        title="Asked"
        end={
          <Show when={detail()}>
            {(known) => (
              <a class="btn tiny ghost detail-out" href={known().url} target="_blank" rel="noreferrer">
                Open in {trackerName[known().source]}
                <OutMark />
              </a>
            )}
          </Show>
        }
      >
        <Show when={detail()}>
          {(known) => (
            <span class="fine">
              {[known().author ? `by ${known().author}` : '', known().createdAt > 0 ? ago(known().createdAt) : '']
                .filter(Boolean)
                .join(' · ')}
            </span>
          )}
        </Show>
      </StepHead>
      <Show when={props.previews.issue.problem()}>
        <p class="banner danger story-flat" role="alert">
          <span class="grow">{props.previews.issue.problem()}</span>
        </p>
      </Show>
      <Show when={!detail() && props.previews.issue.loading()}>
        <p class="fine">Asking the tracker</p>
      </Show>
      <Show when={detail()}>
        {(known) => (
          <>
            <div class="story-chips">
              <span class="story-token flat">
                <HostMark host={props.story.issue!.host} />
                <span class="story-token-word">Issue</span>
                <span class="mono">{known().key}</span>
              </span>
              <span class="story-state">{known().state}</span>
              <For each={known().labels}>{(label) => <span class="tag">{label}</span>}</For>
              <Show when={known().assignees.length > 0}>
                <span class="fine">Assigned to {listed(known().assignees)}</span>
              </Show>
            </div>
            <section class="story-text-wrap" aria-label="Description">
              <Show when={known().body.trim() !== ''} fallback={<p class="soft">It has no description.</p>}>
                <div
                  class="story-text"
                  classList={{ folded: !props.folds.issueText, cut: !props.folds.issueText && long() }}
                  ref={text}
                >
                  <Markdown text={known().body} pictures={pictureFrom(projectId())} />
                </div>
              </Show>
            </section>
            <Show when={doneWhen()}>
              {(lines) => (
                <p class="story-done-when">
                  <span class="story-caps">Done when</span>
                  <span class="story-boxes" aria-hidden="true">
                    <For each={Array.from({ length: lines().total }, (_, at) => at < lines().done)}>
                      {(done) => <span class="story-box" classList={{ on: done }} />}
                    </For>
                  </span>
                  <span class="fine">
                    {lines().done} of {lines().total} confirmed in the task
                  </span>
                </p>
              )}
            </Show>
            <Show when={known().links.length > 0}>
              <ul class="detail-links story-links" aria-label="Attached">
                <For each={known().links}>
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
            <div class="story-buttons">
              <Show when={long() || props.folds.issueText}>
                <button
                  type="button"
                  class="btn tiny"
                  aria-expanded={props.folds.issueText}
                  onClick={() => props.fold('issueText')}
                >
                  {props.folds.issueText ? 'Show less' : 'Read it all'}
                </button>
              </Show>
              <button
                type="button"
                class="btn tiny"
                aria-expanded={props.folds.issueNotes}
                onClick={() => props.fold('issueNotes')}
              >
                Comments {known().notes.length}
              </button>
              <a class="btn tiny ghost" href={known().url} target="_blank" rel="noreferrer">
                Edit in {trackerName[known().source]}
              </a>
            </div>
            <Show when={props.folds.issueNotes}>
              <Notes detail={known()} projectId={projectId()} />
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}

/** One file the task's branch changes: its folder and name, how much changed, its change unfolded, and "Open". */
function StoryFile(props: { taskId: string; file: SpanFile }): JSX.Element {
  const [diff, setDiff] = createSignal(false);
  const parts = () => splitPath(props.file.path);
  const open = () => {
    go(taskHref(props.taskId, 'code'));
    setTimeout(() => openInEditor(props.taskId, props.file.path), 0);
  };
  return (
    <div class="story-file">
      <button
        type="button"
        class="story-file-path mono"
        aria-expanded={diff()}
        aria-label={`What changed in ${props.file.path}`}
        title={props.file.path}
        onClick={() => setDiff(!diff())}
      >
        <span class="story-file-folder">{parts().folder}</span>
        <span class="story-file-name">{parts().name}</span>
      </button>
      <Show when={props.file.kind !== 'modified'} fallback={<span />}>
        <span class="tag">{props.file.kind === 'added' ? 'new' : 'removed'}</span>
      </Show>
      <span class="fine mono story-file-count">
        <span class="plus">+{props.file.added}</span> <span class="minus">−{props.file.removed}</span>
      </span>
      <button
        type="button"
        class="btn tiny"
        aria-label={`Open ${parts().name} in the task`}
        title={`Open ${props.file.path} in the task's editor`}
        disabled={props.file.kind === 'deleted'}
        onClick={open}
      >
        Open
      </button>
      <Show when={diff()}>
        <div class="story-file-diff">
          <FileDiffOf taskId={props.taskId} path={props.file.path} />
        </div>
      </Show>
    </div>
  );
}

/**
 * Step 2, what was done so far: the task's agent and where it stands, the files its branch changes
 * with the first few to open, and its own checks in words. Before a task starts, a quiet placeholder.
 */
function DoneSoFar(props: {
  story: Story;
  task: Task | null;
  work: Work | null;
  folds: Folds;
  fold: (name: keyof Folds, open?: boolean) => void;
}): JSX.Element {
  return (
    <section class="story-part" aria-label="Done so far">
      <Show
        when={props.task && props.work ? { task: props.task, work: props.work } : null}
        fallback={
          <>
            <StepHead title="Done so far" />
            <Empty>
              {props.story.ended
                ? 'The task is finished, and archived.'
                : "Nothing yet. Once a task starts, its changes, its checks and the agent's turn show here."}
            </Empty>
          </>
        }
      >
        {(known) => {
          const task = () => known().task;
          const files = () => known().work.files();
          const sum = createMemo(() => changedSum(files() ?? []));
          const checks = () => checksHereWords(checksOf(task().info.id));
          const shown = () => (props.folds.allFiles ? (files() ?? []) : (files() ?? []).slice(0, FIRST_FILES));
          return (
            <>
              <StepHead
                title="Done so far"
                end={
                  <a
                    class="btn tiny"
                    href={taskHref(task().info.id)}
                    title="Open its task: the agent, the code, the changes"
                  >
                    Open task
                  </a>
                }
              >
                <Chip agentId={task().info.agentId} short={agentOf(task())?.short ?? '··'} flat />
                <span class="fine">
                  {agentOf(task())?.name ?? task().info.agentId} ·{' '}
                  <span class={`story-stage stage-${stageOfTask(task())}`}>{stageWord(stageOfTask(task()))}</span>
                </span>
              </StepHead>
              <Show when={known().work.problem()}>
                <p class="soft">{known().work.problem()}</p>
              </Show>
              <Show
                when={files()}
                fallback={
                  <Show when={!known().work.problem()}>
                    <p class="fine">Reading what its branch changes</p>
                  </Show>
                }
              >
                <p class="story-sum">
                  {sum().files === 0 ? (
                    'Its branch changes nothing yet'
                  ) : (
                    <>
                      {sum().files} {sum().files === 1 ? 'file' : 'files'} changed{' '}
                      <span class="mono story-file-count">
                        <span class="plus">+{sum().added}</span> <span class="minus">−{sum().removed}</span>
                      </span>
                    </>
                  )}
                  <Show when={checks()}>
                    <span class="fine"> · {checks()}</span>
                  </Show>
                </p>
                <div class="story-files" role="group" aria-label="Files it changes">
                  <For each={shown()}>{(file) => <StoryFile taskId={task().info.id} file={file} />}</For>
                </div>
                <Show when={(files()?.length ?? 0) > FIRST_FILES}>
                  <button
                    type="button"
                    class="btn tiny ghost story-all"
                    aria-expanded={props.folds.allFiles}
                    onClick={() => props.fold('allFiles')}
                  >
                    {props.folds.allFiles ? 'Show the first few' : `Show all ${files()!.length} files`}
                  </button>
                </Show>
              </Show>
              <Show when={canMove(task().info.id) || props.story.startOver}>
                <div class="story-buttons story-more">
                  <Show when={canMove(task().info.id)}>
                    <button
                      type="button"
                      class="btn tiny ghost"
                      title="Move its task to another project's folder: the backend's task that turned out to be the frontend's"
                      onClick={() => askToMove(task().info.id)}
                    >
                      Move…
                    </button>
                  </Show>
                  <Show when={props.story.startOver}>
                    {(startOver) => (
                      <button
                        type="button"
                        class="btn tiny ghost"
                        title="Let the task go of this issue, to start the issue from scratch"
                        onClick={() => startOver()()}
                      >
                        Start over…
                      </button>
                    )}
                  </Show>
                </div>
              </Show>
            </>
          );
        }}
      </Show>
    </section>
  );
}

/** Where a comment on a line is, in words: "src/a.ts, line 5". */
const placeOf = (comment: ReviewComment) =>
  comment.path ? `${comment.path}${comment.line ? `, line ${comment.line}` : ''}` : 'the request as a whole';

/** What reviewers wrote on lines of the change and nobody settled yet: each with its place, a reply, and the agent to fix it. */
function LineComments(props: { facts: RequestFacts; task: Task; host: string; word: string }): JSX.Element {
  const [replyTo, setReplyTo] = createSignal<string | null>(null);
  const [reply, setReply] = createSignal('');
  const canAsk = () => props.task.info.state === 'idle' || props.task.info.state === 'asleep';
  const agent = () => agentOf(props.task)?.name ?? 'the agent';
  const busy = () => Boolean(props.facts.busy());
  const openInCode = (comment: ReviewComment) => {
    go(taskHref(props.task.info.id, 'code'));
    setTimeout(() => openInEditor(props.task.info.id, comment.path!, comment.line ?? undefined), 0);
  };
  return (
    <Show when={props.facts.comments().length > 0}>
      <section class="detail-notes" aria-label="Comments on lines">
        <h3 class="detail-sub">{props.facts.comments().length} on lines of the change, not settled yet</h3>
        <For each={props.facts.comments()}>
          {(comment) => (
            <article class="detail-note">
              <p class="detail-note-head">
                <span class="who">{comment.author || 'Somebody'}</span>
                <span class="tag mono">{placeOf(comment)}</span>
              </p>
              <Markdown text={comment.body} />
              <div class="story-buttons">
                <Show when={comment.path}>
                  <button type="button" class="btn tiny ghost" onClick={() => openInCode(comment)}>
                    Open in code
                  </button>
                </Show>
                <button
                  type="button"
                  class="btn tiny"
                  disabled={busy() || !canAsk()}
                  title={canAsk() ? undefined : `${agent()} is working. Ask when its turn ends.`}
                  onClick={() => {
                    const [id, ask] = [props.task.info.id, fixPrompt([comment], props.word)];
                    void props.facts.act('fix', () => sendPrompt(id, ask));
                  }}
                >
                  Ask {agent()} to fix it
                </button>
                <button
                  type="button"
                  class="btn tiny ghost"
                  aria-expanded={replyTo() === comment.id}
                  onClick={() => setReplyTo(replyTo() === comment.id ? null : comment.id)}
                >
                  Reply
                </button>
              </div>
              <Show when={replyTo() === comment.id}>
                <textarea
                  class="git-message"
                  rows="2"
                  aria-label={`Reply to ${comment.author} about ${placeOf(comment)}`}
                  value={reply()}
                  onInput={(event) => setReply(event.currentTarget.value)}
                />
                <div class="story-buttons">
                  <button
                    type="button"
                    class="btn tiny"
                    disabled={busy() || reply().trim() === ''}
                    onClick={() => {
                      const [id, said] = [props.task.info.id, reply()];
                      void props.facts.act('reply', async () => {
                        await replyToComment(id, comment.id, said);
                        setReply('');
                        setReplyTo(null);
                      });
                    }}
                  >
                    {props.facts.busy() === 'reply' ? 'Sending' : `Send the reply on ${props.host}`}
                  </button>
                </div>
              </Show>
            </article>
          )}
        </For>
      </section>
    </Show>
  );
}

/**
 * Step 3, where the request stands: which request and its branch, a row for each thing between it
 * and its merge with the press that clears it, and folded under them its description, what was
 * written under it and its jobs.
 */
function WhereItStands(props: {
  previews: Previews;
  story: Story;
  task: Task | null;
  facts: RequestFacts | null;
  said: Said | null;
  folds: Folds;
  fold: (name: keyof Folds, open?: boolean) => void;
  show: (name: 'requestNotes' | 'jobs') => void;
}): JSX.Element {
  const detail = () => props.previews.request.detail();
  const request = (): StoryRequest | null => props.story.request();
  return (
    <section class="story-part" aria-label="Where it stands">
      <Show
        when={request()}
        fallback={
          <>
            <StepHead title="Where it stands" />
            <Empty>
              {props.story.ended ?? "No request yet. It is opened from the task's Changes once the work is pushed."}
            </Empty>
          </>
        }
      >
        {(known) => {
          const words = () => requestWords(known());
          const host = () => (known().url.includes('/merge_requests/') ? 'GitLab' : 'GitHub');
          return (
            <>
              <StepHead
                title="Where it stands"
                end={
                  <a
                    class="btn tiny ghost detail-out"
                    href={detail()?.url ?? known().url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open in {host()}
                    <OutMark />
                  </a>
                }
              >
                <Show when={(detail()?.updatedAt ?? 0) > 0}>
                  <span class="fine">changed {ago(detail()!.updatedAt)}</span>
                </Show>
              </StepHead>
              <div class="story-chips">
                <span class="story-token flat">
                  <RequestMark />
                  <span class="story-token-word">{requestKind(host() === 'GitLab' ? 'gitlab' : 'github')}</span>
                  <span class="mono">{words().short.replace(/^(MR|PR) /, '')}</span>
                </span>
                <Show when={detail()?.branch}>
                  <span class="fine mono story-branch" title={`${detail()!.branch} → ${detail()!.base}`}>
                    {detail()!.branch} → {detail()!.base}
                  </span>
                </Show>
              </div>
              {/* Its own title, where the title of the panel is the issue's. */}
              <Show when={props.story.issue && (detail()?.title || known().title)}>
                <p class="story-request-title">{detail()?.title || known().title}</p>
              </Show>
              <Show when={props.previews.request.problem()}>
                <p class="banner danger story-flat" role="alert">
                  <span class="grow">{props.previews.request.problem()}</span>
                </p>
              </Show>
              <Show when={!detail() && props.previews.request.loading()}>
                <p class="fine">Asking {host()}</p>
              </Show>
              <Show
                when={
                  props.facts && props.said && props.task
                    ? { facts: props.facts, said: props.said, task: props.task }
                    : null
                }
                fallback={
                  <Show when={detail()}>
                    {(known2) => (
                      <p class="fine story-said">
                        {standingOfDetail(known2()).title}. {standingOfDetail(known2()).hint}
                      </p>
                    )}
                  </Show>
                }
              >
                {(own) => (
                  <Gates facts={own().facts} said={own().said} task={own().task} detail={detail()} show={props.show} />
                )}
              </Show>
              <Show when={detail()}>
                {(known2) => (
                  <>
                    <div class="story-buttons">
                      <button
                        type="button"
                        class="btn tiny"
                        aria-expanded={props.folds.requestText}
                        onClick={() => props.fold('requestText')}
                      >
                        Description
                      </button>
                      <button
                        type="button"
                        class="btn tiny"
                        aria-expanded={props.folds.requestNotes}
                        onClick={() => props.fold('requestNotes')}
                      >
                        Comments {known2().notes.length + (props.facts?.comments().length ?? 0)}
                      </button>
                      <Show when={props.facts}>
                        <button
                          type="button"
                          class="btn tiny"
                          aria-expanded={props.folds.jobs}
                          onClick={() => props.fold('jobs')}
                        >
                          Jobs
                        </button>
                      </Show>
                    </div>
                    <Show when={props.folds.requestText}>
                      <div class="story-fold">
                        <Overview
                          detail={known2()}
                          projectId={known().projectId}
                          textLabel="Description of the request"
                        />
                      </div>
                    </Show>
                    <Show when={props.folds.requestNotes}>
                      <div class="story-fold" id="story-requestNotes">
                        <Notes detail={known2()} projectId={known().projectId} label="Comments on the request" />
                        <Show when={props.facts && props.task ? { facts: props.facts, task: props.task } : null}>
                          {(own) => (
                            <LineComments
                              facts={own().facts}
                              task={own().task}
                              host={host()}
                              word={props.said?.word() ?? 'request'}
                            />
                          )}
                        </Show>
                      </div>
                    </Show>
                    <Show when={props.folds.jobs && props.task}>
                      <div class="story-fold" id="story-jobs">
                        <Checks taskId={props.task!.info.id} />
                      </div>
                    </Show>
                  </>
                )}
              </Show>
            </>
          );
        }}
      </Show>
    </section>
  );
}

/** A row for each thing between a task's request and its merge, with the press that clears it from here. */
function Gates(props: {
  facts: RequestFacts;
  said: Said;
  task: Task;
  detail: Detail | null;
  show: (name: 'requestNotes' | 'jobs') => void;
}): JSX.Element {
  const taskId = () => props.task.info.id;
  const busy = () => Boolean(props.facts.busy());
  const gates = () => {
    const known = props.said.request();
    return known ? gateOf(known, props.said.host()) : [];
  };
  const gate = (title: string) => gates().find((one) => one.title === title);
  /** Approves the request in the user's name, or takes the approval back. */
  const approve = (yes: boolean) => {
    const id = taskId();
    void props.facts.act('approve', () => approveRequest(id, yes));
  };
  const local = () => props.said.local();
  const hereState = (): GateFacts['state'] =>
    (local()?.failed ?? 0) > 0 ? 'bad' : (local()?.running ?? 0) > 0 ? 'wait' : 'good';
  const reviewNote = (review: GateFacts) => {
    const known = props.said.request()!;
    const reviewers = props.detail?.reviewers ?? [];
    const parts = [
      known.review === 'review_required' && reviewers.length > 0 ? `Waiting for ${listed(reviewers)}` : review.note,
      props.facts.approval()?.by.length ? `approved by ${listed(props.facts.approval()!.by)}` : '',
      props.facts.comments().length > 0 ? `${props.facts.comments().length} open on lines` : '',
    ];
    return parts.filter(Boolean).join(' · ');
  };
  return (
    <Show when={props.said.request()?.state === 'open' ? props.said.request() : null}>
      {(open) => (
        <div class="detail-gates story-gates" role="group" aria-label="Before it can merge">
          <Show when={open().draft}>
            <Gate state="bad" title="Draft" note="Mark it as ready, above" />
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
              <a class="btn tiny" href={taskHref(taskId(), 'checks')}>
                Open
              </a>
            </Gate>
          </Show>
          <Show when={gate('Checks')}>
            {(checks) => (
              <>
                <Gate
                  {...checksLine(checks(), props.said.waiting(), props.facts.started(), props.facts.pipeline())}
                  title="Pipeline"
                >
                  {/* The jobs that wait for a person are started from the box above when that is what waits. */}
                  <Show when={props.said.waiting()?.act && !['draft', 'jobs'].includes(props.said.next() ?? '')}>
                    <JobsButton facts={props.facts} said={props.said} tiny />
                  </Show>
                  <Show when={checks().state !== 'good' || props.said.waiting()}>
                    <button type="button" class="btn tiny" onClick={() => props.show('jobs')}>
                      See the jobs
                    </button>
                  </Show>
                </Gate>
                <Show when={props.facts.started()}>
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
              <Gate {...review()} note={reviewNote(review())}>
                <Show when={props.facts.comments().length > 0}>
                  <button type="button" class="btn tiny" onClick={() => props.show('requestNotes')}>
                    Read them
                  </button>
                </Show>
                <Show
                  when={
                    open().review === 'changes_requested' &&
                    props.facts.comments().length > 0 &&
                    props.said.next() !== 'changes'
                  }
                >
                  <FixButton facts={props.facts} task={props.task} what="comments" word={props.said.word()} />
                </Show>
                {/* A draft is not for review yet: it is approved once it is ready. */}
                <Show when={!open().draft && props.facts.approval()?.canApprove}>
                  <button
                    type="button"
                    class="btn tiny"
                    disabled={busy()}
                    title={`Approve the ${props.said.word()} on ${props.said.host()} in your name`}
                    onClick={() => approve(true)}
                  >
                    {props.facts.busy() === 'approve' ? 'Approving' : 'Approve'}
                  </button>
                </Show>
                <Show when={props.facts.approval()?.canTakeBack}>
                  <button
                    type="button"
                    class="btn tiny ghost"
                    disabled={busy()}
                    title={`Take back your approval on ${props.said.host()}`}
                    onClick={() => approve(false)}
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
  );
}
