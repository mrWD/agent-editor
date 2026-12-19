import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { go, taskHref } from '../app/router';
import { recall, remember } from '../core/kept';
import { Chip, clock } from '../components/bits';
import { core } from '../core/client';
import {
  fateOf,
  laterFrom,
  linesWords,
  pointWord,
  pointDetail,
  sideBySide,
  thenLines,
  type SideLine,
  type ThenLine,
} from '../core/lookback';
import {
  agentOf,
  gitDiffOver,
  gitFiles,
  listCheckpoints,
  rewindTo,
  type Checkpoint,
  type FileDiff,
  type Span,
  type SpanFile,
  type Task,
} from '../core/store';
import { openInEditor, setWork, workOf } from '../core/work';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const nameOf = (path: string) => path.split(/[\\/]/).pop() ?? path;
const folderOf = (path: string) => path.slice(0, Math.max(0, path.length - nameOf(path).length - 1));

/**
 * Looking back at a task, in three parts that read the same points: a line of the task's points
 * across the top (`LookBackBar`), the files and the code at the chosen point in the middle, with
 * going back to it at the foot (`LookBackView`), and the conversation cut at that point on the
 * right (`LookBackChat`). Nothing is changed by looking.
 */

/** The checkpoints of each task that is being looked back at. */
const [points, setPoints] = createStore<Record<string, { list: Checkpoint[]; git: boolean; problem: string | null }>>(
  {},
);

async function loadPoints(taskId: string) {
  try {
    const found = await listCheckpoints(taskId);
    if (!points[taskId]) setPoints(taskId, { list: [], git: found.git, problem: null });
    setPoints(taskId, { git: found.git, problem: null });
    setPoints(taskId, 'list', reconcile(found.checkpoints, { key: 'n' }));
  } catch (error) {
    setPoints(taskId, { list: [], git: true, problem: message(error) });
  }
}

/** What the user picked for going back. The line of points shows what would be undone by it. */
type Choice = { keepMine: boolean; dropMessages: boolean };
const [choices, setChoices] = createStore<Record<string, Choice>>({});
const choiceOf = (taskId: string): Choice => choices[taskId] ?? { keepMine: true, dropMessages: false };
const choose = (taskId: string, change: Partial<Choice>) => setChoices(taskId, { ...choiceOf(taskId), ...change });

/** The point being looked at, and the ones around it. `index` is -1 at now. */
function lookingAt(taskId: string) {
  const list = () => points[taskId]?.list ?? [];
  const n = () => workOf(taskId).lookBack ?? 0;
  const index = () => list().findIndex((one) => one.n === n());
  return {
    list,
    n,
    index,
    point: () => list()[index()] as Checkpoint | undefined,
    before: () => (index() > 0 ? list()[index() - 1] : undefined),
  };
}

const backToNow = (taskId: string) => setWork(taskId, { lookBack: null });

function Chevron(props: { left?: boolean }): JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      aria-hidden="true"
    >
      <path d={props.left ? 'M10 4L6 8l4 4' : 'M6 4l4 4-4 4'} stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

/**
 * The line of a task's points across the top while the user looks back: every point with its
 * time and what it was, what changed after each and by whom, and what going back to the chosen
 * point would undo. The arrow keys and the two buttons move along it.
 */
