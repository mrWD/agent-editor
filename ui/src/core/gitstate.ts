import { createSignal, onCleanup, type Accessor } from 'solid-js';
import { core } from './client';
import { createKept } from './kept';
import { gitState, type GitState } from './store';

export type GitWatch = {
  state: Accessor<GitState | null>;
  /** Why the state cannot be shown, such as a folder without git. */
  problem: Accessor<string | null>;
  reload: () => Promise<void>;
  /** Shows a state the core just returned, without asking again. */
  show: (state: GitState) => void;
};

/**
 * A read that may be asked for again before it is done. Only the newest answer is taken, and
 * whoever asked for an older one waits until the newest is in: after `await ask()` what is shown
 * is never older than the question. (Before, an older question came back at once when a newer one
 * had been asked, and its asker went on with what was read before either.)
 */
export function newestOnly<T>(read: () => Promise<T>, take: (answer: T) => void, fail: (error: unknown) => void) {
  let asked = 0;
  let newest: { id: number; done: Promise<void> } | null = null;
  const ask = (): Promise<void> => {
    const mine = ++asked;
    const done: Promise<void> = read()
      .then(
        (answer) => {
          if (mine === asked) take(answer);
        },
        (error: unknown) => {
          if (mine === asked) fail(error);
        },
      )
      .then(() => (newest && newest.id > mine ? newest.done : undefined));
    newest = { id: mine, done };
    return done;
  };
  /** What is being read now is not to be taken: something newer than it is shown already. */
  const skip = () => {
    asked++;
  };
  return { ask, skip };
}

/**
 * Keeps the git state of one task current while a component is on screen.
 * It is read again whenever the core says the files or the branch changed.
 */
export function watchGit(taskId: string): GitWatch {
  // What was read last time is there at once when the task is opened again; it is read anew behind that.
  const [state, setState] = createKept<GitState | null>(`task:${taskId}:git`, null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const reads = newestOnly(
    () => gitState(taskId),
    (next) => {
      setState(next);
      setProblem(null);
    },
    (error) => {
      setState(null);
      setProblem(error instanceof Error ? error.message : String(error));
    },
  );
  const reload = reads.ask;

  // Several events often arrive together; one read a moment later covers them all.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void reload(), 120);
  };
  const stop = core.onEvent((event) => {
    if ((event.event === 'git.changed' || event.event === 'review.changed') && event.data.taskId === taskId) soon();
    if (event.event === 'link.open') soon();
  });
  // Coming back to the window: another program may have changed or committed files meanwhile.
  window.addEventListener('focus', soon);
  onCleanup(() => {
    clearTimeout(timer);
    stop();
    window.removeEventListener('focus', soon);
  });

  void reload();
  return {
    state,
    problem,
    reload,
    show: (next) => {
      reads.skip();
      setState(next);
      setProblem(null);
    },
  };
}
