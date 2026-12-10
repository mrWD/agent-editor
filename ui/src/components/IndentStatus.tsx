import { Show, type JSX } from 'solid-js';
import { indentWords, type IndentInUse } from '../editor/indent';

/**
 * What the status line under the code says about indentation: which one the
 * file on screen is edited with. Where it comes from, Settings or the file's
 * own text, is in the words when the file goes its own way, and in full for
 * whoever rests the pointer on them.
 */
export function IndentStatus(props: { indent: IndentInUse | undefined }): JSX.Element {
  return (
    <Show when={props.indent}>
      {(indent) => (
        <span class="indent-state" title={indentWords(indent()).why}>
          {indentWords(indent()).text}
        </span>
      )}
    </Show>
  );
}
