import { Show, type JSX } from 'solid-js';
import type { FileProblem } from '../editor/snippetFiles';

/**
 * Said in the line under the code when a file of snippets of the project
 * could not be read whole: which file, and where. The rest of the snippets
 * are offered all the same. A press opens the first file that is named.
 */
export function SnippetProblems(props: { problems: FileProblem[]; onOpen: (path: string) => void }): JSX.Element {
  /** Every problem with its file, a line each: shown to whoever rests the pointer on the words. */
  const all = () => props.problems.map((problem) => `${problem.path}: ${problem.text}`).join('\n');
  return (
    <Show when={props.problems[0]}>
      {(first) => (
        <button type="button" class="snippet-problem" title={all()} onClick={() => props.onOpen(first().path)}>
          {props.problems.length === 1
            ? `A snippet file is broken: ${first().path}`
            : `${props.problems.length} problems in the snippet files`}
        </button>
      )}
    </Show>
  );
}
