import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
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
import { frameLabel, FROM_PAGE, TO_PAGE } from '../core/preview';
import { addShown } from '../core/previewState';
import { sendPrompt } from '../core/store';
import {
  againstWords,
  briefLine,
  goingWords,
  INP_LINE,
  kindWords,
  largestWords,
  lineAt,
  lineMarks,
  lineRows,
  lineScale,
  marksNote,
  measuredLine,
  measureLine,
  METRIC_WORDS,
  METRICS,
  movedWords,
  pageMarks,
  profileForWidth,
  RATING_WORDS,
  readGoing,
  readSpeedFound,
  readSpeedKnown,
  speedBaseLine,
  speedElementName,
  speedFinding,
  speedFixPrompt,
  speedForAgent,
  speedMarks,
  speedPlaceLabel,
  speedPlaces,
  speedToMend,
  spreadWords,
  taskFromSpeed,
  thresholdWords,
  tickWords,
  timeWords,
  valueWords,
  weightLine,
  weightWords,
  type Cause,
  type Going,
  type LineRequest,
  type MetricId,
  type ProfileId,
  type SpeedFound,
  type SpeedKnown,
  type SpeedPlace,
  type SpeedResult,
  type Timeline,
} from '../core/vitals';
import { openInEditor } from '../core/work';
import { clock } from './bits';
import { KeepSpeed } from './KeepTrue';
import { Marked, TASK_DRAFT } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A frame of the Preview, as far as the speed of its page is concerned. */
export type SpeedFrame = {
  width: number;
  /** The window of the page. `null` before the frame is drawn. */
  window: Window | null;
  /** The page's script has spoken, so the page can be asked for its elements. */
  ready: boolean;
  /** Goes up with each page that loads in the frame. */
  loads: number;
};

export type Speed = ReturnType<typeof createSpeed>;

/**
 * The speed of the page a task's Preview shows: how fast it loads in a real
 * browser, what its largest thing is, what moves in it, and how all of that
 * stands against the base.
 *
 * The core does the measuring, in a browser of its own (see `vitals` there):
 * the frames here are the desktop app's own engine, which does not report these
 * numbers on every system. So a measurement is of the page loaded anew, not of
 * what the frames show. The frames come in afterwards: the elements the
 * measurement named are looked for in them, to outline them and to say where
 * each was written.
 */
