import { createEffect, createSignal, For, on, onCleanup, onMount, Show, type Accessor, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { core } from '../core/client';
import { createKept, remember } from '../core/kept';
import { frameLabel, FROM_PAGE, TO_PAGE } from '../core/preview';
import { addShown } from '../core/previewState';
import {
  baseLine,
  fetchedLine,
  movedLine,
  pageWithoutScripts,
  placeOf,
  readSeo,
  readSeoKept,
  readStanding,
  robotName,
  SEO_ROBOTS,
  seoBadge,
  seoForAgent,
  seoGroups,
  seoHeadline,
  seoReadLine,
  shareLine,
  taskFromSeo,
  withoutForAgent,
  type SeoFinding,
  type SeoKept,
  type SeoResult,
  type Standing,
} from '../core/seo';
import { openInEditor } from '../core/work';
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

  type Waiter = { from: Window; origin: string; type: string; id?: number; done: (data: unknown) => void };
  const waiters = new Set<Waiter>();
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { source?: string; type?: string; id?: unknown } | null;
    if (!data || data.source !== FROM_PAGE) return;
    for (const waiter of [...waiters]) {
      const mine = event.source === waiter.from && event.origin === waiter.origin && data.type === waiter.type;
      if (!mine || (waiter.id !== undefined && data.id !== waiter.id)) continue;
      waiters.delete(waiter);
      waiter.done(data);
    }
  };
  /** Waits for a page to say something. `null` when it does not in time. */
  const heard = (from: Window, origin: string, type: string, id: number | undefined, patience: number) =>
    new Promise<unknown>((resolve) => {
      const waiter: Waiter = {
        from,
        origin,
        type,
        id,
        done: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
      };
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        resolve(null);
      }, patience);
      waiters.add(waiter);
    });

  let asked = 0;
  /** Asks a page how it stands, once it has come to rest. `null` when it does not answer. */
  const standingOf = async (page: Window, origin: string, rest: number): Promise<Standing | null> => {
    const id = ++asked;
    const answer = heard(page, origin, 'standing', id, rest + 4000);
    page.postMessage({ source: TO_PAGE, type: 'standing', id, wait: rest }, origin);
    return readStanding(await answer, id);
  };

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
    window.addEventListener('message', onMessage);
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
      window.removeEventListener('message', onMessage);
      for (const waiter of [...waiters]) waiter.done(null);
    });
  });

  /** What was found on the page the frame is on now. `null` while that page was not checked yet. */
  const current = () => {
    const [found, frame] = [result(), options.frame()];
    return found && frame && found.path === frame.path ? found : null;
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
    kept,
    checking,
    problem,
    note,
    check: () => checkSoon(0),
    keep,
    forget,
    BaseFrame,
  };
}

