import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type Accessor,
  type JSX,
} from 'solid-js';
import { go, taskHref } from '../app/router';
import { core } from '../core/client';
import { createKept, remember } from '../core/kept';
import { FROM_PAGE, frameLabel, sourcePath, TO_PAGE } from '../core/preview';
import { addShown } from '../core/previewState';
import {
  baseLine,
  fetchedLine,
  movedLine,
  openLabel,
  pageWithoutScripts,
  placeOf,
  readSeo,
  readSeoKept,
  robotName,
  SEO_ROBOTS,
  seoBadge,
  seoChoice,
  seoChosen,
  seoFine,
  seoFixPrompt,
  seoForAgent,
  seoGravest,
  seoGroups,
  seoHeadline,
  seoJump,
  seoNumbered,
  seoPageMarks,
  seoReadLine,
  seoSnippet,
  shareLine,
  taskFromSeo,
  withoutForAgent,
  withoutHeadline,
  type SeoFinding,
  type SeoKept,
  type SeoPlace,
  type SeoResult,
  type Standing,
} from '../core/seo';
import { createPageTalk } from '../core/standing';
import { sendPrompt } from '../core/store';
import { openInEditor } from '../core/work';
import { clock } from './bits';
import { KeepSeo, KeepWithout } from './KeepTrue';
import { Marked, SETTLE, TASK_DRAFT } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How long a page is given to come to rest before it is taken as it is: the task's own, and the base's. */
const REST = 4000;
const BASE_REST = 6000;
/** How long the page of the base may take to begin loading in its frame. */
const BASE_START = 8000;

/** The frame whose page is checked, as the Preview knows it. */
export type SeoFrame = {
  width: number;
  /** The window of the page. `null` before the frame is drawn. */
  window: Window | null;
  /** The page's script has spoken, so the page can be asked how it stands. */
  ready: boolean;
  /** The page loaded and its script does not answer: it is checked as the server sends it. */
  silent: boolean;
  /** Goes up with each page that loads in the frame. */
  loads: number;
  /** The page the frame is on. `null` until that is known. */
  path: string | null;
};

/** A frame on show, whose page is told which findings to put on its elements. */
export type SeoMarkFrame = {
  width: number;
  window: Window | null;
  /** The page's script has spoken. */
  ready: boolean;
  /** Goes up with each page that loads in the frame. */
  loads: number;
};

export type Seo = ReturnType<typeof createSeo>;

/**
 * The SEO check of the page a task's Preview shows: what a search robot finds
 * wrong with it, and what a robot that runs no scripts does not get of it.
 *
 * The core does the reading and the judging (see `seo` there). This asks the
 * page in the frame how it stands, hands that to the core with the page's
 * address, and keeps the answer. It runs whenever the page in the frame
 * changes, so the number on the button is that of the page on show. The same
 * page of the base is asked for only while the list is open: it is shown in a
 * frame of its own that nobody sees, which is one more page to load.
 */