export function createSpeed(options: {
  taskId: string;
  /** The address the frames are served from: the relay of the task. `null` while there is none. */
  origin: Accessor<string | null>;
  /** The page the frames are on. `null` until that is known. */
  path: Accessor<string | null>;
  frames: Accessor<SpeedFrame[]>;
}) {
  const { taskId } = options;
  const [open, setOpen] = createKept(`task:${taskId}:speed.open`, false);
  const [profile, setProfile] = createKept<ProfileId>(`task:${taskId}:speed.profile`, 'mobile');
  const [loads, setLoads] = createKept(`task:${taskId}:speed.loads`, 5);
  const [known, setKnown] = createKept<SpeedKnown | null>(`task:${taskId}:speed.known`, null);
  /** Whether what was measured is outlined in the frames. */
  const [shown, setShown] = createKept(`task:${taskId}:speed.shown`, false);
  const [going, setGoing] = createSignal<Going | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  /** What each frame answered about the elements of the measurement on show. */
  const [found, setFound] = createSignal<{ width: number; found: SpeedFound[] }[]>([]);
  let gone = false;

  const load = async () => {
    try {
      const now = readSpeedKnown(await core.request('vitals.get', { taskId }));
      if (gone) return;
      setKnown(now);
      setGoing(now.going);
      setProblem(now.problem);
    } catch {
      // An older core that measures no pages: the button then says so when pressed.
    }
  };

  /** What was measured of the page the frames are on, under one profile. `null` when that was another page, or never. */
  const resultOf = (id: ProfileId): SpeedResult | null => {
    const result = known()?.last[id] ?? null;
    return result && result.path === options.path() ? result : null;
  };
  const result = () => resultOf(profile());

  const measure = async () => {
    const path = options.path();
    if (path === null || going()) return;
    setProblem(null);
    // Said at once, before the core's first word: the browser takes a moment to start.
    setGoing({ profile: profile(), done: 0, of: 1, base: false, warming: true, load: 0, loads: loads() });
    try {
      await core.request('vitals.run', { taskId, path, profile: profile(), loads: loads() });
    } catch (error) {
      setGoing(null);
      setProblem(said(error));
    }
  };
  const stop = () => void core.request('vitals.stop', { taskId }).catch(() => undefined);
  const keepPercent = async (percent: number) => {
    try {
      await core.request('vitals.set', { taskId, percent });
      setProblem(null);
    } catch (error) {
      setProblem(said(error));
    }
    await load();
  };

  // ----- the elements of the measurement, in the frames -----

  /** The question each frame was asked last, by its width: an answer to an older one is not listened to. */
  const asked = new Map<number, number>();
  let questions = 0;
  // A page answers when it is asked and again whenever its answer changes: it is asked as soon as its
  // script runs, before it has drawn anything, and an app that builds itself adds its elements later.
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { source?: string; type?: string; id?: unknown } | null;
    if (!data || data.source !== FROM_PAGE || data.type !== 'speed' || event.origin !== options.origin()) return;
    const frame = options.frames().find((one) => one.window === event.source);
    if (!frame || typeof data.id !== 'number' || asked.get(frame.width) !== data.id) return;
    const answer = readSpeedFound(data, data.id);
    if (!answer) return;
    setFound((before) => [...before.filter((one) => one.width !== frame.width), { width: frame.width, found: answer }]);
  };

  const marks = createMemo(() => pageMarks(result()));
  // Every page that loads in a frame is told anew: what was measured, and whether to outline it.
  createEffect(
    on(
      () => {
        const frames = options.frames().filter((frame) => frame.ready);
        return [frames.map((frame) => `${frame.width}:${frame.loads}`).join(' '), marks(), shown(), options.origin()];
      },
      () => {
        const [origin, wanted, show] = [options.origin(), marks(), shown()];
        const frames = options.frames().filter((frame) => frame.ready);
        // What a frame that is gone, or a page that was replaced, said is not about what is on show.
        asked.clear();
        setFound([]);
        if (!origin) return;
        for (const frame of frames) {
          const id = ++questions;
          asked.set(frame.width, id);
          frame.window?.postMessage({ source: TO_PAGE, type: 'speed', id, marks: wanted, show }, origin);
        }
      },
    ),
  );
  /** Where each measured element is in the frames, and where it was written. */
  const places = createMemo(() => speedPlaces(found()));
  // The base may have been started, or given under SEO, since this was last read: opening the panel asks again.
  createEffect(
    on(
      open,
      (isOpen) => {
        if (isOpen) void load();
      },
      { defer: true },
    ),
  );

  onMount(() => {
    window.addEventListener('message', onMessage);
    void load();
    const stopEvents = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      if (event.event === 'vitals.progress') setGoing(readGoing(event.data));
      if (event.event === 'vitals.done') {
        setGoing(null);
        void load();
      }
    });
    onCleanup(() => {
      gone = true;
      stopEvents();
      window.removeEventListener('message', onMessage);
    });
  });

  return {
    open,
    setOpen,
    profile,
    setProfile,
    loads,
    setLoads,
    known,
    going,
    problem,
    result,
    resultOf,
    shown,
    setShown,
    places,
    measure,
    stop,
    keepPercent,
  };
}

/**
 * The small marks at the head of a frame, after a measurement: the three numbers Google ranks a
 * page by. A phone's width shows what was measured as a phone, a wider one as a desktop.
 */
export function SpeedMarks(props: { speed: Speed; width: number }): JSX.Element {
  const result = () => props.speed.resultOf(profileForWidth(props.width));
  return (
    <Show when={result()}>
      {(measured) => (
        <p
          class="preview-frame-marks"
          role="group"
          aria-label={`Speed of the page on ${frameLabel(props.width)}`}
          title={marksNote(measured())}
        >
          <For each={speedMarks(measured())}>
            {(mark) => (
              <span class="speed-mark" data-rating={mark.rating} title={mark.title}>
                <span class="speed-mark-name">{mark.short}</span> {mark.value}
                <span class="sr-only">, {RATING_WORDS[mark.rating].toLowerCase()}</span>
              </span>
            )}
          </For>
        </p>
      )}
    </Show>
  );
}

