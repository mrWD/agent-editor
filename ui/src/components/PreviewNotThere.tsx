import { createSignal, For, Show, type JSX } from 'solid-js';
import { core } from '../core/client';
import type { KindNotThere } from '../core/previewKinds';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * What stands in the place of a kind of preview the project has nothing for: what the kind shows,
 * and what the project must have for it to come by itself. Where the kind also takes a command of
 * the project's own, the command is named right here, and the kind is there from then on.
 */
export function NotThere(props: { taskId: string; about: KindNotThere; onThere: () => void }): JSX.Element {
  const [draft, setDraft] = createSignal('');
  const [problem, setProblem] = createSignal<string | null>(null);
  const [keeping, setKeeping] = createSignal(false);
  const boxId = () => `not-there-${props.taskId}-${props.about.kind}`;
  const keep = async (command: NonNullable<KindNotThere['command']>) => {
    setKeeping(true);
    setProblem(null);
    try {
      await core.request(command.method, { taskId: props.taskId, [command.param]: draft().trim() });
      props.onThere();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setKeeping(false);
    }
  };
  return (
    <div class="center-note not-there" role="region" aria-label={`${props.about.name} is not there yet`}>
      <h2>{props.about.name} has nothing to show for this project yet</h2>
      <p>{props.about.shows}</p>
      <h3>It comes by itself when the project has one of these</h3>
      <ul>
        <For each={props.about.comesWith}>
          {(way) => (
            <li>
              {way.what}
              <Show when={way.such}>
                {' '}
                <span class="fine">
                  Such as <span class="mono">{way.such}</span>.
                </span>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <p class="fine">
        It is looked for in the task’s own copy of the code, so a file the task writes counts at once. Folders of
        dependencies are not looked into.
      </p>
      <Show when={props.about.command}>
        {(command) => (
          <>
            <h3>Or name a command</h3>
            <form
              class="perf-set"
              onSubmit={(event) => {
                event.preventDefault();
                void keep(command());
              }}
            >
              <label class="fine" for={boxId()}>
                {command().label}
              </label>
              <input
                id={boxId()}
                class="field mono"
                type="text"
                placeholder={command().example}
                spellcheck={false}
                value={draft()}
                onInput={(event) => setDraft(event.currentTarget.value)}
              />
              <button type="submit" class="btn small" disabled={draft().trim() === '' || keeping()}>
                Keep
              </button>
            </form>
            <p class="fine">{command().says}</p>
          </>
        )}
      </Show>
      <Show when={problem()}>
        <p class="banner danger" role="alert">
          {problem()}
        </p>
      </Show>
    </div>
  );
}