export function createSeo(options: {
  taskId: string;
  /** The address the frames are served from: the relay of the task. `null` while there is none. */
  origin: Accessor<string | null>;
  frame: Accessor<SeoFrame | null>;
  /** Every frame on show: the numbers of the findings are put on their elements in each. */
  frames: Accessor<SeoMarkFrame[]>;
  /** The name this window knows this computer by, which the frames use too. */
  host: string;
}) {
  const { taskId } = options;
  const [open, setOpen] = createKept(`task:${taskId}:seo.open`, false);
  const [mode, setMode] = createKept<'shown' | 'without'>(`task:${taskId}:seo.mode`, 'shown');
  const [robot, setRobot] = createKept<string>(`task:${taskId}:seo.robot`, 'browser');
  const [result, setResult] = createKept<SeoResult | null>(`task:${taskId}:seo.result`, null);
  /** The width of the frame the result was read from. */
  const [readOn, setReadOn] = createKept<number | null>(`task:${taskId}:seo.width`, null);
  const [kept, setKept] = createKept<SeoKept | null>(`task:${taskId}:seo.kept`, null);
  /** When the result was read. */
  const [checkedAt, setCheckedAt] = createKept<number | null>(`task:${taskId}:seo.at`, null);
  /** Whether each finding's number is put on the element it is about, in the frames. */
  const [marking, setMarking] = createKept(`task:${taskId}:seo.marking`, false);
  /** The finding picked, on the page or in the list, as `seoChoice` names it. */
  const [choice, setChoice] = createSignal<string | null>(null);
  const [checking, setChecking] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  /** Why the page was not read as it stands, when it could have been. */
  const [note, setNote] = createSignal<string | null>(null);
  /** The page of the base that is shown to be asked how it stands. Its frame is there only while there is one. */
  const [baseUrl, setBaseUrl] = createSignal<string | null>(null);
  let baseFrame: HTMLIFrameElement | undefined;
  let gone = false;
  /** A moment, for what was just asked of the screen to be on it. */
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  // ----- talking to the pages -----

  const talk = createPageTalk();
  const { heard, standingOf } = talk;

  /** Loads the same page of the base in a frame nobody sees, and asks it how it stands. */
  const baseStanding = async (port: number, path: string): Promise<Standing | null> => {
    const origin = `http://${options.host}:${port}`;
    // A frame of its own for each look. One that stood on the same address, or on one that differs
    // only after "#", would load nothing anew, and the page would never say that it began.
    setBaseUrl(null);
    await tick();
    setBaseUrl(origin + path);
    const page = baseFrame?.contentWindow;
    if (!page) return null;
    // The page's script says so as soon as it runs, before the page has loaded. The frame was made
    // in this very moment, so nothing of it can have been said yet.
    if (!(await heard(page, origin, 'ready', undefined, BASE_START))) return null;
    return standingOf(page, origin, BASE_REST);
  };

  // ----- the check -----

  const loadKept = async () => {
    try {
      setKept(readSeoKept(await core.request('seo.get', { taskId })));
    } catch {
      // An older core that checks no pages: the button then says so when pressed.
    }
  };

  let run = 0;
  const check = async () => {
    const [frame, origin] = [options.frame(), options.origin()];
    if (!frame || !origin || frame.path === null || gone) return;
    const mine = ++run;
    const withBase = open();
    setChecking(true);
    try {
      const standing = frame.ready && frame.window ? await standingOf(frame.window, origin, REST) : null;
      if (mine !== run || gone) return;
      const shown = standing?.html ? standing : null;
      const path = shown?.path ?? frame.path;
      let base: Standing | null = null;
      if (withBase && shown) {
        const way = await core.request<{ port: number | null; page?: boolean }>('seo.base', {
          taskId,
          origin: location.origin,
          path,
        });
        if (mine !== run || gone) return;
        if (way.port !== null && way.page) base = await baseStanding(way.port, path);
        // No base any more: its frame goes, and the page in it with it.
        else if (way.port === null) setBaseUrl(null);
        if (mine !== run || gone) return;
      }
      const answer = await core.request('seo.check', {
        taskId,
        path,
        robot: robot(),
        shown: shown ? { html: shown.html, places: shown.places } : null,
        base: base?.html ? { html: base.html } : null,
        compare: withBase,
      });
      if (mine !== run || gone) return;
      setResult(readSeo(answer));
      setReadOn(frame.width);
      setCheckedAt(Date.now());
      setProblem(null);
      setNote(
        standing && standing.html === null && standing.why === 'long'
          ? 'The page is longer than is handed over as text, so it was read as the server sends it.'
          : null,
      );
      void loadKept();
    } catch (error) {
      if (mine !== run || gone) return;
      setProblem(said(error));
    } finally {
      if (mine === run) setChecking(false);
    }
  };

  let soon: ReturnType<typeof setTimeout> | undefined;
  const checkSoon = (delay: number) => {
    clearTimeout(soon);
    soon = setTimeout(() => void check(), delay);
  };

  // Whatever page stands in the frame is checked: a new page, the same one loaded anew, another width.
  // A page that has not yet said whether its script is there is waited for: it says so within a moment.
  createEffect(
    on(
      () => {
        const frame = options.frame();
        if (!frame || !options.origin() || frame.path === null || !(frame.ready || frame.silent)) return '';
        return `${frame.width} ${frame.ready} ${frame.loads} ${frame.path}`;
      },
      (page) => {
        if (page) checkSoon(400);
        else clearTimeout(soon);
      },
    ),
  );
  // Asked as another reader, or with the list now open (and so with the base): checked again at once.
  createEffect(on([robot, open], () => checkSoon(0), { defer: true }));

  onMount(() => {
    window.addEventListener('message', talk.onMessage);
    window.addEventListener('message', onPicked);
    void loadKept();
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') {
        void loadKept();
        checkSoon(400);
      }
      if (event.data?.taskId !== taskId) return;
      // A page that patches itself when the code changes loads nothing anew, and is checked all the same.
      if (event.event === 'files.changed' || event.event === 'review.changed') checkSoon(SETTLE + 500);
    });
    onCleanup(() => {
      gone = true;
      stop();
      clearTimeout(soon);
      window.removeEventListener('message', talk.onMessage);
      window.removeEventListener('message', onPicked);
      talk.forget();
    });
  });

  /** What was found on the page the frame is on now. `null` while that page was not checked yet. */
  const current = () => {
    const [found, frame] = [result(), options.frame()];
    return found && frame && found.path === frame.path ? found : null;
  };

  // ----- the findings on the page -----

  const numbered = createMemo(() => {
    const found = current();
    return found ? seoNumbered(found) : [];
  });
  /** The number of the finding picked, in the list as it stands. `null` when none is, or it is gone. */
  const chosen = createMemo(() => seoChosen(numbered(), choice()));
  /** Picks a finding by its number, or none. */
  const choose = (n: number | null) => setChoice(n === null ? null : seoChoice(numbered(), n));
  /** Whether the numbers stand on the page: asked for, with the list open on the findings that are numbered. */
  const marked = () => marking() && open() && mode() === 'shown' && current() !== null;
  const pageMarks = createMemo(() => seoPageMarks(current()));
  // Every page that loads in a frame is told anew which findings to show and which is picked.
  createEffect(
    on(
      () => {
        const frames = options.frames().filter((frame) => frame.ready);
        return [
          frames.map((frame) => `${frame.width}:${frame.loads}`).join(' '),
          pageMarks(),
          marked(),
          chosen(),
          options.origin(),
        ];
      },
      () => {
        const origin = options.origin();
        if (!origin) return;
        const message = { source: TO_PAGE, type: 'seo', marks: pageMarks(), show: marked(), chosen: chosen() };
        for (const frame of options.frames().filter((one) => one.ready)) frame.window?.postMessage(message, origin);
      },
    ),
  );
  /** A number pressed on the page of a frame picks its finding in the list. */
  const onPicked = (event: MessageEvent) => {
    const data = event.data as { source?: string; type?: string; n?: unknown } | null;
    if (!data || data.source !== FROM_PAGE || data.type !== 'seo-picked' || event.origin !== options.origin()) return;
    if (!options.frames().some((frame) => frame.window === event.source)) return;
    if (typeof data.n !== 'number' || !marked()) return;
    choose(data.n);
  };

  /** Keeps a choice for the project's pages, and checks again with it. */
  const keep = async (change: { base?: string; site?: string; outside?: boolean }) => {
    try {
      await core.request('seo.set', { taskId, ...change });
      setProblem(null);
      await loadKept();
      checkSoon(0);
    } catch (error) {
      setProblem(said(error));
    }
  };
  const forget = async () => {
    try {
      await core.request('seo.forget', { taskId });
      await loadKept();
      checkSoon(0);
    } catch (error) {
      setProblem(said(error));
    }
  };

  /**
   * The frame the page of the base is shown in, to be asked how it stands. Nobody looks at it: it
   * stands off screen, as wide as the frame that is checked, so its page is laid out the same.
   */
  const BaseFrame = (): JSX.Element => (
    <Show when={baseUrl()} keyed>
      {(url) => (
        <iframe
          ref={baseFrame}
          class="seo-base-frame"
          title="The same page of the base, to compare with"
          aria-hidden="true"
          tabindex="-1"
          // It may run its scripts, as the page beside it does, and nothing more: no window of its own, no question to the user.
          sandbox="allow-scripts allow-same-origin allow-forms"
          src={url}
          style={{ width: `${options.frame()?.width ?? 1024}px` }}
        />
      )}
    </Show>
  );

  return {
    open,
    setOpen,
    mode,
    setMode,
    robot,
    setRobot,
    result: current,
    readOn,
    checkedAt,
    kept,
    checking,
    problem,
    note,
    check: () => checkSoon(0),
    keep,
    forget,
    marking,
    setMarking,
    chosen,
    choose,
    BaseFrame,
  };
}

