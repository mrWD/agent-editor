import { createMemo, createSignal, For, Show, type JSX } from 'solid-js';
import {
  fixTestsPrompt,
  foundIn,
  runTests,
  separatorOf,
  standing,
  stopTests,
  tally,
  testsDetails,
  testsHeadline,
  testsOf,
  type Verdict,
  type What,
} from '../core/tests';
import { sendPrompt } from '../core/store';
import { workOf } from '../core/work';
import { ago } from './bits';

/** The drawing of how a test went, by its shape as much as by its colour. */
export function TestSign(props: { state: Verdict['state'] | 'running' }): JSX.Element {
  return (
    <svg class={`test-sign ${props.state}`} viewBox="0 0 14 14" aria-hidden="true">
      <Show when={props.state === 'running'} fallback={<circle cx="7" cy="7" r="5.2" />}>
        <path d="M7 2.5a4.5 4.5 0 1 0 4.5 4.5" />
      </Show>
      <Show when={props.state === 'passed'}>
        <path d="M4.6 7.2 6.3 8.9 9.5 5.4" />
      </Show>
      <Show when={props.state === 'failed'}>
        <path d="M5 5l4 4M9 5l-4 4" />
      </Show>
      <Show when={props.state === 'skipped'}>
        <path d="M4.8 7h4.4" />
      </Show>
    </svg>
  );
}

/** A test is known by its file and its whole name: the same name can stand in two files. */
const keyOf = (test: Verdict) => `${test.path}\n${test.name}`;

/**
 * The Tests tab under the code: a line on how the last run went, with the buttons that run all,
 * the file in front and the failed ones again, and the one that asks the agent to fix them.
 * Under it at the left the failed tests first, each with what went wrong and where, and the
 * others folded away; at the right what the picked test printed, or what the runner printed.
 */
