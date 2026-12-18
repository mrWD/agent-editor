import type { JSX } from 'solid-js';
import type { ShownAs } from '../core/views';

/** The switch between a board and a list, at the head of Home and of Issues. */
export function ShownAsSwitch(props: { value: ShownAs; onChange: (as: ShownAs) => void; what: string }): JSX.Element {
  return (
    <div class="switcher shown-as" role="group" aria-label={`Show the ${props.what} as`}>
      <button type="button" aria-pressed={props.value === 'board'} onClick={() => props.onChange('board')}>
        Board
      </button>
      <button type="button" aria-pressed={props.value === 'list'} onClick={() => props.onChange('list')}>
        List
      </button>
    </div>
  );
}