/** Where a measured element is: a way into the code when the editor can open it, and plain words when not. */
function Place(props: {
  selector: string | null;
  places: Record<string, SpeedPlace>;
  taskId: string;
  cwd: string;
}): JSX.Element {
  const place = () => (props.selector ? (props.places[props.selector] ?? null) : null);
  const label = () => {
    const now = place();
    return now ? speedPlaceLabel(now, props.cwd) : null;
  };
  const openIt = (path: string) => {
    const at = place()!;
    go(taskHref(props.taskId, 'code'));
    setTimeout(() => openInEditor(props.taskId, path, at.line ?? undefined, at.column ?? undefined), 0);
  };
  return (
    <span class="seo-place">
      <Show
        when={place()?.found}
        fallback={
          <span class="fine">
            {props.selector === null
              ? 'It has left the page since, so it cannot be found again'
              : place()
                ? 'Not in the pages of the frames on show'
                : 'Not looked for in the frames yet'}
          </span>
        }
      >
        <Show when={label()} fallback={<span class="fine">No file is known</span>}>
          {(known) => (
            <>
              <Show when={place()!.nearby}>
                <span class="fine">around it:</span>
              </Show>
              <span class="mono">{known().label}</span>
              <Show when={known().opens}>
                <button type="button" class="btn tiny ghost" onClick={() => openIt(known().path)}>
                  Open in code
                </button>
              </Show>
            </>
          )}
        </Show>
        <Show when={place()!.missing.length > 0}>
          <span class="fine">Not on {place()!.missing.map(frameLabel).join(', ')}</span>
        </Show>
      </Show>
    </span>
  );
}

function Causes(props: { list: Cause[]; label: string; fixed?: boolean }): JSX.Element {
  return (
    <ul class="speed-causes" aria-label={props.label}>
      <For each={props.list}>
        {(cause) => (
          <li>
            <Marked text={cause.text} />
            <ul>
              <For each={cause.items}>
                {(item) => (
                  <li>
                    <span class="mono">{item.name}</span>
                    <Show when={item.bytes !== null}>
                      <span class="fine">{weightWords(item.bytes!)}</span>
                    </Show>
                    <Show when={props.fixed}>
                      <span class="tag" data-tone="good">
                        Mended
                      </span>
                    </Show>
                    <Show when={!props.fixed && item.against === 'new'}>
                      <span class="tag" data-level="careful">
                        New with this task
                      </span>
                    </Show>
                    <Show when={!props.fixed && item.against === 'before'}>
                      <span class="fine">as before</span>
                    </Show>
                  </li>
                )}
              </For>
              <Show when={cause.more > 0}>
                <li class="fine">and {cause.more} more</li>
              </Show>
            </ul>
          </li>
        )}
      </For>
    </ul>
  );
}

/** One number on a tile: its rating, its value, what it means, the spread of the loads and the base. */
function NumberTile(props: { measured: SpeedResult; id: MetricId }): JSX.Element {
  const metric = () => props.measured.metrics[props.id];
  const words = () => METRIC_WORDS[props.id];
  return (
    <Show
      when={metric()}
      fallback={
        <li class="speed-tile">
          <div class="speed-tile-head">
            <span class="speed-name">{words().short}</span>
          </div>
          <span class="fine">The browser named no such number: the page drew nothing it counts.</span>
        </li>
      }
    >
      {(shown) => {
        const spread = () => spreadWords(props.id, shown());
        const against = () => againstWords(props.id, shown(), props.measured.percent);
        return (
          <li
            class="speed-tile"
            data-rating={shown().rating}
            title={words().said(valueWords(props.id, shown().median))}
          >
            <div class="speed-tile-head">
              <span class="speed-name">{words().short}</span>
              <span class="speed-rating" data-rating={shown().rating} title={thresholdWords(props.id)}>
                {RATING_WORDS[shown().rating]}
              </span>
            </div>
            <strong class="speed-value">{valueWords(props.id, shown().median)}</strong>
            <span class="speed-what">{words().what}</span>
            <span class="speed-spread" classList={{ unsteady: !spread().steady }}>
              {spread().text}
            </span>
            <Show when={against()}>
              {(said) => (
                <span class="speed-against" data-tone={said().tone}>
                  {said().text}
                  <Show when={said().doubt}>
                    <span class="speed-doubt"> ({said().doubt})</span>
                  </Show>
                </span>
              )}
            </Show>
          </li>
        );
      }}
    </Show>
  );
}

/** How many requests the line shows before "Show all". */
const ROWS = 12;

/**
 * The middle load on a line of time, as the page's own clock told it: when each request went
 * and came back, when the page was drawn and moved, when scripts held it up, and, against the
 * base, what the task asks for new and where the base's own moments fall.
 */