/** Opens a place in the editor of the task, at its line. */
function openPlace(taskId: string, cwd: string, place: SeoPlace) {
  const path = sourcePath(place.file, cwd);
  go(taskHref(taskId, 'code'));
  setTimeout(() => openInEditor(taskId, path, place.line ?? undefined, place.column ?? undefined), 0);
}

/** One place as a button that opens it, or in plain words when it is outside the task's folder. */
function OpenPlace(props: { place: SeoPlace; taskId: string; cwd: string }): JSX.Element {
  const known = () => placeOf(props.place, props.cwd);
  return (
    <Show when={known().opens} fallback={<span class="mono seo-far">{known().label}</span>}>
      <button
        type="button"
        class="btn tiny seo-open"
        title={`Opens ${known().label} in the editor`}
        onClick={() => openPlace(props.taskId, props.cwd, props.place)}
      >
        Open <span class="mono">{openLabel(props.place, props.cwd)}</span>
      </button>
    </Show>
  );
}

/**
 * The way from a finding into the code: the place it was written, the places its text stands in
 * when there are several, or words that say no file is known. Nothing is picked among several.
 */
function Jump(props: { finding: SeoFinding; taskId: string; cwd: string }): JSX.Element {
  const jump = () => seoJump(props.finding);
  const one = () => {
    const known = jump();
    return known.kind === 'one' ? known : null;
  };
  const several = () => {
    const known = jump();
    return known.kind === 'several' ? known : null;
  };
  const none = () => {
    const known = jump();
    return known.kind === 'none' ? known : null;
  };
  return (
    <span class="seo-jump">
      <Show when={one()}>
        {(known) => (
          <>
            <Show when={known().nearby}>
              <span class="fine">Around it:</span>
            </Show>
            <OpenPlace place={known().place} taskId={props.taskId} cwd={props.cwd} />
          </>
        )}
      </Show>
      <Show when={several()}>
        {(known) => (
          <>
            <span class="fine">{known().said}:</span>
            <For each={known().places}>
              {(place) => <OpenPlace place={place} taskId={props.taskId} cwd={props.cwd} />}
            </For>
            <Show when={known().more > 0}>
              <span class="fine">and {known().more} more</span>
            </Show>
          </>
        )}
      </Show>
      <Show when={none()}>
        {(known) => <span class="fine">No file is known{known().said ? `: ${known().said}` : ''}</span>}
      </Show>
    </span>
  );
}

