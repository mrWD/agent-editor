import { Show, type JSX } from 'solid-js';
import { errorCount, problemCount } from '../core/problems';
import { runCount, runTabWords } from '../core/run';
import { testsOf } from '../core/tests';

/**
 * What the tabs of the panel under the code say after their names: how things stand, so the
 * state shows without opening the tab. "Run · 2 running", "Tests 2 failed", "Problems 4".
 * Each begins with a space, so the name of the tab reads as words: "Tests 2 failed".
 */

/** A prompt and a line: the sign of a terminal, before the name of a shell. */
export function TerminalSign(): JSX.Element {
  return (
    <svg class="bottom-sign" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 4.5l3 3-3 3M8 11.5h5" />
    </svg>
  );
}

/** A chevron pointing down: the panel folds down out of the way. */
export function FoldDownSign(): JSX.Element {
  return (
    <svg class="bottom-sign small" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

/** "2 running" with a green dot, or "1 failed" in red; nothing while nothing runs. */
export function RunTabState(props: { taskId: string }): JSX.Element {
  return (
    <Show when={runTabWords(runCount(props.taskId))}>
      {(said) => (
        <>
          {' '}
          <Show when={said().state === 'running'} fallback={<span class="bottom-pill bad">{said().words}</span>}>
            <span class="bottom-state">
              <span class="bottom-dot up" aria-hidden="true" />
              {said().words}
            </span>
          </Show>
        </>
      )}
    </Show>
  );
}

/** "2 failed" in red, or "running" while a run is under way; nothing when nothing failed. */
export function TestsTabState(props: { taskId: string }): JSX.Element {
  const tests = () => testsOf(props.taskId);
  const failed = () => tests()?.failed ?? 0;
  return (
    <Show
      when={tests()?.run?.state !== 'running'}
      fallback={
        <>
          {' '}
          <span class="bottom-state">running</span>
        </>
      }
    >
      <Show when={failed() > 0}>
        {' '}
        <span class="bottom-pill bad">{failed()} failed</span>
      </Show>
    </Show>
  );
}

/** How many errors and warnings: red with an error among them, amber with warnings alone. */
export function ProblemsTabState(props: { taskId: string }): JSX.Element {
  return (
    <Show when={problemCount(props.taskId) > 0}>
      {' '}
      <span class="bottom-pill" classList={{ bad: errorCount(props.taskId) > 0, warn: errorCount(props.taskId) === 0 }}>
        {problemCount(props.taskId)}
      </span>
    </Show>
  );
}