function SpeedLine(props: { measured: SpeedResult; line: Timeline }): JSX.Element {
  const id = createUniqueId();
  const base = () => (props.measured.base.state === 'compared' ? props.measured.base.timeline : null);
  const scale = createMemo(() => lineScale(Math.max(props.line.end, base()?.end ?? 0)));
  const at = (ms: number) => `${lineAt(ms, scale().end)}%`;
  const [all, setAll] = createSignal(false);
  const rows = () => (all() ? { rows: props.line.requests, hidden: props.line.more } : lineRows(props.line, ROWS));
  const total = () => props.line.requests.length + props.line.more;
  // The words above the line keep out of each other's way by the room the line really has.
  const [width, setWidth] = createSignal(600);
  let track: HTMLSpanElement | undefined;
  onMount(() => {
    if (!track) return;
    const watch = new ResizeObserver(() => setWidth(track!.clientWidth || 600));
    watch.observe(track);
    onCleanup(() => watch.disconnect());
  });
  const marks = createMemo(() => lineMarks(props.line, scale().end, width()));
  const lanes = () => marks().reduce((most, mark) => Math.max(most, mark.lane + 1), 1);
  const longest = () => [...props.line.tasks].sort((a, b) => b.duration - a.duration)[0] ?? null;
  const tasksSaid = () =>
    props.line.tasks.length === 0
      ? 'No script held the page for longer than 50 ms.'
      : `${props.line.tasks.length} ${props.line.tasks.length === 1 ? 'stretch' : 'stretches'}: ${props.line.tasks
          .map((task) => `${timeWords(task.duration)} at ${timeWords(task.start)}`)
          .join(', ')}`;
  const baseShift = () => [...(base()?.shifts ?? [])].sort((a, b) => b.value - a.value)[0] ?? null;
  const baseSaid = () => {
    const theirs = base();
    if (!theirs) return '';
    const parts = [
      theirs.largest !== null ? `LCP at ${timeWords(theirs.largest)}` : 'no largest paint',
      baseShift() && baseShift()!.value > 0
        ? `a shift of ${valueWords('cls', baseShift()!.value)} at ${timeWords(baseShift()!.time)}`
        : 'nothing moved',
    ];
    return `The base: ${parts.join(', ')}`;
  };
  /**
   * Where the words beside a bar go: after it; before it when it ends near the end of the line; on
   * its end when it spans nearly all of it.
   */
  const beside = (start: number, end: number) => {
    const [from, to] = [lineAt(start, scale().end), lineAt(end, scale().end)];
    if (to <= 78) return { left: `calc(${to}% + 6px)` };
    return from >= 22 ? { right: `calc(${100 - from}% + 6px)` } : { right: `calc(${100 - to}% + 4px)` };
  };
  /** The words of a moment of the base: before its ring, or after it near the start of the line. */
  const nextTo = (ms: number) => {
    const at = lineAt(ms, scale().end);
    return at < 20 ? { left: `calc(${at}% + 9px)` } : { right: `calc(${100 - at}% + 9px)` };
  };
  const took = (one: LineRequest) =>
    [
      timeWords(one.end - one.start),
      one.failed ? 'failed' : one.status >= 400 ? String(one.status) : '',
      one.against === 'new' ? 'new with this task' : '',
    ]
      .filter(Boolean)
      .join(' · ');

  return (
    <section class="speed-line" aria-labelledby={`${id}-title`} style={{ '--line-lanes': String(lanes()) }}>
      <div class="speed-line-head">
        <h3 id={`${id}-title`} class="speed-line-title">
          The middle load, 0 to {tickWords(scale().end, scale().end)}
        </h3>
        <span class="speed-legend" aria-hidden="true">
          <span>
            <i />
            Request
          </span>
          <Show when={props.line.requests.some((one) => one.against === 'new')}>
            <span>
              <i data-kind="new" />
              New with this task
            </span>
          </Show>
          <Show when={props.line.tasks.length > 0}>
            <span>
              <i data-kind="held" />
              Script held the page
            </span>
          </Show>
          <Show when={base()}>
            <span>
              <i data-kind="base" />
              The base
            </span>
          </Show>
        </span>
      </div>
      <p class="fine speed-line-note">
        One real load of the {props.measured.loads}: the one in the middle by LCP, as the page's own clock told it. Its
        own times are drawn, so they may differ a little from the middles above.
      </p>
      <div class="speed-line-body">
        <div class="speed-line-grid" aria-hidden="true">
          <For each={scale().ticks.slice(1, -1)}>
            {(tick) => <span class="speed-line-tick" style={{ left: at(tick) }} />}
          </For>
          <For each={marks()}>
            {(mark) => <span class="speed-line-moment" data-kind={mark.kind} style={{ left: at(mark.at) }} />}
          </For>
        </div>
        <div class="speed-line-row speed-line-marks">
          <span />
          <span class="speed-line-track" role="list" aria-label="Moments of the middle load">
            <For each={marks()}>
              {(mark) => (
                <span
                  role="listitem"
                  class="speed-line-mark"
                  data-kind={mark.kind}
                  style={{ left: at(mark.at), top: `${mark.lane * 18}px` }}
                >
                  {mark.label}
                </span>
              )}
            </For>
          </span>
        </div>
        <div class="speed-line-row speed-line-axis" aria-hidden="true">
          <span class="speed-line-label">Requests</span>
          <span class="speed-line-track" ref={track}>
            <For each={scale().ticks}>
              {(tick, index) => (
                <span
                  class="speed-line-at"
                  classList={{ first: index() === 0, last: index() === scale().ticks.length - 1 }}
                  style={{ left: at(tick) }}
                >
                  {tickWords(tick, scale().end)}
                </span>
              )}
            </For>
          </span>
        </div>
        <ol class="speed-line-requests" aria-label="Requests of the middle load">
          <For each={rows().rows}>
            {(one) => (
              <li
                class="speed-line-row"
                data-against={one.against ?? undefined}
                data-failed={one.failed || one.status >= 400 ? 'true' : undefined}
              >
                <span class="speed-line-label mono" title={one.name}>
                  <Show when={one.against === 'new'}>
                    <span class="speed-line-dot" aria-hidden="true" />
                  </Show>
                  {one.name}
                </span>
                <span class="speed-line-track">
                  <span
                    class="speed-line-bar"
                    style={{ left: at(one.start), width: `${lineAt(one.end - one.start, scale().end)}%` }}
                  />
                  <span class="speed-line-took mono" style={beside(one.start, one.end)}>
                    <span class="sr-only">from {timeWords(one.start)}, </span>
                    {took(one)}
                  </span>
                </span>
              </li>
            )}
          </For>
        </ol>
        <div class="speed-line-row speed-line-held">
          <span class="speed-line-label">
            Scripts held the page
            <Show when={props.line.blocking !== null}>
              <span class="mono fine"> · TBT {valueWords('tbt', props.line.blocking!)}</span>
            </Show>
          </span>
          <span class="speed-line-track" role="img" aria-label={tasksSaid()}>
            <For each={props.line.tasks}>
              {(task) => (
                <span
                  class="speed-line-bar"
                  data-kind="held"
                  style={{ left: at(task.start), width: `${lineAt(task.duration, scale().end)}%` }}
                />
              )}
            </For>
            <Show when={longest()} fallback={<span class="speed-line-took fine">none longer than 50 ms</span>}>
              {(task) => (
                <span class="speed-line-took mono" style={beside(task().start, task().start + task().duration)}>
                  {timeWords(task().duration)}
                </span>
              )}
            </Show>
          </span>
        </div>
        <Show when={base()}>
          {(theirs) => (
            <div class="speed-line-row speed-line-base">
              <span class="speed-line-label">The base, loaded in turns</span>
              <span class="speed-line-track" role="img" aria-label={baseSaid()}>
                <Show when={theirs().largest !== null}>
                  <span class="speed-line-ring" data-kind="lcp" style={{ left: at(theirs().largest!) }} />
                  <span class="speed-line-took mono" style={nextTo(theirs().largest!)}>
                    LCP {timeWords(theirs().largest!)}
                  </span>
                </Show>
                <Show when={baseShift() && baseShift()!.value > 0}>
                  <span class="speed-line-ring" data-kind="shift" style={{ left: at(baseShift()!.time) }} />
                  <span class="speed-line-took mono" style={{ left: `calc(${at(baseShift()!.time)} + 9px)` }}>
                    shift {valueWords('cls', baseShift()!.value)}
                  </span>
                </Show>
              </span>
            </div>
          )}
        </Show>
      </div>
      <Show when={rows().hidden > 0 || all()}>
        <p class="speed-line-foot">
          <span class="fine">
            <Show
              when={all()}
              fallback={`${rows().rows.length} of ${total()} requests: the page itself, those new with this task, those that failed, and the longest.`}
            >
              {props.line.more > 0
                ? `The first ${props.line.requests.length} of ${total()} requests: the line holds no more.`
                : `All ${total()} requests.`}
            </Show>
          </span>
          <button type="button" class="btn tiny ghost" onClick={() => setAll(!all())}>
            {all() ? 'Show fewer' : `Show all ${props.line.requests.length}`}
          </button>
        </p>
      </Show>
      <Show when={props.line.untimed > 0}>
        <p class="fine">
          {props.line.untimed} {props.line.untimed === 1 ? 'request is' : 'requests are'} not on the line: the page's
          own clock did not name {props.line.untimed === 1 ? 'it' : 'them'}. That is a request of a frame inside the
          page, or one that was sent on to another address.
        </p>
      </Show>
    </section>
  );
}

