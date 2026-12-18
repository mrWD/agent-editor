import { createSignal, For, Show, type JSX } from 'solid-js';
import { byFile, fixFilePrompt, many, placeOf, problemsOf, type Problem } from '../core/problems';
import { sendPrompt } from '../core/store';

/** The mark of a problem: a sign for its kind, read out as the word. */
const MARKS: Record<Problem['severity'], string> = { error: '!', warning: '?', info: 'i' };

/**
 * The Problems tab under the code: what the checks and the language servers found wrong,
 * grouped by file, each with its line. A press opens the file there. A file's problems can go to
 * the task's agent with one press, and the list can be narrowed to the errors.
 */
export function ProblemsTab(props: {
  taskId: string;
  onOpen: (path: string, line: number, column?: number) => void;
  /** The task's agent, to ask for a fix. Null when nobody works on the task but the user. */
  agentName: () => string | null;
  /** Whether the agent can take a message now: not while it works on one. */
  canAsk: () => boolean;
  /** Whether a file has changes that are not committed yet. */
  changed: (path: string) => boolean;
}): JSX.Element {
  const all = () => problemsOf(props.taskId);
  const [errorsOnly, setErrorsOnly] = createSignal(false);
  const list = () => (errorsOnly() ? all().filter((problem) => problem.severity === 'error') : all());
  const files = () => byFile(list());
  const count = (severity: Problem['severity']) => all().filter((problem) => problem.severity === severity).length;
  /** The files the user folded away. */
  const [folded, setFolded] = createSignal<ReadonlySet<string>>(new Set());
  const fold = (path: string) =>
    setFolded((was) => {
      const next = new Set(was);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  /** The problem that was opened last, marked in the list. */
  const [opened, setOpened] = createSignal<Problem | null>(null);
  const open = (problem: Problem) => {
    setOpened(problem);
    props.onOpen(problem.path, problem.line, problem.column);
  };
  /** The file whose problems are on their way to the agent, and what went wrong sending them. */
  const [asking, setAsking] = createSignal<string | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const askToFix = (path: string, problems: Problem[]) => {
    setProblem(null);
    setAsking(path);
    void sendPrompt(props.taskId, fixFilePrompt(path, problems))
      .catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)))
      .finally(() => setAsking(null));
  };
  const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

  return (
    <section class="problems" aria-label="Problems">
      <Show
        when={all().length > 0}
        fallback={
          <p class="bottom-note problems-none">
            No problems are known. They show here when a check on the Checks view fails, or when a language server finds
            one in an open file.
          </p>
        }
      >
        <div class="problems-head">
          <strong>{many(all().length, 'problem')}</strong>
          <Show when={count('error') > 0}>
            <span class="problems-errors">{many(count('error'), 'error')}</span>
          </Show>
          <Show when={count('warning') > 0}>
            <span class="problems-warnings">{many(count('warning'), 'warning')}</span>
          </Show>
          <Show when={count('info') > 0}>
            <span class="fine">{many(count('info'), 'note')}</span>
          </Show>
          <span class="fine">in {many(byFile(all()).length, 'file')}</span>
          <span class="grow" />
          <button
            type="button"
            class="btn tiny ghost"
            aria-pressed={errorsOnly()}
            onClick={() => setErrorsOnly(!errorsOnly())}
          >
            Errors only
          </button>
        </div>
        <Show when={problem()}>
          {(said) => (
            <p class="banner danger flush" role="alert">
              {said()}
            </p>
          )}
        </Show>
        <div class="problems-files">
          <Show when={files().length === 0}>
            <p class="fine problems-hidden">No errors. The warnings are hidden while “Errors only” is on.</p>
          </Show>
          <For each={files()}>
            {(file) => (
              <div class="problems-file" role="group" aria-label={file.path}>
                <div class="problems-file-head">
                  <button
                    type="button"
                    class="problems-file-name"
                    aria-expanded={!folded().has(file.path)}
                    title={file.path}
                    onClick={() => fold(file.path)}
                  >
                    <span class="problems-fold" aria-hidden="true">
                      {folded().has(file.path) ? '▸' : '▾'}
                    </span>
                    {nameOf(file.path)}
                  </button>
                  <Show when={props.changed(file.path)}>
                    <span class="fine">not committed</span>
                  </Show>
                  <span class="grow" />
                  <Show when={props.agentName()}>
                    {(agent) => (
                      <button
                        type="button"
                        class="btn tiny ghost problems-ask"
                        disabled={asking() !== null || !props.canAsk()}
                        title={props.canAsk() ? undefined : `${agent()} is working. Ask when its turn ends.`}
                        onClick={() => askToFix(file.path, file.problems)}
                      >
                        Ask {agent()} to fix this file
                      </button>
                    )}
                  </Show>
                </div>
                <Show when={!folded().has(file.path)}>
                  <For each={file.problems}>
                    {(one) => (
                      <button
                        type="button"
                        class="problem"
                        aria-current={opened() === one ? 'true' : undefined}
                        onClick={() => open(one)}
                      >
                        <span class={`problem-mark ${one.severity}`} aria-hidden="true">
                          {MARKS[one.severity]}
                        </span>
                        <span class="problem-text">
                          <span class="sr-only">{one.severity}: </span>
                          {one.message}
                        </span>
                        <span class="mono muted problem-place">
                          {/* The file is said once over its problems; whoever listens hears it with each one. */}
                          <span class="sr-only">{one.path}:</span>
                          {placeOf(one)}
                        </span>
                        <span class="fine problem-from">{one.from}</span>
                      </button>
                    )}
                  </For>
                </Show>
              </div>
            )}
          </For>
        </div>
        <p class="fine problems-foot">From failed checks, and from the language servers of open files.</p>
      </Show>
    </section>
  );
}
