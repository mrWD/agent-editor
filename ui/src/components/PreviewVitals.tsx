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
import { frameLabel, FROM_PAGE, TO_PAGE } from '../core/preview';
import { addShown } from '../core/previewState';
import {
  againstWords,
  goingWords,
  INP_LINE,
  kindWords,
  largestWords,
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
  speedForAgent,
  speedHeadline,
  speedMarks,
  speedPlaceLabel,
  speedPlaces,
  spreadWords,
  taskFromSpeed,
  thresholdWords,
  valueWords,
  weightLine,
  weightWords,
  type Cause,
  type Going,
  type MetricId,
  type ProfileId,
  type SpeedFound,
  type SpeedKnown,
  type SpeedPlace,
  type SpeedResult,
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

/** The panel the Speed button opens: Measure, and what the last measurement of the page on show came to. */
export function SpeedPanel(props: {
  speed: Speed;
  taskId: string;
  /** The folder the task works in, to tell a file of it from one outside. */
  cwd: string;
}): JSX.Element {
  const speed = () => props.speed;
  const [handed, setHanded] = createSignal<string | null>(null);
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
  const row = (measured: SpeedResult, id: MetricId) => {
    const metric = measured.metrics[id];
    if (!metric) return null;
    return { metric, spread: spreadWords(id, metric), against: againstWords(id, metric, measured.percent) };
  };

  return (
    <section class="seo speed" aria-label="Speed of the page">
      <div class="db-head">
        <h2 class="api-run-title">
          <Show when={speed().result()} fallback="The page was not measured yet">
            {(measured) => <>{speedHeadline(measured())}</>}
          </Show>
        </h2>
        <span class="grow" />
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
        <Show
          when={speed().going()}
          fallback={
            <button
              type="button"
              class="btn small"
              disabled={known()?.browser === null || known() === null}
              onClick={() => void speed().measure()}
            >
              Measure
            </button>
          }
        >
          <button type="button" class="btn small ghost" onClick={() => speed().stop()}>
            Stop
          </button>
        </Show>
      </div>
      <p class="fine" role="note" aria-label="What Measure does">
        {measureLine(known(), speed().loads(), compares())}{' '}
        {profiles().find((one) => one.id === speed().profile())?.says}
      </p>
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
        {(measured) => (
          <>
            <p class="fine" role="status" aria-label="How it was measured">
              {measuredLine(measured())} Measured at {clock(measured().at)}.
            </p>
            <p class="fine" role="status" aria-label="Against the base">
              {speedBaseLine(measured())}
            </p>
            <ul class="speed-numbers" aria-label="The numbers">
              <For each={METRICS}>
                {(id) => (
                  <Show
                    when={row(measured(), id)}
                    fallback={
                      <li>
                        <span class="speed-name">{METRIC_WORDS[id].short}</span>
                        <span class="fine">The browser named no such number: the page drew nothing it counts.</span>
                      </li>
                    }
                  >
                    {(shown) => (
                      <li data-rating={shown().metric.rating}>
                        <span class="speed-name">{METRIC_WORDS[id].short}</span>
                        <span class="speed-said">
                          {METRIC_WORDS[id].said('')}
                          <strong>{valueWords(id, shown().metric.median)}</strong>
                          <span class="fine" classList={{ unsteady: !shown().spread.steady }}>
                            {' '}
                            {shown().spread.steady ? `(${shown().spread.text})` : shown().spread.text}
                          </span>
                        </span>
                        <span class="tag speed-rating" data-rating={shown().metric.rating} title={thresholdWords(id)}>
                          {RATING_WORDS[shown().metric.rating]}
                        </span>
                        <Show when={shown().against}>
                          {(against) => (
                            <span class="speed-against" data-tone={against().tone}>
                              {against().text}
                              <Show when={against().doubt}>
                                <span class="fine"> ({against().doubt})</span>
                              </Show>
                            </span>
                          )}
                        </Show>
                      </li>
                    )}
                  </Show>
                )}
              </For>
            </ul>
            <p class="fine">{INP_LINE}</p>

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
                                <td>{weightWords(theirs().kinds.find((one) => one.kind === kind.kind)?.bytes ?? 0)}</td>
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
            <div class="api-send">
              <button
                type="button"
                class="btn small ghost"
                aria-pressed={speed().shown()}
                title="Outlines the largest thing and what moved in the frames, where their pages have them"
                onClick={() => speed().setShown(!speed().shown())}
              >
                Show on the page
              </button>
              <button type="button" class="btn small" onClick={() => show(measured())}>
                Show it to the agent
              </button>
              <button type="button" class="btn small ghost" onClick={() => writeTask(measured())}>
                Write a task from this
              </button>
              <Show when={handed() !== null}>
                <span class="fine" role="status">
                  It goes along with your next message.
                </span>
              </Show>
            </div>
            <KeepSpeed taskId={props.taskId} result={measured()} />
          </>
        )}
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
