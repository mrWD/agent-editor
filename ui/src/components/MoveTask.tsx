import { createSignal, For, Show, untrack, type JSX } from 'solid-js';
import { ANOTHER_FOLDER, moveAsked as asked, setMoveAsked as setAsked } from '../core/moving';
import { chooseFolder, shellMark } from '../core/shell';
import { addProject, moveTask, projectName, state } from '../core/store';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The dialog that moves a task to another project's folder: see `core/moving`. */
export function MoveTaskDialog(): JSX.Element {
  return (
    <Show when={asked()} keyed>
      {(said) => <Dialog taskId={said.taskId} to={said.to} />}
    </Show>
  );
}

function Dialog(props: { taskId: string; to?: string }): JSX.Element {
  const task = () => state.tasks[props.taskId];
  const others = () => state.projects.filter((project) => project.id !== task()?.info.projectId);
  // Where the choice begins: what was picked before the dialog opened, else the first other project.
  const [to, setTo] = createSignal(
    untrack(() => {
      const said = props.to;
      const known = said === ANOTHER_FOLDER || others().some((project) => project.id === said);
      return said && known ? said : (others()[0]?.id ?? ANOTHER_FOLDER);
    }),
  );
  const [folder, setFolder] = createSignal('');
  const anotherFolder = () => to() === ANOTHER_FOLDER;
  // Only the desktop app has a folder dialog. In a browser the path is typed, and typing works in the app too.
  const hasFolderDialog = shellMark() !== null;
  const [choosing, setChoosing] = createSignal(false);
  const [tell, setTell] = createSignal(true);
  const [discard, setDiscard] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const from = () => projectName(task()?.info.projectId ?? '');
  const working = () => ['running', 'waiting_permission'].includes(task()?.info.state ?? '');
  const close = () => setAsked(null);

  const choose = async () => {
    if (choosing()) return;
    setChoosing(true);
    try {
      // Closing the dialog changes nothing: what was typed stays.
      const picked = await chooseFolder();
      if (picked) {
        setFolder(picked);
        setProblem(null);
      }
    } catch (error) {
      setProblem(message(error));
    } finally {
      setChoosing(false);
    }
  };

  const move = async () => {
    if (anotherFolder() && folder().trim() === '') {
      setProblem('Give the folder to move the task to, for example /Users/you/code/app.');
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      // A folder that is no project yet becomes one; a project's own folder is that project.
      const target = anotherFolder() ? (await addProject(folder().trim())).id : to();
      if (target === task()?.info.projectId) {
        setProblem(`The task works in ${from()} already. Pick another folder.`);
        return;
      }
      await moveTask(props.taskId, target, tell(), discard());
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
                <option value={ANOTHER_FOLDER}>Another folder…</option>
              </select>
            </label>
            <Show when={anotherFolder()}>
              <div class="ask-field">
                <input
                  class="field"
                  type="text"
                  aria-label="Folder to move the task to"
                  placeholder="/Users/you/code/app"
                  value={folder()}
                  disabled={busy()}
                  onInput={(event) => setFolder(event.currentTarget.value)}
                  onKeyDown={(event) => event.key === 'Enter' && void move()}
                />
                <Show when={hasFolderDialog}>
                  <button type="button" class="btn small" disabled={choosing() || busy()} onClick={() => void choose()}>
                    Choose folder
                  </button>
                </Show>
              </div>
            </Show>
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
