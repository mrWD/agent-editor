import { createSignal, For, Show, type JSX } from 'solid-js';
import { moveAsked as asked, setMoveAsked as setAsked } from '../core/moving';
import { moveTask, projectName, state } from '../core/store';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The dialog that moves a task to another project's folder: see `core/moving`. */
export function MoveTaskDialog(): JSX.Element {
  return (
    <Show when={asked()} keyed>
      {(taskId) => <Dialog taskId={taskId} />}
    </Show>
  );
}

function Dialog(props: { taskId: string }): JSX.Element {
  const task = () => state.tasks[props.taskId];
  const others = () => state.projects.filter((project) => project.id !== task()?.info.projectId);
  // The first other project is only where the choice begins.
  const [to, setTo] = createSignal(others()[0]?.id ?? '');
  const [tell, setTell] = createSignal(true);
  const [discard, setDiscard] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const from = () => projectName(task()?.info.projectId ?? '');
  const working = () => ['running', 'waiting_permission'].includes(task()?.info.state ?? '');
  const close = () => setAsked(null);

  const move = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await moveTask(props.taskId, to(), tell(), discard());
      close();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Show when={task()}>
      {(shown) => (
        <>
          <div class="scrim" onClick={close} />
          <section
            class="ask-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Move the task to another folder"
            onKeyDown={(event) => event.key === 'Escape' && (event.stopPropagation(), close())}
          >
            <h2 class="ask-title">Move “{shown().info.title}” to another folder</h2>
            <p class="soft">
              It works in {from()} now. In the folder picked it gets a working copy and a branch of its own; its
              conversation goes with it. Files, changes, terminals and the preview are of that folder from then on.
            </p>
            <label class="ask-field">
              Folder
              <select value={to()} onChange={(event) => setTo(event.currentTarget.value)} disabled={busy()}>
                <For each={others()}>{(project) => <option value={project.id}>{project.name}</option>}</For>
              </select>
            </label>
            <label class="ask-check">
              <input type="checkbox" checked={tell()} onChange={(event) => setTell(event.currentTarget.checked)} />
              Tell the agent now: it goes on working in the new folder at once
            </label>
            <Show when={shown().info.branch}>
              <label class="ask-check">
                <input
                  type="checkbox"
                  checked={discard()}
                  onChange={(event) => setDiscard(event.currentTarget.checked)}
                />
                Throw away what was done in {from()}: its working copy and its branch go, and cannot be got back
              </label>
            </Show>
            <Show when={working()}>
              <p class="banner danger flush" role="alert">
                The agent is working. Stop its turn first, then move the task.
              </p>
            </Show>
            <Show when={problem()}>
              {(said) => (
                <p class="banner danger flush" role="alert">
                  {said()}
                </p>
              )}
            </Show>
            <div class="actions">
              <button
                type="button"
                class="btn small primary"
                classList={{ danger: discard() }}
                disabled={busy() || working() || to() === ''}
                onClick={() => void move()}
              >
                {busy() ? 'Moving' : discard() ? 'Move and throw away' : 'Move'}
              </button>
              <button type="button" class="btn small ghost" onClick={close}>
                Cancel
              </button>
            </div>
          </section>
        </>
      )}
    </Show>
  );
}