/** The panel the Speed button opens: Measure, and what the last measurement of the page on show came to. */
export function SpeedPanel(props: {
  speed: Speed;
  taskId: string;
  /** The folder the task works in, to tell a file of it from one outside. */
  cwd: string;
  /** The agent asked to fix what is slow, by name. `null` for a task done by hand. */
  agentName: string | null;
  /** Whether the agent can be asked now: not while it works. */
  canAsk: boolean;
}): JSX.Element {
  const speed = () => props.speed;
  const [handed, setHanded] = createSignal<string | null>(null);
  /** The measurement the agent was asked to fix, by when it was made. */
  const [asked, setAsked] = createSignal<number | null>(null);
  const [askFailed, setAskFailed] = createSignal<string | null>(null);
  const known = () => speed().known();
  const compares = () => (known()?.base ?? '') !== '';
  const profiles = () => known()?.profiles ?? [];
  const loadChoices = () => {
    const { fewest, most } = known()?.loads ?? { fewest: 3, most: 9 };
    return Array.from({ length: most - fewest + 1 }, (_, at) => fewest + at);
  };
  const show = (measured: SpeedResult) => {
    const made = speedForAgent(measured, props.cwd, speed().places());
    addShown(props.taskId, made.title, made.text);
    setHanded(made.title);
  };
  const writeTask = (measured: SpeedResult) => {
    const made = taskFromSpeed(measured, props.cwd, speed().places());
    remember(TASK_DRAFT, { ...made, taskId: props.taskId, what: 'found' });
    location.hash = '#/';
  };
  const askToFix = async (measured: SpeedResult) => {
    setAskFailed(null);
    try {
      await sendPrompt(props.taskId, speedFixPrompt(measured, props.cwd, speed().places()));
      setAsked(measured.at);
    } catch (error) {
      setAskFailed(said(error));
    }
  };
  const whereWords = () => (speed().profile() === 'mobile' ? 'a phone' : 'a desktop');
  const whatMeasureDoes = () => (
    <p class="fine" role="note" aria-label="What Measure does">
      {measureLine(known(), speed().loads(), compares())} {profiles().find((one) => one.id === speed().profile())?.says}
    </p>
  );

  return (
    <section class="seo speed" aria-label="Speed of the page">
      <div class="db-head speed-head">
        <h2 class="api-run-title">
          <Show when={speed().result()} fallback="The page was not measured yet">
            {(measured) => (
              <>
                How <span class="mono speed-path">{measured().path}</span> loads on {whereWords()}
              </>
            )}
          </Show>
        </h2>
        <div class="switcher" role="group" aria-label="What the page is measured as">
          <For each={profiles()}>
            {(one) => (
              <button
                type="button"
                aria-pressed={speed().profile() === one.id}
                title={one.says}
                disabled={speed().going() !== null}
                onClick={() => speed().setProfile(one.id)}
              >
                {one.name}
              </button>
            )}
          </For>
        </div>
        <label class="fine seo-asks" for={`speed-loads-${props.taskId}`}>
          Loads
        </label>
        <select
          id={`speed-loads-${props.taskId}`}
          class="issue-place"
          value={String(speed().loads())}
          title="How many times the page is loaded. One load says little; the middle one of several says more."
          disabled={speed().going() !== null}
          onChange={(event) => speed().setLoads(Number(event.currentTarget.value))}
        >
          <For each={loadChoices()}>{(n) => <option value={String(n)}>{n}</option>}</For>
        </select>
        <span class="grow" />
        <Show when={speed().result()}>
          {(measured) => (
            <span class="fine speed-brief">
              {briefLine(measured())} · {clock(measured().at)}
            </span>
          )}
        </Show>
        <Show
          when={speed().going()}
          fallback={
            <button
              type="button"
              class="btn small"
              disabled={known()?.browser === null || known() === null}
              onClick={() => void speed().measure()}
            >
              {speed().result() ? 'Measure again' : 'Measure'}
            </button>
          }
        >
          <button type="button" class="btn small ghost" onClick={() => speed().stop()}>
            Stop
          </button>
        </Show>
      </div>
      <Show when={!speed().result()}>{whatMeasureDoes()}</Show>
      <Show when={known()?.needs}>
        <p class="notice" role="status">
          {known()!.needs}
        </p>
      </Show>
      <Show when={speed().going()}>
        {(doing) => (
          <p class="speed-going" role="status" aria-label="What the measurement is doing">
            <progress max={doing().of} value={doing().done} aria-label="How far the measurement is" />
            <span>{goingWords(doing())}</span>
          </p>
        )}
      </Show>
      <Show when={speed().problem()}>
        <p class="banner danger db-flat" role="alert">
          <span class="grow">{speed().problem()}</span>
        </p>
      </Show>
      <Show when={speed().result()}>
        {(measured) => {
          const finding = createMemo(() => speedFinding(measured()));
          return (
            <>
              <div class="speed-finding" data-tone={finding().tone}>
                <span class="speed-finding-mark" aria-hidden="true">
                  {finding().tone === 'good' ? '✓' : '!'}
                </span>
                <div class="speed-finding-said">
                  <h3 class="speed-finding-title">{finding().title}</h3>
                  <Show when={finding().text}>
                    <p class="speed-finding-text">{finding().text}</p>
                  </Show>
                </div>
              </div>
              <ul class="speed-numbers" aria-label="The numbers">
                <For each={METRICS}>{(id) => <NumberTile measured={measured()} id={id} />}</For>
              </ul>
              <div class="speed-acts">
                <Show when={props.agentName !== null && speedToMend(measured())}>
                  <button
                    type="button"
                    class="btn small primary"
                    disabled={!props.canAsk}
                    title={
                      props.canAsk
                        ? 'Sends what was measured, with the elements and their files, and asks for a fix'
                        : `${props.agentName} is working. Ask when its turn ends.`
                    }
                    onClick={() => void askToFix(measured())}
                  >
                    {asked() === measured().at ? `Asked ${props.agentName}` : `Ask ${props.agentName} to fix`}
                  </button>
                </Show>
                <button
                  type="button"
                  class="btn small ghost"
                  title="Puts what was measured before the agent, to go with your next message"
                  onClick={() => show(measured())}
                >
                  Show it to the agent
                </button>
                <button type="button" class="btn small ghost" onClick={() => writeTask(measured())}>
                  Write a task from this
                </button>
                <label
                  class="speed-show"
                  title="Outlines the largest thing and what moved in the frames, where their pages have them"
                >
                  <input
                    type="checkbox"
                    checked={speed().shown()}
                    onChange={(event) => speed().setShown(event.currentTarget.checked)}
                  />
                  Show on the page
                </label>
                <span class="grow" />
                <Show when={asked() === measured().at}>
                  <span class="fine" role="status">
                    Asked. The answer comes in the conversation.
                  </span>
                </Show>
                <Show when={handed() !== null}>
                  <span class="fine" role="status">
                    It goes along with your next message.
                  </span>
                </Show>
              </div>
              <Show when={askFailed()}>
                <p class="banner danger db-flat" role="alert">
                  <span class="grow">{askFailed()}</span>
                </p>
              </Show>
              <Show when={measured().timeline}>{(line) => <SpeedLine measured={measured()} line={line()} />}</Show>
              <KeepSpeed taskId={props.taskId} result={measured()} />

              <Show when={measured().largest}>
                {(largest) => (
                  <section aria-label="The largest thing on the first screen">
                    <h3 class="api-level">The largest thing on the first screen</h3>
                    <p class="speed-element">
                      <span class="seo-said">{largestWords(largest())}</span>
                      <Place
                        selector={largest().element?.selector ?? null}
                        places={speed().places()}
                        taskId={props.taskId}
                        cwd={props.cwd}
                      />
                    </p>
                  </section>
                )}
              </Show>
              <Show when={measured().shifted.length > 0}>
                <section aria-label="What moved by itself">
                  <h3 class="api-level">
                    What moved by itself <span class="fine">{measured().shifted.length}</span>
                  </h3>
                  <ul class="seo-list speed-moved" aria-label="What moved by itself">
                    <For each={measured().shifted}>
                      {(one) => (
                        <li>
                          <span class="seo-said">
                            <Show when={one.element} fallback="An element that has left the page since">
                              {(element) => (
                                <>
                                  <code class="mono api-name">{speedElementName(element())}</code>
                                  <Show when={element().text}> “{element().text}”</Show>
                                </>
                              )}
                            </Show>{' '}
                            {movedWords(one)}
                          </span>
                          <Place
                            selector={one.element?.selector ?? null}
                            places={speed().places()}
                            taskId={props.taskId}
                            cwd={props.cwd}
                          />
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              </Show>
              <Show when={(measured().tasks?.longest.length ?? 0) > 0}>
                <p class="fine" role="note" aria-label="The longest stretches a script held the page for">
                  The longest stretches a script held the page for, of {measured().tasks!.count} longer than 50 ms:{' '}
                  {measured()
                    .tasks!.longest.map(
                      (task) => `${valueWords('tbt', task.duration)} at ${valueWords('tbt', task.start)}`,
                    )
                    .join(', ')}
                  .
                </p>
              </Show>
              <Show when={measured().weight}>
                {(weight) => (
                  <section aria-label="What the page weighed">
                    <h3 class="api-level">What the page weighed</h3>
                    <p>{weightLine(weight(), measured().base.weight)}, as it came over the network.</p>
                    <table class="speed-weight">
                      <thead>
                        <tr>
                          <th scope="col">Kind</th>
                          <th scope="col">Requests</th>
                          <th scope="col">Weight</th>
                          <Show when={measured().base.weight}>
                            <th scope="col">The base</th>
                          </Show>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={weight().kinds.filter((kind) => kind.requests > 0)}>
                          {(kind) => (
                            <tr>
                              <th scope="row">{kindWords(kind.kind)}</th>
                              <td>{kind.requests}</td>
                              <td>{weightWords(kind.bytes)}</td>
                              <Show when={measured().base.weight}>
                                {(theirs) => (
                                  <td>
                                    {weightWords(theirs().kinds.find((one) => one.kind === kind.kind)?.bytes ?? 0)}
                                  </td>
                                )}
                              </Show>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </section>
                )}
              </Show>
              <section aria-label="The usual causes">
                <h3 class="api-level">
                  The usual causes <span class="fine">{measured().causes.length}</span>
                </h3>
                <Show
                  when={measured().causes.length > 0}
                  fallback={
                    <p class="fine">
                      None of the usual ones was seen: every picture has its room, those below the first screen wait,
                      heavy pictures are in a newer format, the fonts say how to show text meanwhile, and no script or
                      style sheet is waited for before the first paint.
                    </p>
                  }
                >
                  <Causes list={measured().causes} label="The usual causes" />
                </Show>
              </section>
              <Show when={measured().fixed.length > 0}>
                <section aria-label="Mended by this task">
                  <h3 class="api-level">Mended by this task</h3>
                  <p class="fine">The base does these; the page of this task does not.</p>
                  <Causes list={measured().fixed} label="Mended by this task" fixed />
                </section>
              </Show>
              <For each={measured().notes}>
                {(note) => (
                  <p class="notice" role="status">
                    <Marked text={note} />
                  </p>
                )}
              </For>
              <div class="speed-about">
                <h3 class="api-level">How it was measured</h3>
                <p class="fine" role="status" aria-label="How it was measured">
                  {measuredLine(measured())} Measured at {clock(measured().at)}.
                </p>
                <p class="fine" role="status" aria-label="Against the base">
                  {speedBaseLine(measured())}
                </p>
                <p class="fine">{INP_LINE}</p>
                {whatMeasureDoes()}
              </div>
            </>
          );
        }}
      </Show>
      <details class="seo-kept">
        <summary>What the page is compared with</summary>
        <div class="seo-fields">
          <label for={`speed-percent-${props.taskId}`}>The task may be worse than the base by, in percent</label>
          <input
            id={`speed-percent-${props.taskId}`}
            class="field mono"
            type="number"
            min="0"
            max="500"
            step="1"
            value={known()?.percent ?? 10}
            onChange={(event) => void speed().keepPercent(Number(event.currentTarget.value))}
          />
        </div>
        <p class="fine">
          <Show
            when={compares()}
            fallback="No base is known. It is the one the SEO check compares pages with: start the base of the service in Run, or give its address under SEO."
          >
            The base is at <span class="mono">{known()!.base}</span>
            {known()!.baseFrom === 'api' ? ', as Run and the API view have it' : ', as given under SEO'}. A number that
            is worse than the base's by more than this is marked; the next measurement goes by the new allowance.
          </Show>
        </p>
      </details>
    </section>
  );
}
