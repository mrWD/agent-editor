import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { core } from '../core/client';
import {
  closedLine,
  indexBaseLine,
  indexForAgent,
  indexGroups,
  indexHeadline,
  progressLine,
  readIndexState,
  readWalkProgress,
  robotsLine,
  rowAnswer,
  rowCanonical,
  rowClosed,
  sitemapLine,
  taskFromIndexing,
  walkLine,
  type IndexResult,
  type IndexState,
} from '../core/indexing';
import { remember } from '../core/kept';
import { addShown } from '../core/previewState';
import { placeOf, type SeoFinding } from '../core/seo';
import { openInEditor } from '../core/work';
import { KeepIndexing } from './KeepTrue';
import { Marked, TASK_DRAFT } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type Indexing = ReturnType<typeof createIndexing>;

/**
 * The walk through the site of a task, for the list "Indexing" in Checks. The
 * core walks and judges (see `seo::indexing` there) and keeps what it found
 * with the task; this starts and stops the walk, follows how far it is, and
 * holds what the core says. It is made once for the Checks of a task, so the
 * line in the list and the list itself show the same.
 */
export function createIndexing(taskId: string) {
  const [state, setState] = createSignal<IndexState | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);

  const load = async () => {
    try {
      setState(readIndexState(await core.request('indexing.get', { taskId })));
    } catch {
      // An older core that goes through no site: the list then says so when it is opened.
    }
  };
  const act = async (work: () => Promise<unknown>) => {
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(said(error));
    }
    await load();
  };

  onMount(() => {
    void load();
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      // The walk ended; or a service of the task came up or went down, or another address was given
      // for the site (here or under AI search): what is gone through may be another now.
      if (['indexing.changed', 'run.changed', 'site.changed'].includes(event.event)) void load();
      if (event.event === 'indexing.progress') {
        const progress = readWalkProgress(event.data, taskId);
        setState((now) => (now && progress ? { ...now, running: true, progress } : now));
      }
    });
    onCleanup(stop);
  });

  return {
    state,
    problem,
    run: () => act(() => core.request('indexing.run', { taskId })),
    stop: () => act(() => core.request('indexing.stop', { taskId })),
    keep: (change: { service?: string; pages?: number; seconds?: number; outside?: boolean }) =>
      act(() => core.request('indexing.set', { taskId, ...change })),
  };
}

/** A list of findings about a site: the level, what is wrong, and the file and line when one is known. */
export function SiteFindings(props: { list: SeoFinding[]; taskId: string; cwd: string; label: string }): JSX.Element {
  const openIt = (finding: SeoFinding) => {
    const at = finding.place!;
    go(taskHref(props.taskId, 'code'));
    setTimeout(() => openInEditor(props.taskId, placeOf(at, props.cwd).path, at.line ?? undefined), 0);
  };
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
            </span>
            {/* A finding about a line of robots.txt or of the sitemap, when that file is the task's own. */}
            <Show when={finding.place}>
              {(place) => (
                <span class="seo-place">
                  <span class="mono">{placeOf(place(), props.cwd).label}</span>
                  <Show when={placeOf(place(), props.cwd).opens}>
                    <button type="button" class="btn tiny ghost" onClick={() => openIt(finding)}>
                      Open in code
                    </button>
                  </Show>
                </span>
              )}
            </Show>
          </li>
        )}
      </For>
    </ul>
  );
}

/** What a field of a number holds, when it is one a walk can be held to. */
const numberIn = (field: HTMLInputElement) => {
  const typed = Number(field.value);
  return Number.isInteger(typed) && typed > 0 ? typed : null;
};

/**
 * The list "Indexing": what a search robot can find and index of the whole
 * site, the table of its addresses, its robots.txt and its sitemap.
 */
