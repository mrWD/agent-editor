import { createEffect, createSignal, For, on, Show, type JSX } from 'solid-js';
import { changesData, msWords, statusTone } from '../core/api';
import { core } from '../core/client';
import {
  asSet,
  barOf,
  mostAtOnce,
  realOrigin,
  requestPath,
  screenWords,
  servicesAsked,
  wholeSpan,
  type PageRequest,
} from '../core/screen';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * What the page on show asked its services for, on one line of time: a person
 * waits for the screen, not for a request. The requests of one service are
 * kept as a set, to be sent again the way the page sent them.
 */
export function ScreenRequests(props: {
  taskId: string;
  list: PageRequest[];
  /** The page noted as many requests as it keeps: later ones are not here. */
  full: boolean;
  /** The address the page itself came from, through the relay; and where its app really runs. */
  relay: string | null;
  app: string | null;
  /** The page of the screen, to name the set after. */
  page: string;
  /** Forgets what was noted and loads the page anew, to note one load from its start. */
  onAnew: () => void;
}): JSX.Element {
  const services = () => servicesAsked(props.list);
  const [picked, setPicked] = createSignal('');
  const service = () => services().find((one) => one.origin === picked())?.origin ?? services()[0]?.origin ?? '';
  const [name, setName] = createSignal('');
  const [kept, setKept] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const span = () => wholeSpan(props.list);
  const where = (origin: string) => realOrigin(origin, props.relay, props.app).replace(/^https?:\/\//, '');
  // A name to start from: the page the screen is.
  createEffect(
    on(
      () => props.page,
      (page) => {
        // The page without what it was asked with: that is the screen, the rest is one visit to it.
        if (name() === '') setName(`The screen ${page.split(/[?#]/)[0] || '/'}`);
      },
    ),
  );

  const keep = async () => {
    const requests = asSet(props.list, service());
    setProblem(null);
    setKept(null);
    try {
      await core.request('api.keepSet', {
        taskId: props.taskId,
        name: name().trim(),
        requests,
        together: Math.min(32, Math.max(1, mostAtOnce(props.list.filter((one) => one.url.startsWith(service()))))),
      });
      const writes = requests.filter((one) => changesData(one.method)).length;
      setKept(
        `Kept as “${name().trim()}”: ${requests.length} ${requests.length === 1 ? 'request' : 'requests'} to ${where(service())}${
          writes > 0
            ? `, ${writes} of them ${writes === 1 ? 'changes' : 'change'} data and ${writes === 1 ? 'is' : 'are'} sent only when ticked`
            : ''
        }. Send it from API, under Sets.`,
      );
    } catch (error) {
      setProblem(said(error));
    }
  };

  return (
    <section class="screen-requests" aria-label="What the page asked for">
      <div class="db-head">
        <h2 class="api-run-title">{screenWords(props.list)}</h2>
        <span class="grow" />
        <button
          type="button"
          class="btn small ghost"
          title="Forgets what was noted and loads the page again, to see one load from its start"
          onClick={() => props.onAnew()}
        >
          Load the page anew
        </button>
      </div>
      <Show
        when={props.list.length > 0}
        fallback={
          <p class="fine">
            Every request the page makes with fetch or XMLHttpRequest is noted from the moment it loads: where it went,
            when, how long it took. Use the page, and they are listed here.
          </p>
        }
      >
        <ol class="screen-list" aria-label="The requests, in the order they were sent">
          <For each={props.list}>
            {(one) => (
              <li>
                <span class="api-method mono" data-method={one.method}>
                  {one.method}
                </span>
                <span class="mono screen-path" title={one.url}>
                  {requestPath(one)}
                  <Show when={services().length > 1}>
                    <span class="fine"> {where(/^https?:\/\/[^/]+/.exec(one.url)?.[0] ?? '')}</span>
                  </Show>
                </span>
                <span class="screen-line" aria-hidden="true">
                  <span
                    class="screen-bar"
                    classList={{ waiting: one.took === null, failed: one.status === 0 || (one.status ?? 0) >= 400 }}
                    style={{ left: `${barOf(one, span()).left}%`, width: `${barOf(one, span()).width}%` }}
                  />
                </span>
                <span class="mono screen-took">{one.took === null ? 'on its way' : msWords(one.took)}</span>
                <Show when={one.status !== null} fallback={<span class="tag mono"> </span>}>
                  <span class="tag mono" data-tone={one.status === 0 ? 'failed' : statusTone(one.status!)}>
                    {one.status === 0 ? 'no answer' : one.status}
                  </span>
                </Show>
              </li>
            )}
          </For>
        </ol>
        <Show when={props.full}>
          <p class="fine">The page keeps the first 300 requests: what it asked for after those is not here.</p>
        </Show>
        <form
          class="api-add"
          aria-label="Keep the requests as a set"
          onSubmit={(event) => {
            event.preventDefault();
            void keep();
          }}
        >
          <Show when={services().length > 1}>
            <label class="sr-only" for={`screen-service-${props.taskId}`}>
              Which service
            </label>
            <select
              id={`screen-service-${props.taskId}`}
              class="issue-place mono"
              value={service()}
              onChange={(event) => setPicked(event.currentTarget.value)}
            >
              <For each={services()}>
                {(one) => (
                  <option value={one.origin}>
                    {where(one.origin)} ({one.count})
                  </option>
                )}
              </For>
            </select>
          </Show>
          <label class="sr-only" for={`screen-name-${props.taskId}`}>
            Name of the set
          </label>
          <input
            id={`screen-name-${props.taskId}`}
            class="field grow"
            value={name()}
            onInput={(event) => setName(event.currentTarget.value)}
          />
          <button
            type="submit"
            class="btn small"
            disabled={name().trim() === '' || asSet(props.list, service()).length === 0}
          >
            Keep as a set
          </button>
          <span class="fine">
            The set is sent as the page sent it, so many requests at once, to the task and to the base.
          </span>
        </form>
        <Show when={kept()}>
          <p class="fine" role="status">
            {kept()}
          </p>
        </Show>
        <Show when={problem()}>
          <p class="banner danger db-flat" role="alert">
            <span class="grow">{problem()}</span>
          </p>
        </Show>
      </Show>
    </section>
  );
}
