import { createSignal, For, Show, type JSX } from 'solid-js';
import {
  callStatus,
  functionChangeWords,
  functionPlace,
  msWords,
  partCount,
  partsWords,
  statusTone,
  timeParts,
  timesWords,
  traceEnv,
  profileChangeWords,
  profileWords,
  samplerEnv,
  type ApiBreakdown,
  type ApiProfile,
  type ProfileChange,
} from '../core/api';
import { core } from '../core/client';
import type { PlanReading } from '../core/database';
import { PlanView } from './DbChecks';
import { Marked } from './PreviewApi';

/**
 * Where the time of one request went, as the service itself measured it: a
 * bar of its own code, the database and other services, what the numbers show
 * by rule, and under them every query and every call.
 */
export function Breakdown(props: { found: ApiBreakdown; taskId: string }): JSX.Element {
  const parts = () => timeParts(props.found);
  const counted = () => props.found.byQuery.some((query) => query.rows !== null);
  /** The plans asked for, by the text of the query: read, or the words of why it could not be. */
  const [plans, setPlans] = createSignal<Record<string, PlanReading | string>>({});
  const [asking, setAsking] = createSignal<string | null>(null);
  /** All of a query: what its plan is asked for and kept by. What a row shows may be cut short. */
  const whole = (query: { text: string; whole?: string }) => query.whole ?? query.text;
  const explain = async (sql: string) => {
    if (asking()) return;
    // A second press puts the plan away.
    if (plans()[sql] !== undefined) {
      setPlans((before) => Object.fromEntries(Object.entries(before).filter(([text]) => text !== sql)));
      return;
    }
    setAsking(sql);
    try {
      const reading = await core.request<PlanReading>('db.explain', { taskId: props.taskId, sql });
      setPlans((before) => ({ ...before, [sql]: reading }));
    } catch (error) {
      setPlans((before) => ({ ...before, [sql]: error instanceof Error ? error.message : String(error) }));
    } finally {
      setAsking(null);
    }
  };
  return (
    <section class="api-trace" aria-label="Where the time went">
      <h3 class="api-run-title">
        Where the time went
        <span class="fine"> {msWords(props.found.total)}, as the service measured</span>
      </h3>
      <div class="api-shares" role="img" aria-label={partsWords(parts())}>
        <For each={parts()}>
          {(part) => <span class="api-share" data-part={part.key} style={{ 'flex-grow': Math.max(part.ms, 0.01) }} />}
        </For>
      </div>
      <ul class="api-parts">
        <For each={parts()}>
          {(part) => (
            <li>
              <span class="api-part-dot" data-part={part.key} />
              <span>{part.label}</span>
              <span class="mono">{msWords(part.ms)}</span>
              <span class="fine">
                {part.share} %{partCount(part) ? ` · ${partCount(part)}` : ''}
              </span>
            </li>
          )}
        </For>
      </ul>
      <Show when={props.found.findings.length > 0}>
        <ul class="api-findings" aria-label="What the numbers show">
          <For each={props.found.findings}>
            {(one) => (
              <li data-kind={one.kind}>
                <Marked text={one.text} />
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={props.found.byQuery.length > 0}>
        <details class="api-more">
          <summary>
            Queries: {props.found.queries} sent, {props.found.byQuery.length + props.found.moreQueries} different
          </summary>
          <div class="api-run-wrap">
            <table class="api-run api-queries">
              <caption class="sr-only">The queries of this request, the longest first</caption>
              <thead>
                <tr>
                  <th scope="col">Query</th>
                  <th scope="col">Times</th>
                  <th scope="col">Time</th>
                  <Show when={counted()}>
                    <th scope="col">Rows</th>
                  </Show>
                  <th scope="col">
                    <span class="sr-only">Its plan</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={props.found.byQuery}>
                  {(query) => (
                    <>
                      <tr>
                        <td class="mono api-query">{query.text}</td>
                        <td class="mono">{timesWords(query)}</td>
                        <td class="mono">{msWords(query.took)}</td>
                        <Show when={counted()}>
                          <td class="mono">{query.rows ?? ''}</td>
                        </Show>
                        <td>
                          <button
                            type="button"
                            class="btn tiny ghost"
                            aria-label={`The plan of: ${query.text}`}
                            aria-expanded={plans()[whole(query)] !== undefined}
                            disabled={asking() !== null}
                            onClick={() => void explain(whole(query))}
                          >
                            {asking() === whole(query) ? 'Asking' : 'Plan'}
                          </button>
                        </td>
                      </tr>
                      <Show when={plans()[whole(query)]}>
                        {(plan) => (
                          <tr class="api-run-under">
                            <td colSpan={counted() ? 5 : 4}>
                              <Show when={typeof plan() !== 'string'} fallback={<p class="soft">{plan() as string}</p>}>
                                <PlanView reading={plan() as PlanReading} />
                              </Show>
                            </td>
                          </tr>
                        )}
                      </Show>
                    </>
                  )}
                </For>
              </tbody>
            </table>
          </div>
          <p class="fine">
            The text of a query comes without its values: that is how the instrumentation gives it.
            <Show when={props.found.moreQueries > 0}> {props.found.moreQueries} more are not listed.</Show>
          </p>
        </details>
      </Show>
      <Show when={props.found.byCall.length > 0}>
        <details class="api-more">
          <summary>Calls to other services: {props.found.called}</summary>
          <div class="api-run-wrap">
            <table class="api-run api-queries">
              <caption class="sr-only">The calls this request made to other services, the longest first</caption>
              <thead>
                <tr>
                  <th scope="col">Address</th>
                  <th scope="col">Answer</th>
                  <th scope="col">Times</th>
                  <th scope="col">Time</th>
                </tr>
              </thead>
              <tbody>
                <For each={props.found.byCall}>
                  {(call) => (
                    <tr>
                      <td class="mono api-query">
                        {call.method} {call.url}
                      </td>
                      <td>
                        <span class="tag mono" data-tone={call.status === null ? 'failed' : statusTone(call.status)}>
                          {callStatus(call)}
                        </span>
                      </td>
                      <td class="mono">{call.times}</td>
                      <td class="mono">{msWords(call.took)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
          <Show when={props.found.moreCalls > 0}>
            <p class="fine">{props.found.moreCalls} more are not listed.</p>
          </Show>
        </details>
      </Show>
    </section>
  );
}

/**
 * Which of the project's own functions a request spent its time in, as the
 * sampler in the service saw it: the heaviest first, each with the time the
 * processor worked in it and the time it only waited.
 */
export function ProfileView(props: { found: ApiProfile }): JSX.Element {
  const listed = () => props.found.functions.filter((one) => one.took > 0 || one.waited > 0);
  const share = (ms: number) => (props.found.window > 0 ? Math.min(100, (ms / props.found.window) * 100) : 0);
  return (
    <section class="api-trace" aria-label="Which of its own code">
      <h3 class="api-run-title">
        Which of its own code
        <span class="fine"> {profileWords(props.found)}</span>
      </h3>
      <Show when={props.found.coarse ?? props.found.rough}>
        {(note) => (
          <p class="fine" role="note">
            {note()}
          </p>
        )}
      </Show>
      <Show when={props.found.findings.length > 0}>
        <ul class="api-findings" aria-label="What the profile shows">
          <For each={props.found.findings}>
            {(one) => (
              <li data-kind={one.kind}>
                <Marked text={one.text} />
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show
        when={listed().length > 0}
        fallback={<p class="soft">No function of the project was on the stack while this request ran.</p>}
      >
        <ol class="api-functions" aria-label="The functions of the project, the heaviest first">
          <For each={listed()}>
            {(one) => (
              <li>
                <span class="mono api-function-name">{one.name}</span>
                <span class="fine mono">{functionPlace(one)}</span>
                <span class="screen-line" aria-hidden="true">
                  <span class="screen-bar api-function-work" style={{ left: '0%', width: `${share(one.took)}%` }} />
                  <span
                    class="screen-bar waiting"
                    style={{ left: `${share(one.took)}%`, width: `${share(one.waited)}%` }}
                  />
                </span>
                <span class="mono screen-took">{msWords(one.took)}</span>
                <span class="fine api-function-waited">{one.waited >= 0.5 ? `waited ${msWords(one.waited)}` : ''}</span>
              </li>
            )}
          </For>
        </ol>
      </Show>
      <p class="fine">
        The processor was at work for {msWords(props.found.processor)} of {msWords(props.found.window)}
        <Show when={props.found.garbage >= 0.5}>
          ; the collector of garbage ran {props.found.collections} times, {msWords(props.found.garbage)} in all
        </Show>
        . The sampler looked {props.found.looks} times. A function is counted while it is the innermost one of the
        project on the stack: its own code and the libraries it called.
        <Show when={props.found.more > 0}> {props.found.more} more functions are not listed.</Show>
      </p>
    </section>
  );
}

/**
 * The functions of the project in one request, at the service that runs the base and at the
 * task's: which became cheaper, which dearer, which are gone and which are new.
 */
export function ProfileAgainstBase(props: { change: ProfileChange; base: string }): JSX.Element {
  return (
    <section class="api-trace" aria-label="Against the base">
      <h3 class="api-run-title">
        Against the base
        <span class="fine"> {profileChangeWords(props.change)}</span>
      </h3>
      <Show
        when={props.change.rows.length > 0}
        fallback={<p class="soft">No function of the project was at work in either of the two.</p>}
      >
        <ol class="api-functions api-compared" aria-label="The functions of the project, the base against the task">
          <For each={props.change.rows}>
            {(one) => (
              <li data-way={one.way}>
                <span class="mono api-function-name">{one.name}</span>
                <span class="fine mono">{functionPlace(one)}</span>
                <span class="mono api-compared-words">{functionChangeWords(one)}</span>
              </li>
            )}
          </For>
        </ol>
      </Show>
      <p class="fine">
        The same request, sent the same number of times to <span class="mono">{props.base}</span>, where the base runs.
        A function is told by its file and its name; the time is the time it was the innermost one of the project at
        work.
        <Show when={props.change.more > 0}> {props.change.more} more functions held still and are not listed.</Show>
      </p>
    </section>
  );
}

/**
 * What to do when the service that runs the base said nothing of a request: it runs without the
 * sampler, and this is what it is started with to have it.
 */
export function BaseSamplerHelp(props: { folder: string; postTo: string; base: string }): JSX.Element {
  return (
    <section class="api-trace" aria-label="Against the base">
      <h3 class="api-run-title">Against the base</h3>
      <p class="fine" role="note">
        The base at <span class="mono">{props.base}</span> answered, and no sampler in it said where the time went. A
        base started in Run has the sampler whenever “Profile Python code” is on there. One started by hand is started
        again with these in its environment; then compare once more.
      </p>
      <pre class="api-body mono" tabindex="0" aria-label="What to start the base with">
        {samplerEnv(props.folder, props.postTo).join('\n')}
      </pre>
    </section>
  );
}

/**
 * How a service is made to say where its time goes: what to start it with.
 * Shown when a request came back and no trace of it did.
 */
export function TraceHelp(props: { tracesTo: string | null; heard: boolean; door?: number | null }): JSX.Element {
  const [inContainer, setInContainer] = createSignal(false);
  return (
    <details class="api-more api-trace-help">
      <summary>Where the time went</summary>
      <Show
        when={props.tracesTo}
        fallback={<p class="fine">This core takes no traces: it does not listen on an address of its own.</p>}
      >
        {(address) => (
          <>
            <p class="soft">
              {props.heard
                ? 'The service sends traces, but none came for this request. It may have gone to another service, or the service does not trace this path.'
                : 'The service sent no trace of this request. Started with OpenTelemetry’s instrumentation and the values below, it says for every request sent from here how long the database took, how long other services took, and how long its own code took. Nothing in the project’s code changes.'}
            </p>
            <pre class="api-body mono" tabindex="0" aria-label="What to start the service with">
              {traceEnv(address(), inContainer(), props.door ?? null).join('\n')}
            </pre>
            <label class="api-set-tick">
              <input
                type="checkbox"
                checked={inContainer()}
                onChange={(event) => setInContainer(event.currentTarget.checked)}
              />
              The service runs in a container
            </label>
            <Show when={inContainer() && props.door}>
              <p class="fine" role="note">
                Docker runs on this computer itself, so a container does not know that name unless it is told. A service
                started in Run is told. One started by hand needs{' '}
                <code class="mono api-name">--add-host host.docker.internal:host-gateway</code>, or in a compose file{' '}
                <code class="mono api-name">extra_hosts: ["host.docker.internal:host-gateway"]</code>.
              </p>
            </Show>
            <p class="fine">
              For a service in Python: add <code class="mono api-name">opentelemetry-distro</code> and{' '}
              <code class="mono api-name">opentelemetry-exporter-otlp-proto-http</code> to its environment, run{' '}
              <code class="mono api-name">opentelemetry-bootstrap -a install</code> once, and put{' '}
              <code class="mono api-name">opentelemetry-instrument</code> before the command that starts it. Other
              languages have their own way to switch the instrumentation on; the values are the same.
            </p>
          </>
        )}
      </Show>
    </details>
  );
}