export function IndexingPanel(props: {
  indexing: Indexing;
  taskId: string;
  /** The folder the task works in, to tell a file of it from one outside. */
  cwd: string;
}): JSX.Element {
  const state = () => props.indexing.state();
  const result = () => state()?.result ?? null;
  const [handed, setHanded] = createSignal(false);
  /** Whether what the base has too is unfolded. It stays so when the site is gone through again. */
  const [beforeOpen, setBeforeOpen] = createSignal(false);

  const show = (found: IndexResult) => {
    const made = indexForAgent(found, props.cwd);
    addShown(props.taskId, made.title, made.text);
    setHanded(true);
  };
  const writeTask = (found: IndexResult) => {
    remember(TASK_DRAFT, { ...taskFromIndexing(found, props.cwd), taskId: props.taskId, what: 'found' });
    location.hash = '#/';
  };

  return (
    <>
      <div class="diff-head">
        <h2>Indexing</h2>
        <span class="fine">What a search robot can find and index of the whole site</span>
        <span class="grow" />
        <Show
          when={state()?.running}
          fallback={
            <button type="button" class="btn small" disabled={!state()} onClick={() => void props.indexing.run()}>
              {result() ? 'Go through the site again' : 'Go through the site'}
            </button>
          }
        >
          <button type="button" class="btn small" onClick={() => void props.indexing.stop()}>
            Stop
          </button>
        </Show>
      </div>
      <section class="diff-body check-detail site-check" aria-label="Indexing">
        <Show when={props.indexing.problem() ?? state()?.problem}>
          {(why) => (
            <p class="banner danger flush" role="alert">
              <span class="grow">{why()}</span>
            </p>
          )}
        </Show>
        <Show when={state()?.running}>
          <p class="notice" role="status" aria-label="How far the walk is">
            {progressLine(state()!.progress)}
          </p>
        </Show>
        <Show
          when={result()}
          fallback={
            <Show when={state() && !state()!.running}>
              <p class="diff-note">
                The site was not gone through in this task yet. A walk asks this task's own service for its robots.txt,
                its sitemap and its pages, the way a search robot does, and says what is wrong with them. It asks no
                other site and no model.
              </p>
            </Show>
          }
        >
          {(found) => (
            <>
              <h3 class="api-run-title">{indexHeadline(found())}</h3>
              <p class="fine" role="status" aria-label="How the site was gone through">
                {walkLine(found())}
                <Show when={found().takenForOwn}>
                  {' '}
                  The sitemap names its addresses at <span class="mono">{found().takenForOwn}</span>; they were taken
                  for this site's own and asked here.
                </Show>
              </p>
              <p class="fine" role="status" aria-label="Against the base">
                {indexBaseLine(found())}
              </p>
              <For each={indexGroups(found()).filter((group) => !group.before)}>
                {(group) => (
                  <section aria-label={group.name}>
                    <h3 class="api-level">
                      {group.name} <span class="fine">{group.findings.length}</span>
                    </h3>
                    <SiteFindings list={group.findings} taskId={props.taskId} cwd={props.cwd} label={group.name} />
                  </section>
                )}
              </For>
              <Show when={found().fixed.length > 0}>
                <section aria-label="Fixed by this task">
                  <h3 class="api-level">
                    Fixed by this task <span class="fine">{found().fixed.length}</span>
                  </h3>
                  <p class="fine">The base has these; the site of this task has not.</p>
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
              <For each={indexGroups(found()).filter((group) => group.before)}>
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
                    <SiteFindings list={group.findings} taskId={props.taskId} cwd={props.cwd} label={group.name} />
                  </details>
                )}
              </For>

              <h3 class="api-level">
                Addresses <span class="fine">{found().pages.length}</span>
              </h3>
              {/* Reached with the keyboard too: a wide table scrolls sideways inside it. */}
              <div class="site-table-room" role="group" aria-label="The table of addresses" tabindex="0">
                <table class="site-table">
                  <caption class="map-unseen">
                    Every address that was asked, the ones with something wrong first
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Address</th>
                      <th scope="col">Answer</th>
                      <th scope="col">Canonical</th>
                      <th scope="col">Sitemap</th>
                      <th scope="col">robots.txt</th>
                      <th scope="col">Findings</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={found().pages}>
                      {(row) => (
                        <tr classList={{ bad: row.errors > 0 }}>
                          <th scope="row" class="mono" title={row.title || undefined}>
                            {row.path}
                            <Show when={row.against === 'new'}>
                              {' '}
                              <span class="tag accent">new</span>
                            </Show>
                          </th>
                          <td class="mono">
                            {rowAnswer(row)}
                            <Show when={row.noindex}> · noindex</Show>
                          </td>
                          <td class="mono">{rowCanonical(row)}</td>
                          <td>{row.inSitemap ? 'in it' : 'not in it'}</td>
                          <td>{rowClosed(row)}</td>
                          <td>
                            <Show when={row.errors + row.warnings > 0} fallback={<span class="fine">none</span>}>
                              <Show when={row.errors > 0}>
                                <span class="count bad">{row.errors}</span>{' '}
                              </Show>
                              <Show when={row.warnings > 0}>
                                <span class="count">{row.warnings}</span>
                              </Show>
                            </Show>
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>

              <section aria-label="robots.txt" class="site-part">
                <h3 class="api-level">robots.txt</h3>
                <p class="fine">{robotsLine(found().robots)}</p>
                <Show when={found().robots.text}>
                  <pre class="check-output" aria-label="The robots.txt of the site">
                    {found().robots.text}
                  </pre>
                </Show>
                <Show when={found().robots.standing === 'read'}>
                  <ul class="site-lines" aria-label="What robots.txt closes">
                    <For each={found().robots.closed}>{(one) => <li>{closedLine(one)}</li>}</For>
                  </ul>
                </Show>
              </section>
              <section aria-label="Sitemap" class="site-part">
                <h3 class="api-level">Sitemap</h3>
                <Show
                  when={found().sitemaps.length > 0}
                  fallback={<p class="fine">No sitemap was found: robots.txt names none, and /sitemap.xml is none.</p>}
                >
                  <ul class="site-lines" aria-label="The sitemaps of the site">
                    <For each={found().sitemaps}>{(file) => <li>{sitemapLine(file)}</li>}</For>
                  </ul>
                </Show>
              </section>
              <Show when={found().outside.links > 0}>
                <p class="fine">
                  {found().outside.links === 1
                    ? 'One link leads to another site.'
                    : `${found().outside.links} links lead to other sites.`}{' '}
                  {found().outside.allowed
                    ? `${found().outside.asked} of them were asked whether they answer, without reading what they answer with.`
                    : 'None was asked: other sites are asked only when you allow it below.'}
                </p>
              </Show>
              <div class="api-send">
                <button type="button" class="btn small" onClick={() => show(found())}>
                  Show it to the agent
                </button>
                <button
                  type="button"
                  class="btn small ghost"
                  disabled={found().findings.length === 0}
                  onClick={() => writeTask(found())}
                >
                  Write a task from this
                </button>
                <Show when={handed()}>
                  <span class="fine" role="status">
                    It goes along with your next message.
                  </span>
                </Show>
              </div>
              <KeepIndexing taskId={props.taskId} result={found()} />
            </>
          )}
        </Show>
        <details class="seo-kept" open={state() !== null && !state()!.service}>
          <summary>What is gone through, and how far</summary>
          <div class="seo-fields">
            <label for={`walk-service-${props.taskId}`}>The service of this task that serves the site</label>
            <input
              id={`walk-service-${props.taskId}`}
              class="field mono"
              type="text"
              spellcheck={false}
              placeholder={
                state()?.serviceFrom === 'preview'
                  ? `${state()!.service}, as the Preview has it`
                  : state()?.serviceFrom === 'run'
                    ? `${state()!.service}, as Run started it`
                    : 'localhost:3000'
              }
              value={state()?.serviceFrom === 'here' ? state()!.service : ''}
              onChange={(event) => void props.indexing.keep({ service: event.currentTarget.value.trim() })}
            />
            <label for={`walk-pages-${props.taskId}`}>Stop after this many addresses</label>
            <input
              id={`walk-pages-${props.taskId}`}
              class="field mono"
              type="number"
              min="1"
              max="5000"
              value={state()?.caps.pages ?? 200}
              onChange={(event) => {
                const pages = numberIn(event.currentTarget);
                if (pages !== null) void props.indexing.keep({ pages });
              }}
            />
            <label for={`walk-seconds-${props.taskId}`}>Stop after this many seconds</label>
            <input
              id={`walk-seconds-${props.taskId}`}
              class="field mono"
              type="number"
              min="5"
              max="1800"
              value={state()?.caps.seconds ?? 60}
              onChange={(event) => {
                const seconds = numberIn(event.currentTarget);
                if (seconds !== null) void props.indexing.keep({ seconds });
              }}
            />
          </div>
          <p class="fine">
            Only this service is asked, and the base when one is known: an address on another host is noted and never
            followed. With a base, each of the two walks is held to the same number of addresses and the same time.
          </p>
          <label class="seo-outside">
            <input
              type="checkbox"
              checked={state()?.outside === true}
              onChange={(event) => void props.indexing.keep({ outside: event.currentTarget.checked })}
            />
            Ask other sites whether the links to them answer
          </label>
          <p class="fine">
            Off, no other site is asked anything. On, at most 30 links to other sites are asked whether they answer,
            each once and without its page being read, with a wait of 5 seconds for each, in the time the walk has left
            and 30 seconds at most; a redirect is not followed. The links of llms.txt, in AI search, go by the same
            choice.
          </p>
        </details>
      </section>
    </>
  );
}
