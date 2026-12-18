import { createEffect, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js';
import { msWords, requestChangesData, statusTone } from '../core/api';
import { copyText } from '../core/clipboard';
import { core } from '../core/client';
import {
  asSet,
  barOf,
  curlOf,
  fixRequestPrompt,
  foldedEarlier,
  isFailed,
  mostAtOnce,
  realOrigin,
  requestPath,
  requestUrl,
  screenSum,
  servicesAsked,
  wholeSpan,
  type PageRequest,
} from '../core/screen';
import { sendPrompt } from '../core/store';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How many of the last requests are always in view: earlier ones that went well fold into a line. */
const ROOM = 8;

/**
 * What the page on show asked its services for, on one line of time: a person
 * waits for the screen, not for a request. It opens from below the frames. A
 * request that failed says what came back and can go to the agent; the
 * requests of one service are kept as a set, to be sent again the way the
 * page sent them.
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
  /** The agent a failed request goes to, by name. `null` for a task done by hand. */
  agentName: string | null;
  /** Whether the agent can be asked now: not while it works. */
  canAsk: boolean;
  /** Forgets what was noted and loads the page anew, to note one load from its start. */
  onAnew: () => void;
}): JSX.Element {
  const services = () => servicesAsked(props.list);
  const [picked, setPicked] = createSignal('');
  const service = () => services().find((one) => one.origin === picked())?.origin ?? services()[0]?.origin ?? '';
  const [name, setName] = createSignal('');
  const [kept, setKept] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  /** Only the requests that failed are listed. */
  const [onlyFailed, setOnlyFailed] = createSignal(false);
  /** The earlier requests that went well are listed too, not folded into a line. */
  const [allShown, setAllShown] = createSignal(false);
  /** The request that was just copied as curl, or asked about: said on its button for a moment. */
  const [done, setDone] = createSignal<{ key: string; what: 'copied' | 'asked' } | null>(null);
  const keyOf = (one: PageRequest) => `${one.start} ${one.method} ${one.url}`;
  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(doneTimer));
  const span = () => wholeSpan(props.list);
  const failed = () => props.list.filter(isFailed);
  const folded = () => (onlyFailed() || allShown() ? 0 : foldedEarlier(props.list, ROOM));
  const listed = () => (onlyFailed() ? failed() : props.list.slice(folded()));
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
  // A page loaded anew lists from its start: what was folded or said of the last one is not of this one.
  createEffect(
    on(
      () => props.list.length === 0,
      (empty) => {
        if (!empty) return;
        setAllShown(false);
        setDone(null);
      },
      { defer: true },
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
      const writes = requests.filter(requestChangesData).length;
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

  const say = (one: PageRequest, what: 'copied' | 'asked') => {
    setDone({ key: keyOf(one), what });
    clearTimeout(doneTimer);
    doneTimer = setTimeout(() => setDone(null), 2500);
  };
  const copy = async (one: PageRequest) => {
    setProblem(null);
    try {
      await copyText(curlOf(one, props.relay, props.app));
      say(one, 'copied');
    } catch (error) {
      setProblem(said(error));
    }
  };
  const ask = async (one: PageRequest) => {
    setProblem(null);
    const page = props.page.split('#')[0] || '/';
    try {
      say(one, 'asked');
      await sendPrompt(props.taskId, fixRequestPrompt(one, page, requestUrl(one, props.relay, props.app)));
    } catch (error) {
      setDone(null);
      setProblem(said(error));
    }
  };
  const isDone = (one: PageRequest, what: 'copied' | 'asked') => done()?.key === keyOf(one) && done()?.what === what;

  return (
    <section class="screen-requests" aria-label="What the page asked for">
      <div class="screen-head">
        <h2 class="api-run-title">Requests</h2>
        <span class="fine screen-sum">{screenSum(props.list)}</span>
        <Show when={props.list.length > 0}>
          <div class="switcher" role="group" aria-label="Which requests are listed">
            <button type="button" aria-pressed={!onlyFailed()} onClick={() => setOnlyFailed(false)}>
              All <span class="count plain">{props.list.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={onlyFailed()}
              title="Those that got no answer, or an answer of 400 or more"
              onClick={() => setOnlyFailed(true)}
            >
              Failed{' '}
              <span class="count" classList={{ bad: failed().length > 0, plain: failed().length === 0 }}>
                {failed().length}
              </span>
            </button>
          </div>
        </Show>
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
        <Show when={!onlyFailed() || failed().length > 0} fallback={<p class="fine">None of them failed.</p>}>
          <ol class="screen-list" aria-label="The requests, in the order they were sent">
            <Show when={folded() > 0}>
              <li class="screen-earlier">
                <span class="fine">{folded()} earlier requests, all answered</span>
                <button type="button" class="btn tiny ghost" onClick={() => setAllShown(true)}>
                  Show them
                </button>
              </li>
            </Show>
            <For each={listed()}>
              {(one) => (
                <li classList={{ failed: isFailed(one) }}>
                  <div class="screen-row">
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
                        classList={{ waiting: one.took === null, failed: isFailed(one) }}
                        style={{ left: `${barOf(one, span()).left}%`, width: `${barOf(one, span()).width}%` }}
                      />
                    </span>
                    <span class="mono screen-took">{one.took === null ? 'on its way' : msWords(one.took)}</span>
                    <Show when={one.status !== null} fallback={<span class="tag mono"> </span>}>
                      <span class="tag mono" data-tone={one.status === 0 ? 'failed' : statusTone(one.status!)}>
                        {one.status === 0 ? 'no answer' : one.status}
                      </span>
                    </Show>
                  </div>
                  <Show when={isFailed(one)}>
                    <div class="screen-failed">
                      <Show
                        when={one.answer}
                        fallback={
                          <p class="fine">
                            {one.status === 0
                              ? 'Nothing came back: the service did not answer, or the browser stopped the request.'
                              : 'The answer said nothing more.'}
                          </p>
                        }
                      >
                        {(answer) => (
                          <pre
                            class="mono screen-answer"
                            aria-label={`What ${one.method} ${requestPath(one)} was answered`}
                          >
                            {answer()}
                          </pre>
                        )}
                      </Show>
                      <div class="screen-acts">
                        <Show when={props.agentName}>
                          {(agent) => (
                            <button
                              type="button"
                              class="btn tiny primary"
                              disabled={!props.canAsk}
                              title={
                                props.canAsk
                                  ? 'Sends the request, what it was sent with and what came back, and asks for a fix'
                                  : `${agent()} is working. Ask when its turn ends.`
                              }
                              onClick={() => void ask(one)}
                            >
                              {isDone(one, 'asked') ? `Asked ${agent()}` : `Ask ${agent()} to fix`}
                            </button>
                          )}
                        </Show>
                        <button
                          type="button"
                          class="btn tiny ghost"
                          title="The request as a curl command, sent where the app runs, with the headers and body the page sent"
                          onClick={() => void copy(one)}
                        >
                          {isDone(one, 'copied') ? 'Copied as curl' : 'Copy as curl'}
                        </button>
                      </div>
                    </div>
                  </Show>
                </li>
              )}
            </For>
          </ol>
        </Show>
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
      </Show>
      <Show when={problem()}>
        <p class="banner danger db-flat" role="alert">
          <span class="grow">{problem()}</span>
        </p>
      </Show>
    </section>
  );
}