/** Where a finding was written: a way into the code when the editor can open it, and plain words when not. */
function Place(props: { finding: SeoFinding; taskId: string; cwd: string }): JSX.Element {
  const place = () => (props.finding.place ? placeOf(props.finding.place, props.cwd) : null);
  const openIt = (path: string) => {
    const at = props.finding.place!;
    go(taskHref(props.taskId, 'code'));
    setTimeout(() => openInEditor(props.taskId, path, at.line ?? undefined, at.column ?? undefined), 0);
  };
  return (
    <span class="seo-place">
      <Show when={place()} fallback={<span class="fine">No file is known</span>}>
        {(known) => (
          <>
            <Show when={props.finding.place!.nearby}>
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
    </span>
  );
}

function Findings(props: { list: SeoFinding[]; taskId: string; cwd: string; label: string }): JSX.Element {
  return (
    <ul class="seo-list" aria-label={props.label}>
      <For each={props.list}>
        {(finding) => (
          <li classList={{ error: finding.level === 'error' }}>
            <span class="tag" data-level={finding.level === 'error' ? 'breaking' : 'careful'}>
              {finding.level === 'error' ? 'Error' : 'Warning'}
            </span>
            <span class="seo-said">
              <Marked text={finding.text} />
              <Show when={finding.element}>
                <code class="mono api-name seo-tag">{finding.element}</code>
              </Show>
            </span>
            <Place finding={finding} taskId={props.taskId} cwd={props.cwd} />
          </li>
        )}
      </For>
    </ul>
  );
}

/**
 * The list the SEO button opens: the findings of the page on show, or, under
 * "Without JavaScript", the page as the server sends it beside what is
 * missing from it.
 */
export function SeoPanel(props: {
  seo: Seo;
  taskId: string;
  /** The folder the task works in, to tell a file of it from one outside. */
  cwd: string;
  /** The address the frames are served from, to find the styles and pictures of the page as sent. */
  origin: string | null;
}): JSX.Element {
  const seo = () => props.seo;
  const [handed, setHanded] = createSignal<string | null>(null);
  /** Whether what the base has too is unfolded. It stays so when the page is checked again. */
  const [beforeOpen, setBeforeOpen] = createSignal(false);
  const without = () => seo().mode() === 'without';
  const badge = () => seoBadge(seo().result());
  const lacks = () => seo().result()?.without?.lacks.length ?? 0;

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
  /** Whether there is anything on show to hand on: a finding, or something missing without JavaScript. */
  const hasAny = (found: SeoResult) => (without() ? (found.without?.lacks.length ?? 0) > 0 : found.findings.length > 0);

  return (
    <section class="seo" aria-label="SEO of the page">
      <div class="db-head">
        <h2 class="api-run-title">
          <Show
            when={seo().result()}
            fallback={seo().checking() ? 'Checking the page' : 'The page was not checked yet'}
          >
            {/* Inside a tag, so that it is said anew when another check of the same page comes to another count. */}
            {(found) => <>{seoHeadline(found())}</>}
          </Show>
        </h2>
        <span class="grow" />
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
        <button type="button" class="btn small ghost" disabled={seo().checking()} onClick={() => seo().check()}>
          {seo().checking() ? 'Checking' : 'Check again'}
        </button>
      </div>
      <Show when={seo().problem()}>
        <p class="banner danger db-flat" role="alert">
          <span class="grow">{seo().problem()}</span>
        </p>
      </Show>
      <Show when={seo().result()}>
        {(found) => (
          <>
            <p class="fine" role="status" aria-label="What was read">
              {seoReadLine(found(), frameLabel(seo().readOn() ?? 0))} {fetchedLine(found())}
              <Show when={found().file}>
                {' '}
                The server sends the file <span class="mono">{found().file}</span> as this page.
              </Show>
              <Show when={seo().note()}> {seo().note()}</Show>
            </p>
            <Show
              when={without()}
              fallback={
                <>
                  <p class="fine" role="status" aria-label="Against the base">
                    {baseLine(found())}
                  </p>
                  <Show when={found().findings.length === 0}>
                    <p class="fine">
                      Looked at by rule: the title and the description, the canonical address, what robots are told,
                      headings, the language and other languages, pictures, the tags for shared links, the viewport and
                      schema.org.
                    </p>
                  </Show>
                  <For each={seoGroups(found()).filter((group) => !group.before)}>
                    {(group) => (
                      <section aria-label={group.name}>
                        <h3 class="api-level">
                          {group.name} <span class="fine">{group.findings.length}</span>
                        </h3>
                        <Show when={group.said}>
                          <p class="fine">{group.said}</p>
                        </Show>
                        <Findings list={group.findings} taskId={props.taskId} cwd={props.cwd} label={group.name} />
                      </section>
                    )}
                  </For>
                  <Show when={found().fixed.length > 0}>
                    <section aria-label="Fixed by this task">
                      <h3 class="api-level">
                        Fixed by this task <span class="fine">{found().fixed.length}</span>
                      </h3>
                      <p class="fine">The base has these; the page of this task has not.</p>
                      <ul class="seo-list fixed" aria-label="Fixed by this task">
                        <For each={found().fixed}>
                          {(finding) => (
                            <li>
                              <span class="tag" data-tone="good">
                                Fixed
                              </span>
                              <span class="seo-said">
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
                          <h3 class="api-level">
                            {group.name} <span class="fine">{group.findings.length}</span>
                          </h3>
                          <span class="fine">{group.said}</span>
                        </summary>
                        <Findings list={group.findings} taskId={props.taskId} cwd={props.cwd} label={group.name} />
                      </details>
                    )}
                  </For>
                  <Show when={found().notAsked.length > 0}>
                    <p class="fine">
                      {found().notAsked.length === 1 ? 'One address' : `${found().notAsked.length} addresses`} on other
                      sites {found().notAsked.length === 1 ? 'was' : 'were'} not asked whether{' '}
                      {found().notAsked.length === 1 ? 'it answers' : 'they answer'}:{' '}
                      <span class="mono">{found().notAsked.slice(0, 3).join(', ')}</span>
                      {found().notAsked.length > 3 ? ' and more' : ''}. Other sites are asked only when you allow it
                      below.
                    </p>
                  </Show>
                </>
              }
            >
              <Show
                when={found().without}
                fallback={
                  <p class="notice" role="status">
                    The page in the frame did not hand itself over as it stands, so there is nothing to set the server's
                    HTML against. What is listed under “As rendered” was read from that HTML alone.
                  </p>
                }
              >
                {(compared) => (
                  <div class="seo-without">
                    <div class="seo-lacks">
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
                      <Show
                        when={compared().lacks.length > 0}
                        fallback={
                          <p class="fine">
                            Nothing is missing without JavaScript: the title and the tags of the head, the headings, the
                            text and the links are all in the HTML the server sends.
                          </p>
                        }
                      >
                        <h3 class="api-level">
                          Missing or different without JavaScript <span class="fine">{compared().lacks.length}</span>
                        </h3>
                        <Findings
                          list={compared().lacks}
                          taskId={props.taskId}
                          cwd={props.cwd}
                          label="Missing or different without JavaScript"
                        />
                      </Show>
                    </div>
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
                  </div>
                )}
              </Show>
            </Show>
            <div class="api-send">
              <button type="button" class="btn small" disabled={!hasAny(found())} onClick={() => show(found())}>
                Show it to the agent
              </button>
              <button
                type="button"
                class="btn small ghost"
                disabled={!hasAny(found())}
                onClick={() => writeTask(found())}
              >
                Write a task from this
              </button>
              <Show when={handed() !== null}>
                <span class="fine" role="status">
                  It goes along with your next message.
                </span>
              </Show>
            </div>
          </>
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
          An address of the published site that the page names (its canonical, itself in another language) is then taken
          for the site's own and asked on this task's service, not out there.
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
          sites, each with a wait of 5 seconds: the picture for shared links and the page in other languages, nothing
          else.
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
    </section>
  );
}
