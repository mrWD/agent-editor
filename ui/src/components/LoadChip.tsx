import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { taskHref } from '../app/router';
import {
  anyOver,
  batteryNote,
  chipLabel,
  chipText,
  fullest,
  heldHow,
  heldWord,
  load,
  POOL_NAMES,
  processorText,
  releaseTask,
  setImportant,
  standing,
} from '../core/load';
import { state } from '../core/store';

/**
 * The load of the computer in the header: how busy it is and the user's limit, as "72% / 70%",
 * and how many tasks the editor is holding back. A press opens what stands behind the numbers:
 * what each task takes, what is held back and why, and a way to let a task go on.
 *
 * Nothing is shown until the user has set a limit and the core has measured once.
 */
export function LoadChip(): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  let root: HTMLDivElement | undefined;

  onMount(() => {
    // A press anywhere else, or Escape, closes the panel.
    const outside = (event: MouseEvent) => {
      if (open() && root && !root.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && open()) setOpen(false);
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    onCleanup(() => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
    });
  });

  const letGo = (taskId: string) => {
    setProblem(null);
    releaseTask(taskId).catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)));
  };
  const titleOf = (taskId: string) => state.tasks[taskId]?.info.title;
  const important = (taskId: string) => load()?.important.includes(taskId) ?? false;
  const mark = (taskId: string) => {
    setProblem(null);
    setImportant(taskId, !important(taskId)).catch((error: unknown) =>
      setProblem(error instanceof Error ? error.message : String(error)),
    );
  };

  // Read anew wherever it is shown: the core says the load again every few seconds.
  const now = () => load()!;
  // The small bar is the processor's where it has a limit, and memory's where only memory has one.
  const bar = () =>
    processorText(now())
      ? { used: now().busy ?? 0, limit: now().limit ?? 100 }
      : { used: fullest(now())?.used ?? 0, limit: now().memory.limit ?? 100 };
  const panel = () => (
    <section class="load-panel" id="load-panel" aria-label="The load of this computer">
      <Show when={processorText(now())}>
        <p class="load-now">
          <strong class="mono">{now().busy}%</strong> of all processors are busy, averaged over {now().window} s. Your
          limit is <span class="mono">{now().limit}%</span>.
        </p>
      </Show>
      <p class="soft" role="status">
        {standing(now())}
      </p>
      <Show when={batteryNote(now())}>
        <p class="soft">{batteryNote(now())}</p>
      </Show>
      <Show when={processorText(now())}>
        <ul class="load-shares" aria-label="What takes it">
          <For each={now().tasks}>
            {(task) => (
              <li>
                <a href={taskHref(task.taskId)} onClick={() => setOpen(false)}>
                  {task.title}
                </a>
                {/* A task that matters is held back after all the others. */}
                <button
                  type="button"
                  class="btn tiny load-important"
                  aria-pressed={important(task.taskId)}
                  title="An important task is held back after all the others"
                  onClick={() => mark(task.taskId)}
                >
                  Important
                </button>
                <span class="mono">{task.share}%</span>
              </li>
            )}
          </For>
          <li class="other">
            <span>Everything else on this computer</span>
            <span class="mono">{now().other}%</span>
          </li>
        </ul>
      </Show>
      <Show when={now().memory.limit !== null}>
        <For each={now().memory.pools}>
          {(pool) => (
            <>
              <p class="load-now">
                <strong class="mono">{pool.used}%</strong> of {POOL_NAMES[pool.of]} is taken. Your limit is{' '}
                <span class="mono">{now().memory.limit}%</span>.
              </p>
              <ul class="load-shares" aria-label={`What holds ${POOL_NAMES[pool.of]}`}>
                <For each={pool.tasks}>
                  {(task) => (
                    <li>
                      <a href={taskHref(task.taskId)} onClick={() => setOpen(false)}>
                        {task.title}
                      </a>
                      <span class="mono">{task.share}%</span>
                    </li>
                  )}
                </For>
                <li class="other">
                  <span>{pool.of === 'docker' ? 'Everything else in Docker' : 'Everything else on this computer'}</span>
                  <span class="mono">{pool.other}%</span>
                </li>
              </ul>
            </>
          )}
        </For>
      </Show>
      <Show when={now().held.length > 0}>
        <h3 class="load-head">Held back by the editor</h3>
        <ul class="load-held-list" aria-label="Held back by the editor">
          <For each={now().held}>
            {(held) => (
              <li>
                <div class="load-held-what">
                  <a href={taskHref(held.taskId)} onClick={() => setOpen(false)}>
                    {held.title}
                  </a>
                  <span>
                    {heldHow(held)}: {held.why}. Nothing is lost; it is let go when the load falls.
                  </span>
                </div>
                <button type="button" class="btn small" onClick={() => letGo(held.taskId)}>
                  Let it go on
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={now().asked.some((taskId) => titleOf(taskId))}>
        <p class="soft">
          Asked to lighten the load, once:{' '}
          {now()
            .asked.map(titleOf)
            .filter((title) => title)
            .map((title) => `“${title}”`)
            .join(', ')}
        </p>
      </Show>
      <Show when={now().holdingNew}>
        <p class="soft">
          The editor starts nothing new by itself until the load falls
          {now().waiting.length > 0 ? `. Waiting: ${now().waiting.join(', ')}` : ''}. A task you start yourself starts
          all the same.
        </p>
      </Show>
      <Show when={now().stuck}>
        <p class="soft">{now().stuck}</p>
      </Show>
      <Show when={problem()}>
        <p class="fine bad" role="alert">
          {problem()}
        </p>
      </Show>
      <p class="load-foot">
        <a href="#/settings/computer" onClick={() => setOpen(false)}>
          Change the limit in Settings
        </a>
      </p>
    </section>
  );

  return (
    <Show when={chipText(load())}>
      {(text) => (
        <div class="load" ref={root}>
          <button
            type="button"
            class="load-chip"
            classList={{ over: anyOver(now()), holding: now().held.length > 0 }}
            aria-expanded={open()}
            aria-controls="load-panel"
            aria-label={chipLabel(now())}
            title="The load of this computer and your limit"
            onClick={() => setOpen(!open())}
          >
            <span class="load-bar" aria-hidden="true">
              <span class="load-fill" style={{ width: `${Math.min(100, bar().used)}%` }} />
              <span class="load-mark" style={{ left: `${bar().limit}%` }} />
            </span>
            <span class="mono">{text()}</span>
            <Show when={heldWord(now())}>{(word) => <span class="load-held">{word()}</span>}</Show>
          </button>
          <Show when={open()}>{panel()}</Show>
        </div>
      )}
    </Show>
  );
}