/** Asking the agent to fix findings: who it is, whether it can be asked now, and the asking. */
type AskFix = {
  agent: string;
  can: boolean;
  /** Whether what `key` names was just asked about: said on its button for a moment. */
  asked: (key: string) => boolean;
  fix: (findings: SeoFinding[], key: string) => void;
};

const keyOf = (finding: SeoFinding) => `${finding.kind} ${finding.subject}`;

/** Putting the findings' numbers on the page: whether they are there, which one is picked, and the picking. */
type OnPage = { shown: boolean; chosen: number | null; choose: (n: number | null) => void };

/** One finding: its number in the list, what is wrong, on which tag, where it was written, and its buttons. */
function FindingCard(props: {
  finding: SeoFinding;
  /** Its number in the list, as the search result marks it. `null` where nothing marks it. */
  number: number | null;
  taskId: string;
  cwd: string;
  ask: AskFix | null;
  onPage: OnPage;
}): JSX.Element {
  const error = () => props.finding.level === 'error';
  const chosen = () => props.number !== null && props.onPage.chosen === props.number;
  return (
    <li
      class="seo-card"
      classList={{ error: error(), chosen: chosen() }}
      data-n={props.number ?? undefined}
      aria-current={chosen() ? 'true' : undefined}
    >
      <span class="seo-mark" aria-hidden="true">
        {props.number ?? ''}
      </span>
      <span class="seo-level">{error() ? 'Error' : 'Warning'}</span>
      <span class="seo-card-said">
        <Marked text={props.finding.text} />
      </span>
      <Show when={props.finding.element}>
        <code class="mono seo-card-tag">{props.finding.element}</code>
      </Show>
      <div class="seo-card-foot">
        <Jump finding={props.finding} taskId={props.taskId} cwd={props.cwd} />
        <Show when={props.onPage.shown && props.number !== null}>
          <button
            type="button"
            class="btn tiny ghost seo-on-page"
            aria-pressed={chosen()}
            title={
              props.finding.selector
                ? 'Outlines the element this finding is about in every frame, and brings it into sight'
                : 'Picks the number of this finding in the corner of every frame: there is no element on the page to outline for it'
            }
            onClick={() => props.onPage.choose(chosen() ? null : props.number)}
          >
            Show on the page
          </button>
        </Show>
        <Show when={props.ask}>
          {(ask) => (
            <button
              type="button"
              class="btn tiny ghost seo-fix"
              disabled={!ask().can}
              title={
                ask().can
                  ? `Sends this finding to ${ask().agent} with its tag and file, and asks for a fix`
                  : `${ask().agent} is working. Ask when its turn ends.`
              }
              onClick={() => ask().fix([props.finding], keyOf(props.finding))}
            >
              {ask().asked(keyOf(props.finding)) ? 'Asked' : 'Ask agent to fix'}
            </button>
          )}
        </Show>
      </div>
    </li>
  );
}

function FindingCards(props: {
  list: SeoFinding[];
  label: string;
  numberOf: (finding: SeoFinding) => number | null;
  taskId: string;
  cwd: string;
  ask: AskFix | null;
  onPage: OnPage;
}): JSX.Element {
  return (
    <ul class="seo-cards" aria-label={props.label}>
      <For each={props.list}>
        {(finding) => (
          <FindingCard
            finding={finding}
            number={props.numberOf(finding)}
            taskId={props.taskId}
            cwd={props.cwd}
            ask={props.ask}
            onPage={props.onPage}
          />
        )}
      </For>
    </ul>
  );
}

/** The numbers of the findings a line of a search result is about. */
function Pins(props: { marks: number[]; numbered: SeoFinding[] }): JSX.Element {
  return (
    <For each={props.marks}>
      {(number) => (
        <span class="seo-pin" classList={{ error: props.numbered[number - 1]?.level === 'error' }}>
          <span class="sr-only">finding </span>
          {number}
        </span>
      )}
    </For>
  );
}

/**
 * How the page stands in a list of search results: where it is, its title and its description,
 * cut where results cut them, each with the numbers of the findings about it.
 */