export function LookBackBar(props: { task: Task }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  const at = lookingAt(taskId);
  const agent = () => agentOf(props.task);
  let track: HTMLDivElement | undefined;

  const pick = (n: number) => {
    const focused = track?.contains(document.activeElement) ?? false;
    setWork(taskId, { lookBack: n });
    // Moving with the keys while a point has the keyboard: the keyboard moves with it.
    if (focused) queueMicrotask(() => track?.querySelector<HTMLElement>('[aria-current="true"]')?.focus());
  };
  const earlier = () => {
    const list = at.list();
    if (at.index() > 0) pick(list[at.index() - 1]!.n);
    else if (at.index() < 0 && list.length > 0) pick(list[list.length - 1]!.n);
  };
  const later = () => {
    const list = at.list();
    if (at.index() < 0) return;
    pick(at.index() + 1 < list.length ? list[at.index() + 1]!.n : 0);
  };

  onMount(() => {
    void loadPoints(taskId);
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    const stop = core.onEvent((event) => {
      if ((event.event === 'git.changed' || event.event === 'review.changed') && event.data.taskId === taskId)
        void loadPoints(taskId);
    });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
      // Arrows that move a caret, a choice or a terminal are theirs; and nothing moves under something that lies over the task.
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable], .terminal, .cm-editor, [role="tab"], [role="menuitem"], [role="option"], [role="radio"], [role="slider"], [role="tree"]',
        )
      )
        return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      if (event.key === 'ArrowLeft') earlier();
      else later();
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => {
      stop();
      window.removeEventListener('keydown', onKey);
      // The choices for going back last as long as the look back does.
      setChoices(taskId, { keepMine: true, dropMessages: false });
    });
  });

  // The chosen point is kept in view on a long line.
  createEffect(
    on(at.n, () =>
      queueMicrotask(() =>
        track?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }),
      ),
    ),
  );

  const count = () => Math.max(1, at.list().length);
  const place = (index: number) => `${(index / count()) * 100}%`;
  const fate = (one: Checkpoint) => fateOf(one, at.point(), choiceOf(taskId).keepMine);
  /** What changed after a point, in a few words. */
  const stretchWords = (one: Checkpoint) =>
    one.files === 0 ? 'no file changed' : one.files === 1 ? nameOf(one.paths[0] ?? '') : plural(one.files, 'file');
  const stretchTitle = (one: Checkpoint) => {
    if (one.files === 0) return 'Nothing changed in the files after this point';
    const who = one.kind === 'rewind' ? 'Going back' : one.who === 'you' ? 'You' : (agent()?.name ?? 'The agent');
    const more = one.files > one.paths.length ? ` and ${one.files - one.paths.length} more` : '';
    return `${who} changed ${one.paths.join(', ')}${more}`;
  };

  return (
    <section class="lb-bar" aria-labelledby={`lb-title-${taskId}`}>
      <div class="lb-bar-head">
        <svg
          class="lb-mark"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          aria-hidden="true"
        >
          <path
            d="M2.5 8a5.5 5.5 0 105.5-5.5A5.6 5.6 0 004 4.3M3.5 1.8v2.8h2.8M8 5v3l2 1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <h2 id={`lb-title-${taskId}`}>Look back</h2>
        <span class="lb-soft">Nothing is changed by looking</span>
        <Show when={at.point() && at.list().some((one) => fate(one) === 'undone') ? at.point() : undefined}>
          {(point) => (
            <span class="lb-soft lb-legend">
              <span class="lb-swatch" aria-hidden="true" />
              undone if you go back to {clock(point().at)}
            </span>
          )}
        </Show>
        <span class="grow" />
        <span class="lb-soft">← → move between points</span>
        <button
          type="button"
          class="btn tiny lb-step"
          aria-label="Earlier point"
          title="Earlier point (←)"
          disabled={at.list().length === 0 || at.index() === 0}
          onClick={earlier}
        >
          <Chevron left />
        </button>
        <button
          type="button"
          class="btn tiny lb-step"
          aria-label="Later point"
          title="Later point (→)"
          disabled={at.index() < 0}
          onClick={later}
        >
          <Chevron />
        </button>
        <button type="button" class="btn small" onClick={() => backToNow(taskId)}>
          Back to now
        </button>
      </div>

      <Show when={points[taskId]?.problem}>
        <p class="notice danger">{points[taskId]!.problem}</p>
      </Show>
      <Show when={points[taskId] && at.list().length === 0 && !points[taskId]!.problem}>
        <p class="fine lb-none">
          {points[taskId]!.git
            ? 'No points yet. One is kept before every message you send.'
            : 'This task works in a folder without git, so it has no points to go back to.'}
        </p>
      </Show>

      <Show when={at.list().length > 0}>
        <div class="lb-track-scroll">
          <div ref={track} class="lb-track" style={{ 'min-width': `${at.list().length * 132}px` }}>
            <ul class="lb-stretches" aria-label="What changed after each point">
              <For each={at.list()}>
                {(one, index) => (
                  <li
                    class="lb-stretch"
                    classList={{
                      quiet: one.files === 0,
                      undone: fate(one) === 'undone',
                    }}
                    style={{ left: `calc(${place(index())} + 8px)`, width: `calc(${place(1)} - 16px)` }}
                    title={stretchTitle(one)}
                  >
                    <Show when={one.files > 0}>
                      <Show when={one.kind !== 'rewind'} fallback={<span class="lb-went">went back</span>}>
                        <Chip
                          agentId={one.who === 'you' ? 'you' : props.task.info.agentId}
                          short={one.who === 'you' ? 'You' : (agent()?.short ?? '··')}
                          flat
                        />
                      </Show>
                    </Show>
                    <span class="lb-stretch-what">{stretchWords(one)}</span>
                    <Show when={one.added > 0 || one.removed > 0}>
                      <span class="mono lb-count">
                        <Show when={one.added > 0}>
                          <span class="plus">+{one.added}</span>
                        </Show>
                        <Show when={one.removed > 0}>
                          <span class="minus">−{one.removed}</span>
                        </Show>
                      </span>
                    </Show>
                    <Show when={fate(one)}>
                      <span class="sr-only">{fate(one) === 'stays' ? ', stays' : ', would be undone'}</span>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
            <span class="lb-rail" aria-hidden="true" />
            <Show when={at.index() >= 0}>
              <span class="lb-cursor" aria-hidden="true" style={{ left: place(at.index()) }} />
            </Show>
            <div class="lb-ticks" role="group" aria-label={`Points from ${clock(at.list()[0]!.at)} to now`}>
              <For each={at.list()}>
                {(one, index) => (
                  <button
                    type="button"
                    class="lb-tick"
                    classList={{ edit: one.kind === 'edit' }}
                    style={{ left: place(index()) }}
                    aria-current={one.n === at.n() ? 'true' : undefined}
                    aria-label={`${clock(one.at)} ${pointWord(one)}, ${pointDetail(one)}`}
                    title={one.kind === 'message' ? `Before your message: ${one.label}` : undefined}
                    onClick={() => pick(one.n)}
                  >
                    <span class="lb-dot" aria-hidden="true" />
                    {/* The space ends the time in the name the button is read by; it is not drawn. */}
                    <span class="mono lb-time">{`${clock(one.at)} `}</span>
                    <span class="lb-word">{pointWord(one)}</span>
                  </button>
                )}
              </For>
              <button
                type="button"
                class="lb-tick now"
                style={{ left: '100%' }}
                aria-current={at.index() < 0 ? 'true' : undefined}
                aria-label={`${clock(Date.now())} Now, the code you have`}
                onClick={() => pick(0)}
              >
                <span class="lb-dot" aria-hidden="true" />
                <span class="mono lb-time">{`${clock(Date.now())} `}</span>
                <span class="lb-word">Now</span>
              </button>
            </div>
          </div>
        </div>
      </Show>
    </section>
  );
}

/** A file of the chosen point, read for the direction the code is compared in. */
type Since = { plus: number; minus: number; made: boolean; gone: boolean };

/**
 * The middle of the screen while the user looks back: the files that were different at the chosen
 * point, one file's code then beside the code now (or beside the point before), and going back.
 */
export function LookBackView(props: { task: Task }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  const at = lookingAt(taskId);
  const agent = () => agentOf(props.task);
  const name = () => agent()?.name ?? props.task.info.agentId;
  const choice = () => choiceOf(taskId);

  /** Compared with now (what going back would change) or with the point before (what that turn did). */
  const [compare, setCompare] = createSignal<'now' | 'before'>('now');
  const versusBefore = () => compare() === 'before' && at.before() !== undefined;
  /** The files that differ between the point and now: what going back puts back. */
  const [back, setBack] = createSignal<SpanFile[] | null>(null);
  const [backProblem, setBackProblem] = createSignal<string | null>(null);
  /** The files that changed from the point before to this one. */
  const [stretch, setStretch] = createSignal<SpanFile[] | null>(null);
  const [diffs, setDiffs] = createSignal<Record<string, FileDiff | { problem: string }>>({});
  const [chosen, setChosen] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);

  // A memo: the points are read again now and then, and the comparison must not start over each time.
  const span = createMemo((): Span | null => {
    if (at.n() === 0) return null;
    const before = at.before();
    return versusBefore() && before ? `between:${before.n}:${at.n()}` : `checkpoint:${at.n()}`;
  });
  const files = () => (versusBefore() ? stretch() : back());
  const shown = () => {
    const list = files() ?? [];
    return list.find((file) => file.path === chosen()) ?? list[0];
  };
  /** Over "checkpoint:<n>" git compares now with then; the earlier moment is the diff's new side. */
  const since = (file: SpanFile): Since =>
    versusBefore()
      ? { plus: file.added, minus: file.removed, made: file.kind === 'added', gone: file.kind === 'deleted' }
      : { plus: file.removed, minus: file.added, made: file.kind === 'deleted', gone: file.kind === 'added' };
  const yours = () => (back() ?? []).filter((file) => file.yours);

  const loadBack = async () => {
    const n = at.n();
    if (n === 0) return;
    try {
      const listed = await gitFiles(taskId, `checkpoint:${n}`);
      if (n !== at.n()) return;
      setBackProblem(null);
      setBack(remember(`task:${taskId}:back:${n}`, listed.files));
    } catch (error) {
      if (n === at.n()) setBackProblem(message(error));
    }
  };
  const loadStretch = async () => {
    const which = span();
    if (!which?.startsWith('between:')) return;
    try {
      const listed = await gitFiles(taskId, which);
      if (which === span()) setStretch(listed.files);
    } catch (error) {
      if (which === span()) setBackProblem(message(error));
    }
  };
  /** The lines asked for, so a file is asked for once while its answer is on its way. */
  const asked = new Set<string>();
  const loadDiff = async (which: Span, path: string) => {
    const key = `${which}|${path}`;
    asked.add(key);
    try {
      const diff = await gitDiffOver(taskId, path, which);
      setDiffs((now) => ({ ...now, [key]: diff }));
    } catch (error) {
      setDiffs((now) => ({ ...now, [key]: { problem: message(error) } }));
    }
  };

  createEffect(
    on(at.n, (n) => {
      // A point that was looked at before shows its files at once; they are read again behind that.
      setBack(n === 0 ? null : recall<SpanFile[]>(`task:${taskId}:back:${n}`));
      setBackProblem(null);
      setChosen(null);
      setProblem(null);
      void loadBack();
    }),
  );
  createEffect(
    on(span, (which) => {
      setStretch(null);
      if (which?.startsWith('between:')) void loadStretch();
    }),
  );
  // The lines of the file on show are read once for each comparison.
  createEffect(() => {
    const which = span();
    const file = shown();
    if (!which || !file || diffs()[`${which}|${file.path}`] || asked.has(`${which}|${file.path}`)) return;
    void loadDiff(which, file.path);
  });
  onMount(() => {
    const stop = core.onEvent((event) => {
      if ((event.event === 'git.changed' || event.event === 'review.changed') && event.data.taskId === taskId) {
        // The code now has changed: what was compared with it is read again. Two points stay as they were.
        for (const key of [...asked]) if (!key.startsWith('between:')) asked.delete(key);
        setDiffs((now) => Object.fromEntries(Object.entries(now).filter(([key]) => key.startsWith('between:'))));
        void loadBack();
      }
    });
    onCleanup(stop);
  });

  const diff = () => {
    const which = span();
    const file = shown();
    return which && file ? diffs()[`${which}|${file.path}`] : undefined;
  };
  const shownDiff = () => {
    const found = diff();
    return found && 'hunks' in found ? found : null;
  };
  const diffProblem = () => {
    const found = diff();
    return found && 'problem' in found ? found.problem : null;
  };
  const sides = createMemo(() => {
    const found = shownDiff();
    return found ? sideBySide(found, versusBefore() ? 'old' : 'new') : [];
  });

  const working = createMemo(() => ['running', 'waiting_permission'].includes(props.task.info.state));
  const goBack = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await rewindTo(taskId, at.n(), choice());
      backToNow(taskId);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };
  const openFile = (path: string, line?: number) => {
    backToNow(taskId);
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line), 0);
  };

  /** What going back does, in a sentence. */
  const puts = () => {
    const changed = back();
    if (changed === null) return 'Reading what would change.';
    if (changed.length === 0) return 'The code is the same now as it was then: there is nothing to undo.';
    const kept =
      choice().keepMine && yours().length > 0
        ? ` Your own lines in ${yours().length === 1 ? nameOf(yours()[0]!.path) : plural(yours().length, 'file')} stay.`
        : '';
    return `Puts ${plural(changed.length, 'file')} back as ${changed.length === 1 ? 'it was' : 'they were'} then.${kept}`;
  };
  /** The files of the point, the ones with the user's own lines apart, as those can stay. */
  const groups = () => {
    const list = files() ?? [];
    if (versusBefore() || !list.some((file) => file.yours)) return [{ title: null, files: list }];
    return [
      { title: 'Changed since', files: list.filter((file) => !file.yours) },
      { title: 'With lines you wrote', files: list.filter((file) => file.yours) },
    ].filter((group) => group.files.length > 0);
  };
  const filesLine = () => {
    const list = files();
    if (list === null) return 'Reading the files';
    if (versusBefore()) {
      const before = at.before()!;
      return list.length === 0
        ? `Nothing changed from ${clock(before.at)} to this point.`
        : `${list.length === 1 ? 'One' : list.length} changed from ${clock(before.at)}, the point before, to this one.`;
    }
    return list.length === 0
      ? 'Every file is the same as now.'
      : `${list.length === 1 ? 'One differs' : `${list.length} differ`} from now. The rest are the same as now.`;
  };

  return (
    <div class="lb-view">
      <aside class="lb-files" aria-label="Files at the chosen point">
        <h2 class="lb-files-title">{at.point() ? `Files at ${clock(at.point()!.at)}` : 'Files now'}</h2>
        <Show
          when={at.point()}
          fallback={<p class="fine">Pick a point on the line above to see which files were different then.</p>}
        >
          <p class="fine">{filesLine()}</p>
          <Show when={backProblem()}>
            <p class="notice danger">{backProblem()}</p>
          </Show>
          <For each={groups()}>
            {(group) => (
              <div class="lb-file-group" role="group" aria-label={group.title ?? 'Files'}>
                <Show when={group.title}>
                  <span class="lb-group-title">{group.title}</span>
                </Show>
                <For each={group.files}>
                  {(file) => (
                    <button
                      type="button"
                      class="lb-file"
                      aria-current={file.path === shown()?.path ? 'true' : undefined}
                      title={file.path}
                      onClick={() => setChosen(file.path)}
                    >
                      <span class="mono lb-file-name">{nameOf(file.path)}</span>
                      <span class="mono lb-count">
                        <Show when={since(file).plus > 0}>
                          <span class="plus">+{since(file).plus}</span>
                        </Show>
                        <Show when={since(file).minus > 0}>
                          <span class="minus">−{since(file).minus}</span>
                        </Show>
                      </span>
                      <span class="lb-file-where">
                        {[
                          folderOf(file.path),
                          since(file).made ? 'new since' : '',
                          since(file).gone ? 'gone since' : '',
                          !versusBefore() && file.yours ? (choice().keepMine ? 'can stay' : 'goes back too') : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </button>
                  )}
                </For>
              </div>
            )}
          </For>
        </Show>
        <p class="fine lb-files-foot">A point is kept before every message you send and every edit you make by hand.</p>
      </aside>

      <section class="lb-main" aria-label="The code then and now">
        <Show
          when={at.point()}
          fallback={
            <div class="center-note">
              <h2>Looking back</h2>
              <p>
                {points[taskId]?.problem ??
                  (points[taskId]?.git === false
                    ? 'This task works in a folder without git, so it has no points to go back to.'
                    : 'This is the code you have now. Pick an earlier point on the line above to see the code as it was then. Nothing is changed by looking.')}
              </p>
            </div>
          }
        >
          {(point) => (
            <>
              <div class="lb-code">
                <div class="lb-code-head">
                  <Show when={shown()}>
                    {(file) => (
                      <>
                        <span class="mono lb-path">
                          <span class="lb-soft">{folderOf(file().path) ? `${folderOf(file().path)}/` : ''}</span>
                          {nameOf(file().path)}
                        </span>
                        <span class="mono lb-count">
                          <Show when={since(file()).plus > 0}>
                            <span class="plus">+{since(file()).plus}</span>
                          </Show>
                          <Show when={since(file()).minus > 0}>
                            <span class="minus">−{since(file()).minus}</span>
                          </Show>
                        </span>
                        <Show when={since(file()).made}>
                          <span class="fine">{versusBefore() ? 'was made then' : 'was not there then'}</span>
                        </Show>
                        <Show when={since(file()).gone}>
                          <span class="fine">
                            {versusBefore() ? 'was taken out then' : 'was there then, is gone now'}
                          </span>
                        </Show>
                      </>
                    )}
                  </Show>
                  <span class="grow" />
                  <span class="lb-soft" aria-hidden="true">
                    Compare with
                  </span>
                  <div class="switcher lb-compare" role="group" aria-label="Compare with">
                    <button type="button" aria-pressed={!versusBefore()} onClick={() => setCompare('now')}>
                      Now
                    </button>
                    <button
                      type="button"
                      aria-pressed={versusBefore()}
                      disabled={!at.before()}
                      title={
                        at.before()
                          ? `What changed from ${clock(at.before()!.at)} to ${clock(point().at)}`
                          : 'This is the first point'
                      }
                      onClick={() => setCompare('before')}
                    >
                      The point before
                    </button>
                  </div>
                  <Show when={shown() && !versusBefore() && !since(shown()!).gone}>
                    <button
                      type="button"
                      class="btn tiny ghost"
                      onClick={() => openFile(shown()!.path, sides()[0]?.right?.[0])}
                    >
                      Open in the editor
                    </button>
                  </Show>
                </div>

                <Show
                  when={shown()}
                  fallback={
                    <p class="diff-note">
                      {files() === null
                        ? 'Reading'
                        : versusBefore()
                          ? 'Nothing changed in the files from the point before to this one.'
                          : 'Nothing: the code is the same now as it was then.'}
                    </p>
                  }
                >
                  <div class="lb-sides-head">
                    <div>
                      <strong>{versusBefore() ? 'Before' : 'Then'}</strong>
                      <span class="mono lb-then-time">{clock(versusBefore() ? at.before()!.at : point().at)}</span>
                      <span class="lb-soft">
                        {versusBefore() ? 'red was taken out after it' : 'red was taken out since'}
                      </span>
                    </div>
                    <div>
                      <strong>{versusBefore() ? 'Then' : 'Now'}</strong>
                      <span class="mono lb-soft">{clock(versusBefore() ? point().at : Date.now())}</span>
                      <span class="lb-soft">
                        {versusBefore() ? 'green was added by then' : 'green was added since'}
                      </span>
                    </div>
                  </div>
                  <Show when={!diff()}>
                    <p class="diff-note">Reading</p>
                  </Show>
                  <Show when={diffProblem()}>{(text) => <p class="diff-note">{text()}</p>}</Show>
                  <Show when={shownDiff()}>
                    {(found) => (
                      <Show
                        when={!found().binary && sides().length > 0}
                        fallback={
                          <p class="diff-note">
                            {found().binary
                              ? 'This file is not text, or is too large to show line by line.'
                              : shown() && since(shown()!).made
                                ? 'A new, empty file.'
                                : 'Only the file itself changed, not its lines.'}
                          </p>
                        }
                      >
                        <div class="lb-sides mono">
                          <section
                            class="lb-side"
                            aria-label={
                              versusBefore() ? `Before, at ${clock(at.before()!.at)}` : `Then, at ${clock(point().at)}`
                            }
                          >
                            <For each={sides()}>
                              {(hunk) => (
                                <>
                                  <div class="lb-hunk">{linesWords(hunk.left)}</div>
                                  <For each={hunk.rows}>{(row) => <SideRow line={row.left} />}</For>
                                </>
                              )}
                            </For>
                          </section>
                          <section
                            class="lb-side"
                            aria-label={versusBefore() ? `Then, at ${clock(point().at)}` : 'Now'}
                          >
                            <For each={sides()}>
                              {(hunk) => (
                                <>
                                  <div class="lb-hunk">{linesWords(hunk.right)}</div>
                                  <For each={hunk.rows}>{(row) => <SideRow line={row.right} />}</For>
                                </>
                              )}
                            </For>
                          </section>
                        </div>
                      </Show>
                    )}
                  </Show>
                </Show>
              </div>

              <section class="lb-go" aria-label="Going back">
                <div class="lb-go-head">
                  <h2>Go back to {clock(point().at)}?</h2>
                  <span class="lb-go-what">{puts()} Commits are not touched, and going back can be undone.</span>
                </div>
                <div class="lb-go-row">
                  <Show when={yours().length > 0}>
                    <label class="check">
                      <input
                        type="checkbox"
                        checked={choice().keepMine}
                        onChange={(event) => choose(taskId, { keepMine: event.currentTarget.checked })}
                      />
                      Keep my own edits to{' '}
                      <span class="mono">
                        {yours().length === 1 ? nameOf(yours()[0]!.path) : plural(yours().length, 'file')}
                      </span>
                    </label>
                  </Show>
                  <label class="check">
                    <input
                      type="checkbox"
                      checked={choice().dropMessages}
                      onChange={(event) => choose(taskId, { dropMessages: event.currentTarget.checked })}
                    />
                    Also remove the later messages
                  </label>
                  <button
                    type="button"
                    class="btn primary lb-go-button"
                    disabled={busy() || working() || back() === null}
                    onClick={() => void goBack()}
                  >
                    {busy() ? 'Going back' : 'Go back to this point'}
                  </button>
                </div>
                <Show when={choice().dropMessages}>
                  <span class="fine">{name()} is started again and told only what is left of the conversation.</span>
                </Show>
                <Show when={working()}>
                  <p class="notice">{name()} is working. Stop its turn before you go back.</p>
                </Show>
                <Show when={problem()}>
                  <p class="notice danger" role="alert">
                    {problem()}
                  </p>
                </Show>
              </section>
            </>
          )}
        </Show>
      </section>
    </div>
  );
}

/** One line of code on one side of the comparison. */
function SideRow(props: { line: SideLine }): JSX.Element {
  return (
    <div class={`lb-line ${props.line.kind}`}>
      <span class="lb-no">{props.line.no ?? ''}</span>
      <span class="lb-sign" aria-hidden="true">
        {props.line.kind === 'gone' ? '−' : props.line.kind === 'new' ? '+' : ' '}
      </span>
      <span class="lb-src">{props.line.text || ' '}</span>
    </div>
  );
}

/**
 * The right side while the user looks back: the conversation in a few lines, cut at the chosen
 * point. What came after it is dimmed; the conversation itself comes back at now.
 */
export function LookBackChat(props: { task: Task }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  const at = lookingAt(taskId);
  const agent = () => agentOf(props.task);
  const lines = createMemo(() => thenLines(props.task.feed));
  const cut = () => {
    const point = at.point();
    return point ? laterFrom(lines(), point) : lines().length;
  };
  const before = () => lines().slice(0, cut());
  const marked = () => (at.point() ? lines()[cut()] : undefined);
  const after = () => lines().slice(cut() + 1);
  let box: HTMLDivElement | undefined;
  let here: HTMLDivElement | undefined;

  onMount(() => void loadPoints(taskId));
  createEffect(
    on([at.n, () => lines().length], () =>
      queueMicrotask(() => {
        if (here) here.scrollIntoView({ block: 'center' });
        else if (box) box.scrollTop = box.scrollHeight;
      }),
    ),
  );

  /** One line of the conversation. Each is made once: a line that changes is a new line. */
  const lineView = (one: ThenLine): JSX.Element => {
    switch (one.kind) {
      case 'asked':
        return (
          <div class="lb-asked">
            <span class="lb-soft">You asked · {clock(one.at)}</span>
            <p class="lb-bubble">{one.text || 'Your message'}</p>
          </div>
        );
      case 'answer':
        return (
          <p class="lb-answer">
            <Chip agentId={props.task.info.agentId} short={agent()?.short ?? '··'} flat />
            <span>{one.text}</span>
          </p>
        );
      case 'edit':
        return (
          <span class="lb-soft lb-did">
            You edited <span class="mono">{nameOf(one.path)}</span> by hand · {clock(one.at)}
          </span>
        );
      case 'file':
        return (
          <span class="lb-soft lb-did">
            You {one.action} <span class="mono">{nameOf(one.path)}</span>
            {one.to ? (
              <>
                {' '}
                to <span class="mono">{nameOf(one.to)}</span>
              </>
            ) : (
              ''
            )}{' '}
            · {clock(one.at)}
          </span>
        );
      case 'back':
        return (
          <span class="lb-soft lb-did">
            You went back to {clock(one.toAt)} · {clock(one.at)}
          </span>
        );
    }
  };

  return (
    <>
      <div ref={box} class="feed lb-chat" aria-label="The conversation at the point you look at">
        <Show when={lines().length === 0}>
          <p class="fine">Nothing was said in this task yet.</p>
        </Show>
        <For each={before()}>{lineView}</For>
        <Show when={at.point()}>
          {(point) => (
            <>
              <div
                ref={(element) => {
                  here = element;
                  onCleanup(() => {
                    if (here === element) here = undefined;
                  });
                }}
                class="lb-here"
                aria-current="true"
              >
                <span class="lb-here-head">{clock(point().at)} · the code you see is from just before this</span>
                <Show when={marked()} keyed>
                  {lineView}
                </Show>
              </div>
              <Show when={after().length > 0}>
                <div class="lb-later" role="group" aria-label="Later in the chat">
                  <For each={after()}>{lineView}</For>
                </div>
              </Show>
            </>
          )}
        </Show>
      </div>
      <p class="lb-chat-foot">The conversation comes back as it is when you return to now.</p>
    </>
  );
}
