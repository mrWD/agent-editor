import { Match, Switch, type JSX } from 'solid-js';
import type { Place } from '../core/health';

/** What each mark of Health says to a screen reader. */
const SAID: Record<Place['mark'], string> = {
  ok: 'In place',
  missing: 'Missing',
  serious: 'Serious',
  none: 'Not yet',
  reading: 'Reading',
  ignored: 'Ignored',
};

/**
 * The mark at the start of a place of Health: a tick for what is in place, an exclamation mark for what
 * is missing (red when it is serious), a dashed ring for what has nothing to say yet or is ignored, and a dashed
 * ring that turns while the project's files are read.
 */
export function Mark(props: { mark: Place['mark']; label?: string }): JSX.Element {
  return (
    <span class={`health-mark ${props.mark}`} role="img" aria-label={props.label ?? SAID[props.mark]}>
      <Switch>
        <Match when={props.mark === 'ok'}>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 8.5l3 3 6-7" />
          </svg>
        </Match>
        <Match when={props.mark === 'missing' || props.mark === 'serious'}>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 4v4.5M8 11.5v.5" />
          </svg>
        </Match>
      </Switch>
    </span>
  );
}