function SearchResult(props: { result: SeoResult; host: string }): JSX.Element {
  const snippet = () => seoSnippet(props.result, props.host);
  const numbered = () => seoNumbered(props.result);
  return (
    <figure class="seo-result">
      <figcaption>How a search result shows it</figcaption>
      <span class="seo-result-at">{snippet().crumbs}</span>
      <span class="seo-result-title" classList={{ none: snippet().title === null }}>
        {snippet().title ?? 'No title: a search engine makes one up from the page.'}
        <Pins marks={snippet().titleMarks} numbered={numbered()} />
      </span>
      <span class="seo-result-said" classList={{ none: snippet().description === null }}>
        {snippet().description ?? 'No description: a search engine shows a piece of the page it picks.'}
        <Pins marks={snippet().descriptionMarks} numbered={numbered()} />
      </span>
    </figure>
  );
}

/**
 * The SEO of the page on show, in the panel the SEO button opens under the frames: on the left
 * where the page stands, with the buttons for all of it and the page as a search result shows it;
 * on the right every finding, numbered, each with the way to where it was written. Under
 * "Without JavaScript", the page as the server sends it beside what is missing from it.
 */
export function SeoPanel(props: {
  seo: Seo;
  taskId: string;
  /** The folder the task works in, to tell a file of it from one outside. */
  cwd: string;
  /** The address the frames are served from, to find the styles and pictures of the page as sent. */
  origin: string | null;
  /** Where the app of the task is served, as the address bar has it: what a search result names when no published site is known. */
  app: string | null;
  /** The agent a finding goes to, by name. `null` for a task done by hand. */
  agentName: string | null;
  /** Whether the agent can be asked now: not while it works. */
  canAsk: boolean;
}): JSX.Element {
  const seo = () => props.seo;
  const [handed, setHanded] = createSignal<string | null>(null);
  /** Whether what the base has too is unfolded. It stays so when the page is checked again. */
  const [beforeOpen, setBeforeOpen] = createSignal(false);
  /** What was just asked of the agent, said on its button for a moment; and why asking failed. */
  const [asked, setAsked] = createSignal<string | null>(null);
  const [sent, setSent] = createSignal<string | null>(null);
  const [askFailed, setAskFailed] = createSignal<string | null>(null);
  let askedTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(askedTimer));
  const without = () => seo().mode() === 'without';
  const badge = () => seoBadge(seo().result());
  const lacks = () => seo().result()?.without?.lacks.length ?? 0;
  const numbered = () => {
    const found = seo().result();
    return found ? seoNumbered(found) : [];
  };
  const numberOf = (finding: SeoFinding) => {
    const at = numbered().indexOf(finding);
    return at < 0 ? null : at + 1;
  };
  /** Where a search result says the page is: the published site when it is known, else the app here. */
  const host = () => seo().kept()?.site || props.app || '';
  const onPage = (): OnPage => ({
    shown: seo().marking() && !without(),
    chosen: seo().chosen(),
    choose: (n) => seo().choose(n),
  });
  let body: HTMLDivElement | undefined;
  // A finding picked on the page is brought into sight in the list, its fold opened when it is in one.
  createEffect(
    on(
      () => seo().chosen(),
      (n) => {
        if (n === null || !body) return;
        const card = body.querySelector<HTMLElement>(`.seo-card[data-n="${n}"]`);
        if (!card) return;
        if (card.closest('details:not([open])')) setBeforeOpen(true);
        setTimeout(() => card.scrollIntoView({ block: 'nearest' }), 0);
      },
      { defer: true },
    ),
  );

  const show = (found: SeoResult) => {
    const made = without() ? withoutForAgent(found, props.cwd) : seoForAgent(found, props.cwd);
    if (!made) return;
    addShown(props.taskId, made.title, made.text);
    setHanded(made.title);
  };
  const writeTask = (found: SeoResult) => {
    remember(TASK_DRAFT, { ...taskFromSeo(found, props.cwd, without()), taskId: props.taskId, what: 'found' });
    location.hash = '#/';
  };
  /** What is on show to hand on: the findings, or what is missing without JavaScript. */
  const onShow = (found: SeoResult) => (without() ? (found.without?.lacks ?? []) : found.findings);
  const fix = (findings: SeoFinding[], key: string) => {
    const found = seo().result();
    if (!found || findings.length === 0) return;
    setAskFailed(null);
    setAsked(key);
    clearTimeout(askedTimer);
    askedTimer = setTimeout(() => setAsked(null), 2500);
    sendPrompt(props.taskId, seoFixPrompt(found, findings, props.cwd, without()))
      .then(() =>
        setSent(
          findings.length === 1 ? 'One finding went to the agent.' : `${findings.length} findings went to the agent.`,
        ),
      )
      .catch((error: unknown) => {
        setAsked(null);
        setAskFailed(said(error));
      });
  };
  const ask = (): AskFix | null =>
    props.agentName === null
      ? null
      : { agent: props.agentName, can: props.canAsk, asked: (key) => asked() === key, fix };
  /** How the page stands, for the colour of the card: an error, warnings only, or nothing to fix. */
  const tone = (found: SeoResult) => {
    const list = onShow(found);
    return list.some((one) => one.level === 'error') ? 'bad' : list.length > 0 ? 'warn' : 'good';
  };

  return (
    <section class="seo seo-page" aria-label="SEO of the page">
      <div class="db-head">
        <span class="seo-of">
          SEO of <span class="mono">{seo().result()?.path ?? '…'}</span>
        </span>
        <div class="switcher" role="group" aria-label="How the page is looked at">
          <button
            type="button"
            aria-pressed={!without()}
            title="What a search robot finds wrong with the page as it stands after its scripts ran"
            onClick={() => seo().setMode('shown')}
          >
            As rendered
            <Show when={badge().count > 0}>
              <span class="count" classList={{ bad: badge().bad }}>
                {badge().count}
              </span>
            </Show>
          </button>
          <button
            type="button"
            aria-pressed={without()}
            title="The page as the server sends it, with no script run, and what is missing from it"
            onClick={() => seo().setMode('without')}
          >
            Without JavaScript
            <Show when={lacks() > 0}>
              <span class="count">{lacks()}</span>
            </Show>
          </button>
        </div>
        <span class="grow" />
        <label class="fine seo-asks" for={`seo-robot-${props.taskId}`}>
          Asked as
        </label>
        <select
          id={`seo-robot-${props.taskId}`}
          class="issue-place"
          value={seo().robot()}
          title="A site may answer a robot with another page than it shows people"
          onChange={(event) => seo().setRobot(event.currentTarget.value)}
        >
          <For each={SEO_ROBOTS}>{(one) => <option value={one.id}>{one.name}</option>}</For>
        </select>
        <Show when={seo().checkedAt()}>{(at) => <span class="fine">Checked at {clock(at())}</span>}</Show>
        <button type="button" class="btn small ghost" disabled={seo().checking()} onClick={() => seo().check()}>
          {seo().checking() ? 'Checking' : 'Check again'}
        </button>
      </div>
      <Show when={seo().problem()}>
        <p class="banner danger db-flat" role="alert">
          <span class="grow">{seo().problem()}</span>
        </p>
      </Show>
      <div class="seo-body" ref={body}>
        <div class="seo-side">
          <Show
            when={seo().result()}
            fallback={
              <section class="seo-stands" aria-label="Where SEO stands">
                <h2 class="seo-stands-line">
                  {seo().checking() ? 'Checking the page' : 'The page was not checked yet'}
                </h2>
              </section>
            }
          >
            {(found) => (
              <>
                <section class="seo-stands" data-tone={tone(found())} aria-label="Where SEO stands">
                  <span class="seo-stands-mark" aria-hidden="true">
                    {tone(found()) === 'good' ? '✓' : '!'}
                  </span>
                  <div class="seo-stands-said">
                    <h2 class="seo-stands-line">{without() ? withoutHeadline(found()) : seoHeadline(found())}</h2>
                    <Show
                      when={without()}
                      fallback={
                        <Show
                          when={seoGravest(found())}
                          fallback={
                            <p class="fine">
                              Looked at by rule: the title and the description, the canonical address, what robots are
                              told, headings, the language and other languages, pictures, the tags for shared links, the
                              viewport and schema.org.
                            </p>
                          }
                        >
                          {(gravest) => (
                            <p class="seo-stands-most">
                              <span class="seo-pin" classList={{ error: gravest().finding.level === 'error' }}>
                                <span class="sr-only">finding </span>
                                {gravest().number}
                              </span>{' '}
                              <Marked text={gravest().finding.text} />
                              <Show when={gravest().since}> {gravest().since}</Show>
                            </p>
                          )}
                        </Show>
                      }
                    >
                      <Show
                        when={found().without}
                        fallback={
                          <p class="notice" role="status">
                            The page in the frame did not hand itself over as it stands, so there is nothing to set the
                            server's HTML against. What is listed under “As rendered” was read from that HTML alone.
                          </p>
                        }
                      >
                        {(compared) => (
                          <>
                            <p class="seo-share" role="status" aria-label="How much of the text is in the HTML">
                              {shareLine(compared())}
                            </p>
                            <Show when={movedLine(found())}>
                              <p class="fine" role="status" aria-label="Against the base, without JavaScript">
                                {movedLine(found())}
                              </p>
                              <Show when={(found().base.moved?.texts.length ?? 0) > 0}>
                                <ul class="seo-moved" aria-label="Moved into the browser by this task">
                                  <For each={found().base.moved!.texts}>{(one) => <li>“{one}”</li>}</For>
                                  <Show when={found().base.moved!.more > 0}>
                                    <li class="fine">and {found().base.moved!.more} more</li>
                                  </Show>
                                </ul>
                              </Show>
                            </Show>
                          </>
                        )}
                      </Show>
                    </Show>
                    <div class="seo-acts">
                      <Show when={ask() && onShow(found()).length > 0 ? ask() : null}>
                        {(asking) => (
                          <button
                            type="button"
                            class="btn small primary"
                            disabled={!asking().can}
                            title={
                              asking().can
                                ? `Sends every finding on show to ${asking().agent}, with its tag and file, and asks for a fix`
                                : `${asking().agent} is working. Ask when its turn ends.`
                            }
                            onClick={() => fix(onShow(found()), 'all')}
                          >
                            {asked() === 'all'
                              ? 'Asked'
                              : onShow(found()).length === 1
                                ? 'Ask agent to fix it'
                                : `Ask agent to fix all ${onShow(found()).length}`}
                          </button>
                        )}
                      </Show>
                      <button
                        type="button"
                        class="btn small"
                        disabled={onShow(found()).length === 0}
                        title="Puts what was found into your next message, for you to say what to do with it"
                        onClick={() => show(found())}
                      >
                        Show it to the agent
                      </button>
                      <button
                        type="button"
                        class="btn small ghost"
                        disabled={onShow(found()).length === 0}
                        onClick={() => writeTask(found())}
                      >
                        Write a task from this
                      </button>
                    </div>
                    <Show when={handed() !== null}>
                      <span class="fine" role="status">
                        It goes along with your next message.
                      </span>
                    </Show>
                    <Show when={sent()}>
                      <span class="fine" role="status">
                        {sent()} See the conversation.
                      </span>
                    </Show>
                    <Show when={askFailed()}>
                      <span class="fine seo-failed" role="alert">
                        {askFailed()}
                      </span>
                    </Show>
                  </div>
                </section>
                <Show when={!without()}>
                  <SearchResult result={found()} host={host()} />
                </Show>
                <p class="fine" role="status" aria-label="What was read">
                  {seoReadLine(found(), frameLabel(seo().readOn() ?? 0))} {fetchedLine(found())}
                  <Show when={found().file}>
                    {' '}
                    The server sends the file <span class="mono">{found().file}</span> as this page.
                  </Show>
                  <Show when={seo().note()}> {seo().note()}</Show>
                </p>
                <Show when={!without()}>
                  <p class="fine" role="status" aria-label="Against the base">
                    {baseLine(found())}
                  </p>
                </Show>
              </>
            )}
          </Show>
        </div>
        <div class="seo-main">
          <Show when={seo().result()}>
            {(found) => (
              <Show
                when={without()}
                fallback={
                  <>
                    <Show when={found().findings.length > 0}>
                      <label
                        class="seo-marks"
                        title="Puts the number of each finding on the element it is about, in every frame. What is about the page as a whole goes in the frame's top right corner."
                      >
                        <input
                          type="checkbox"
                          checked={seo().marking()}
                          onChange={(event) => seo().setMarking(event.currentTarget.checked)}
                        />
                        Mark the findings on the page
                      </label>
                    </Show>
                    <For each={seoGroups(found()).filter((group) => !group.before)}>
                      {(group) => (
                        <section class="seo-group" aria-label={group.name}>
                          <h3 class="seo-group-name">
                            {group.name} <span class="seo-n">{group.findings.length}</span>
                          </h3>
                          <Show when={group.said}>
                            <p class="fine">{group.said}</p>
                          </Show>
                          <FindingCards
                            list={group.findings}
                            label={group.name}
                            numberOf={numberOf}
                            taskId={props.taskId}
                            cwd={props.cwd}
                            ask={ask()}
                            onPage={onPage()}
                          />
                        </section>
                      )}
                    </For>
                    <Show when={found().fixed.length > 0}>
                      <section class="seo-group" aria-label="Fixed by this task">
                        <h3 class="seo-group-name">
                          Fixed by this task <span class="seo-n">{found().fixed.length}</span>
                        </h3>
                        <p class="fine">The base has these; the page of this task has not.</p>
                        <ul class="seo-cards fixed" aria-label="Fixed by this task">
                          <For each={found().fixed}>
                            {(finding) => (
                              <li class="seo-card">
                                <span class="seo-mark" aria-hidden="true">
                                  ✓
                                </span>
                                <span class="seo-level">Fixed</span>
                                <span class="seo-card-said">
                                  <Marked text={finding.text} />
                                </span>
                              </li>
                            )}
                          </For>
                        </ul>
                      </section>
                    </Show>
                    {/* What was wrong before the task is one press away: the list is about what the task did. */}
                    <For each={seoGroups(found()).filter((group) => group.before)}>
                      {(group) => (
                        <details
                          class="seo-before"
                          open={beforeOpen()}
                          onToggle={(event) => setBeforeOpen(event.currentTarget.open)}
                        >
                          <summary>
                            <h3 class="seo-group-name">
                              {group.name} <span class="seo-n">{group.findings.length}</span>
                            </h3>
                            <span class="fine">{group.said}</span>
                          </summary>
                          <FindingCards
                            list={group.findings}
                            label={group.name}
                            numberOf={numberOf}
                            taskId={props.taskId}
                            cwd={props.cwd}
                            ask={ask()}
                            onPage={onPage()}
                          />
                        </details>
                      )}
                    </For>
                    <Show when={seoFine(found()).length > 0}>
                      <details class="seo-fine">
                        <summary>
                          Looked at and fine <span class="seo-n">{seoFine(found()).length}</span>
                        </summary>
                        <p class="fine">
                          {seoFine(found())
                            .join(' · ')
                            .replace(/^./, (first) => first.toUpperCase())}
                        </p>
                      </details>
                    </Show>
                    <Show when={found().notAsked.length > 0}>
                      <p class="fine">
                        {found().notAsked.length === 1 ? 'One address' : `${found().notAsked.length} addresses`} on
                        other sites {found().notAsked.length === 1 ? 'was' : 'were'} not asked whether{' '}
                        {found().notAsked.length === 1 ? 'it answers' : 'they answer'}:{' '}
                        <span class="mono">{found().notAsked.slice(0, 3).join(', ')}</span>
                        {found().notAsked.length > 3 ? ' and more' : ''}. Other sites are asked only when you allow it
                        below.
                      </p>
                    </Show>
                    <KeepSeo taskId={props.taskId} result={found()} />
                  </>
                }
              >
                <Show when={found().without}>
                  {(compared) => (
                    <>
                      <Show
                        when={compared().lacks.length > 0}
                        fallback={
                          <p class="fine">
                            Nothing is missing without JavaScript: the title and the tags of the head, the headings, the
                            text and the links are all in the HTML the server sends.
                          </p>
                        }
                      >
                        <section class="seo-group" aria-label="Missing or different without JavaScript">
                          <h3 class="seo-group-name">
                            Missing or different without JavaScript <span class="seo-n">{compared().lacks.length}</span>
                          </h3>
                          <FindingCards
                            list={compared().lacks}
                            label="Missing or different without JavaScript"
                            numberOf={() => null}
                            taskId={props.taskId}
                            cwd={props.cwd}
                            ask={ask()}
                            onPage={onPage()}
                          />
                        </section>
                      </Show>
                      <Show when={found().fetched && props.origin}>
                        <figure class="seo-sent">
                          <figcaption class="fine">
                            The page as the server sends it to {robotName(found().robot)}, with no script run
                          </figcaption>
                          {/* Nothing runs in it: that is the whole point. Its styles and pictures come from the app, as they do for a robot that asks for them. */}
                          <iframe
                            title="The page without JavaScript"
                            sandbox="allow-same-origin"
                            srcdoc={pageWithoutScripts(found().fetched!.html, props.origin! + found().fetched!.landed)}
                            style={{ width: `${seo().readOn() ?? 320}px` }}
                          />
                        </figure>
                      </Show>
                    </>
                  )}
                </Show>
                <KeepWithout taskId={props.taskId} result={found()} />
              </Show>
            )}
          </Show>
          <details class="seo-kept">
            <summary>What the page is compared with and what is asked</summary>
            <div class="seo-fields">
              <label for={`seo-base-${props.taskId}`}>A service that runs the base branch, on this computer</label>
              <input
                id={`seo-base-${props.taskId}`}
                class="field mono"
                type="text"
                spellcheck={false}
                placeholder={
                  seo().kept()?.baseFrom === 'api'
                    ? `${seo().kept()!.base}, as Run and the API view have it`
                    : 'localhost:4000'
                }
                value={seo().kept()?.baseFrom === 'here' ? seo().kept()!.base : ''}
                onChange={(event) => void seo().keep({ base: event.currentTarget.value })}
              />
              <label for={`seo-site-${props.taskId}`}>Where the site is published</label>
              <input
                id={`seo-site-${props.taskId}`}
                class="field mono"
                type="text"
                spellcheck={false}
                placeholder="shop.example"
                value={seo().kept()?.site ?? ''}
                onChange={(event) => void seo().keep({ site: event.currentTarget.value })}
              />
            </div>
            <p class="fine">
              An address of the published site that the page names (its canonical, itself in another language) is then
              taken for the site's own and asked on this task's service, not out there.
            </p>
            <label class="seo-outside">
              <input
                type="checkbox"
                checked={seo().kept()?.outside === true}
                onChange={(event) => void seo().keep({ outside: event.currentTarget.checked })}
              />
              Ask other sites whether the addresses this page names answer
            </label>
            <p class="fine">
              Off, only this task's service and the base are asked. On, at most 6 addresses of a page are asked of other
              sites, each with a wait of 5 seconds: the picture for shared links and the page in other languages,
              nothing else.
            </p>
            <Show when={(seo().kept()?.pages.length ?? 0) > 0}>
              <p class="fine">
                {seo().kept()!.pages.length === 1 ? 'One page' : `${seo().kept()!.pages.length} pages`} of this task{' '}
                {seo().kept()!.pages.length === 1 ? 'was' : 'were'} looked at, to tell when two have the same title or
                description.{' '}
                <button type="button" class="btn tiny" onClick={() => void seo().forget()}>
                  Forget them
                </button>
              </p>
            </Show>
          </details>
        </div>
      </div>
    </section>
  );
}