export function TestsTab(props: {
  taskId: string;
  onOpen: (path: string, line: number) => void;
  /** The task's agent, to ask for a fix. Null when nobody works on the task but the user. */
  agentName: () => string | null;
  /** Whether the agent can take a message now: not while it works on one. */
  canAsk: () => boolean;
}): JSX.Element {
  const state = () => testsOf(props.taskId);
  const run = () => state()?.run ?? null;
  const running = () => run()?.state === 'running';
  const tests = () => state()?.tests ?? [];
  const failed = () => tests().filter((test) => test.state === 'failed');
  const others = () => tests().filter((test) => test.state !== 'failed');
  /** What could not be started or sent, in the core's own words. */
  const [problem, setProblem] = createSignal<string | null>(null);
  const said = (error: unknown) => setProblem(error instanceof Error ? error.message : String(error));
  const start = (what: What) => {
    setProblem(null);
    void runTests(props.taskId, what).catch(said);
  };
  const [asking, setAsking] = createSignal(false);
  const askToFix = () => {
    setProblem(null);
    setAsking(true);
    void sendPrompt(props.taskId, fixTestsPrompt(failed()))
      .catch(said)
      .finally(() => setAsking(false));
  };

  /** The test the user picked. Until then, and once it is gone, the first failed one. */
  const [pickedKey, setPickedKey] = createSignal<string | null>(null);
  const picked = createMemo(() => tests().find((test) => keyOf(test) === pickedKey()) ?? failed()[0] ?? null);
  /** Whether the right shows everything the runner printed instead of the picked test. */
  const [whole, setWhole] = createSignal(false);
  const showingTest = () => picked() !== null && !whole();
  const pick = (test: Verdict) => {
    setPickedKey(keyOf(test));
    setWhole(false);
  };

  /** Whether the tests that did not fail are listed, once the user said so. Until then they are when none failed. */
  const [othersShown, setOthersShown] = createSignal<boolean | null>(null);
  const othersOpen = () => othersShown() ?? failed().length === 0;
  const filesOf = (list: Verdict[]) => new Set(list.map((test) => test.path)).size;

  /** The file in front in the code, when it holds tests that can be run. */
  const inFront = () => {
    const path = workOf(props.taskId).shown;
    return path && foundIn(props.taskId, path) ? path : null;
  };
  const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  /** How a listed test stands right now: at work again, or as it last went. */
  const now = (test: Verdict): Verdict['state'] | 'running' =>
    standing(state(), test.path, { ...test, line: 1, endLine: 1, group: false, depth: 0 }, separatorOf(test.path))
      .state === 'running'
      ? 'running'
      : test.state;
  const words = (test: Verdict) => {
    const went = now(test) === 'running' ? 'running' : test.state;
    return test.stale && went !== 'running' ? `${went} before the last change` : went;
  };
  const titleOf = (test: Verdict) => (test.name === '' ? 'The file did not load' : test.name);
  const headline = () => testsHeadline(state());
  const details = () => testsDetails(state(), run() ? ago(run()!.at) : null);

  /** One test in a list: how it went, its name that picks it, what it said and where, and a button that runs it again. */
  const row = (test: Verdict, card: boolean) => (
    <li
      class="test-row"
      classList={{ 'test-card': card, stale: test.stale, picked: showingTest() && picked() === test }}
      data-state={test.state}
    >
      <TestSign state={now(test)} />
      <span class="test-row-text">
        <button
          type="button"
          class="test-name"
          classList={{ mono: test.name !== '' }}
          aria-pressed={showingTest() && picked() === test}
          title="Show what it printed"
          onClick={() => pick(test)}
        >
          <span class="sr-only">{words(test)}: </span>
          {titleOf(test)}
        </button>
        <Show when={test.message !== ''}>
          <span class="test-said"> {test.message}</span>
        </Show>
        <span class="test-where mono">
          {test.path}:{test.line}
          <Show when={test.stale}>
            <span class="test-old"> · before the last change</span>
          </Show>
        </span>
      </span>
      <button
        type="button"
        class="test-again"
        disabled={running()}
        aria-label={test.name === '' ? `Run ${test.path}` : `Run ${test.title}`}
        title={test.name === '' ? 'Run this file again' : 'Run this test again'}
        onClick={() => start(test.name === '' ? { path: test.path } : { path: test.path, name: test.name })}
      >
        <svg viewBox="0 0 14 14" aria-hidden="true">
          <path d="M4.5 3.2v7.6L11 7z" />
        </svg>
      </button>
    </li>
  );

  return (
    <div class="tests" role="group" aria-label="Tests">
      <div class="tests-head">
        <span class="tests-sum" role="status">
          <Show when={headline().sign}>{(sign) => <TestSign state={sign()} />}</Show>
          <span class="tests-sum-words">
            <Show when={headline().words !== ''}>
              <strong>{headline().words}</strong>{' '}
            </Show>
            <span class="fine" title={details() === '' ? undefined : details()}>
              {details()}
            </span>
          </span>
        </span>
        <span class="grow" />
        <Show when={inFront()}>
          {(path) => (
            <button type="button" class="btn tiny ghost" disabled={running()} onClick={() => start({ path: path() })}>
              Run the tests of {nameOf(path())}
            </button>
          )}
        </Show>
        <button type="button" class="btn tiny ghost" disabled={running()} onClick={() => start({})}>
          Run all
        </button>
        <button
          type="button"
          class="btn tiny"
          disabled={running() || (state()?.failed ?? 0) === 0}
          onClick={() => start({ failed: true })}
        >
          Run failed again
        </button>
        <Show when={running()}>
          <button type="button" class="btn tiny" onClick={() => void stopTests(props.taskId).catch(() => {})}>
            Stop
          </button>
        </Show>
        <Show when={props.agentName() && failed().length > 0}>
          <button
            type="button"
            class="btn tiny primary"
            disabled={running() || asking() || !props.canAsk()}
            title={props.canAsk() ? undefined : `${props.agentName()} is working. Ask when its turn ends.`}
            onClick={askToFix}
          >
            Ask {props.agentName()} to fix
          </button>
        </Show>
      </div>
      <Show when={problem() ?? run()?.problem}>
        {(said) => (
          <p class="banner danger flush" role="alert">
            {said()}
          </p>
        )}
      </Show>
      <Show
        when={tests().length > 0 || run()}
        fallback={
          <p class="bottom-note tests-none">
            No test was run yet. In a file of tests each test has a mark beside its first line: press it to run that
            test. Tests that fail are listed here and in Problems.
            <Show when={state() && state()!.runners.length === 0}>
              {' '}
              No runner of tests was found in this project so far: pytest, vitest, jest, cargo and go are known.
            </Show>
          </p>
        }
      >
        <div class="tests-body">
          <div class="tests-list">
            <Show when={failed().length > 0}>
              <h3 class="tests-label">Failed · {failed().length}</h3>
              <ul class="tests-rows" aria-label="Failed tests">
                <For each={failed()}>{(test) => row(test, true)}</For>
              </ul>
            </Show>
            <Show when={others().length > 0}>
              <button
                type="button"
                class="tests-more"
                aria-expanded={othersOpen()}
                onClick={() => setOthersShown(!othersOpen())}
              >
                <span class="tests-fold" aria-hidden="true">
                  {othersOpen() ? '▾' : '▸'}
                </span>
                <TestSign state={others().some((test) => test.state === 'passed') ? 'passed' : 'skipped'} />
                {tally(others())} in {filesOf(others()) === 1 ? '1 file' : `${filesOf(others())} files`}
                <span class="tests-more-word">{othersOpen() ? 'Hide' : 'Show'}</span>
              </button>
              <Show when={othersOpen()}>
                <ul class="tests-rows" aria-label="Tests that did not fail">
                  <For each={others()}>{(test) => row(test, false)}</For>
                </ul>
              </Show>
            </Show>
            <Show when={failed().length > 0}>
              <p class="fine tests-foot">
                Failed tests are also listed in Problems and marked beside their line in the code.
              </p>
            </Show>
          </div>

          <section class="tests-detail" aria-label="What was printed">
            <div class="tests-detail-head">
              <span class="tests-detail-title">
                <Show when={showingTest() ? picked() : null} fallback={<strong>Output of the last run</strong>}>
                  {(test) => (
                    <>
                      <strong title={titleOf(test())}>{titleOf(test())}</strong>
                      <span class="mono fine">
                        {test().path}:{test().line}
                      </span>
                    </>
                  )}
                </Show>
              </span>
              <span class="grow" />
              <Show when={showingTest() ? picked() : null}>
                {(test) => (
                  <button type="button" class="btn tiny ghost" onClick={() => props.onOpen(test().path, test().line)}>
                    Open the test
                  </button>
                )}
              </Show>
              <Show when={picked() && run()}>
                <button type="button" class="btn tiny ghost" aria-pressed={whole()} onClick={() => setWhole(!whole())}>
                  What the runner printed
                </button>
              </Show>
            </div>
            <Show
              when={showingTest() ? picked() : null}
              fallback={
                <Show when={run()} fallback={<p class="fine">Press the name of a test to read what it printed.</p>}>
                  {(last) => (
                    <pre class="check-output tests-printed" role="group" aria-label="What the runner printed">
                      {last().tail === ''
                        ? last()
                            .commands.map((command) => `$ ${command}`)
                            .join('\n')
                        : last().tail}
                    </pre>
                  )}
                </Show>
              }
            >
              {(test) => (
                <pre class="check-output tests-printed" role="group" aria-label={`What ${test().title} printed`}>
                  <Show when={test().message !== ''}>
                    <span class="tests-printed-said">{test().message}</span>
                    {'\n\n'}
                  </Show>
                  {test().detail === ''
                    ? `It ${words(test())}${test().ms === null ? '' : ` in ${test().ms} ms`}. The runner said nothing more about it.`
                    : test().detail}
                </pre>
              )}
            </Show>
          </section>
        </div>
      </Show>
    </div>
  );
}
