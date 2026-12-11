import { createSignal, For, Show, type JSX } from 'solid-js';
import {
  foundIn,
  runNote,
  runTests,
  separatorOf,
  standing,
  stopTests,
  tally,
  testsOf,
  type Verdict,
  type What,
} from '../core/tests';
import { workOf } from '../core/work';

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

/**
 * The Tests tab under the code: the tests that were run, the failed ones first, each with what
 * went wrong and where; buttons to run every test, the tests of the file in front and the ones
 * that failed; and the end of what the runner printed the last time.
 */
export function TestsTab(props: { taskId: string; onOpen: (path: string, line: number) => void }): JSX.Element {
  const state = () => testsOf(props.taskId);
  const run = () => state()?.run ?? null;
  const running = () => run()?.state === 'running';
  const tests = () => state()?.tests ?? [];
  /** What could not be started, in the core's own words. */
  const [problem, setProblem] = createSignal<string | null>(null);
  const start = (what: What) => {
    setProblem(null);
    void runTests(props.taskId, what).catch((error: unknown) =>
      setProblem(error instanceof Error ? error.message : String(error)),
    );
  };
  /** Whether what the runner printed is unfolded, once the user said so. Until then it is when there is nothing else to read. */
  const [outputShown, setOutputShown] = createSignal<boolean | null>(null);
  const outputOpen = () => outputShown() ?? tests().length === 0;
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

  return (
    <div class="tests" role="group" aria-label="Tests">
      <div class="tests-head">
        <button type="button" class="btn tiny" disabled={running()} onClick={() => start({})}>
          Run all tests
        </button>
        <Show when={inFront()}>
          {(path) => (
            <button type="button" class="btn tiny" disabled={running()} onClick={() => start({ path: path() })}>
              Run the tests of {nameOf(path())}
            </button>
          )}
        </Show>
        <button
          type="button"
          class="btn tiny"
          disabled={running() || (state()?.failed ?? 0) === 0}
          onClick={() => start({ failed: true })}
        >
          Run the failed ones
        </button>
        <Show when={running()}>
          <button type="button" class="btn tiny" onClick={() => void stopTests(props.taskId).catch(() => {})}>
            Stop
          </button>
        </Show>
        <span class="fine" role="status">
          {[tally(tests()), runNote(run())].filter((part) => part !== '').join(' · ')}
        </span>
      </div>
      <Show when={problem() ?? run()?.problem}>
        {(said) => (
          <p class="banner danger flush" role="alert">
            {said()}
          </p>
        )}
      </Show>
      <Show when={tests().length === 0 && !run()}>
        <p class="bottom-note">
          No test was run yet. In a file of tests each test has a mark beside its first line: press it to run that test.
          Tests that fail are listed here and in Problems.
          <Show when={state() && state()!.runners.length === 0}>
            {' '}
            No runner of tests was found in this project so far: pytest, vitest, jest, cargo and go are known.
          </Show>
        </p>
      </Show>
      <For each={tests()}>
        {(test) => (
          <div class="test-line">
            <button
              type="button"
              class="problem test-row"
              classList={{ stale: test.stale }}
              data-state={test.state}
              title={test.detail === '' ? undefined : test.detail}
              onClick={() => props.onOpen(test.path, test.line)}
            >
              <TestSign state={now(test)} />
              <span class="problem-text">
                <span class="sr-only">{words(test)}: </span>
                <span class={test.name === '' ? undefined : 'mono'}>
                  {test.name === '' ? 'The file did not load' : test.name}
                </span>
                <Show when={test.message !== ''}>
                  <span class="test-said"> {test.message}</span>
                </Show>
              </span>
              <span class="mono muted">
                {test.path}:{test.line}
              </span>
              <span class="fine">{test.stale ? `${test.runner}, before the last change` : test.runner}</span>
            </button>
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
          </div>
        )}
      </For>
      <Show when={run()}>
        {(last) => (
          <details class="tests-output" open={outputOpen()}>
            {/* Opened and closed by the user alone: it does not fold away under their eyes when a run ends. */}
            <summary
              onClick={(event) => {
                event.preventDefault();
                setOutputShown(!outputOpen());
              }}
            >
              What the runner printed
            </summary>
            <pre class="check-output" role="group" aria-label="What the runner printed">
              {last().tail === ''
                ? last()
                    .commands.map((command) => `$ ${command}`)
                    .join('\n')
                : last().tail}
            </pre>
          </details>
        )}
      </Show>
    </div>
  );
}
