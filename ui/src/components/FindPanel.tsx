import {
  createEffect,
  createMemo,
  createSelector,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from 'solid-js';
import { core } from '../core/client';
import {
  askedOf,
  asksFirst,
  countOf,
  fileKey,
  findOf,
  groupsOf,
  keepRows,
  leaveOut,
  outcomeOf,
  planOf,
  previewOf,
  questionOf,
  replaceInProject,
  sameAsked,
  searchNow,
  searchSoon,
  setFind,
  setFolded,
  spokenOf,
  stepTo,
  summaryOf,
  walkOf,
  type FindState,
  type Group,
  type MatchRow,
  type Plan,
} from '../core/find';
import { foundFileItems, matchItems } from '../menus/find';
import { showMenu } from '../menus/show';
import type { Task } from '../core/store';
import { FileIcon } from './FileIcon';
import { Icon, onMac } from './bits';

const baseName = (path: string) => path.split('/').pop() ?? path;
const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How long after files changed on disk the search is made again. Changes come in bursts; one look covers a burst. */
const LOOK_AGAIN_AFTER = 700;

/** The mark in front of a file with matches: it points to the right, and turns down when the matches show. */
const Twisty = (): JSX.Element => (
  <svg
    class="tree-twisty"
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M6 4l4 4-4 4" />
  </svg>
);

/** Two arrows, one each way: one thing put in the place of another. */
const ReplaceMark = (): JSX.Element => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M3 5.5h9M9.5 3l2.5 2.5L9.5 8" />
    <path d="M13 10.5H4M6.5 8 4 10.5 6.5 13" />
  </svg>
);

/**
 * Find in the whole project, in the pane beside the code: what to look for,
 * how, in which files; what was found, file by file; and replacing it.
 *
 * What is typed and what was found is kept per task (see `core/find`), so it
 * is all still here after a look at another file, another view or another task.
 */
export function FindPanel(props: {
  task: Task;
  /** The panel is on screen. */
  shown: boolean;
  /** Counts up each time the search is asked for: the caret then goes to the box, with its text selected. */
  focus: number;
  /** The open files with edits that are not saved. */
  unsaved: string[];
  onOpen: (path: string, line: number, column: number, length: number) => void;
  /** Gives the keyboard back to the code. */
  toEditor: () => void;
  saveAll: () => Promise<void>;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.task.info.id;
  const state = (): FindState => findOf(taskId);
  // Files and matches that did not change stay the rows they were: see `keepRows`.
  const groups = createMemo<Group[]>((before) => keepRows(before, groupsOf(state().found, state().left)), []);
  const count = createMemo(() => countOf(groups()));
  const walk = createMemo(() => walkOf(groups(), state().folded));
  /** The row the keyboard was on last. The tree is one stop for Tab, and this row is it. */
  const [picked, setPicked] = createSignal<string | null>(null);
  const tabStop = createMemo(() => {
    const at = picked();
    return at !== null && walk().includes(at) ? at : (walk()[0] ?? null);
  });
  const isTabStop = createSelector(tabStop);
  /** A replace that waits for a yes. */
  const [asking, setAsking] = createSignal<Plan | null>(null);
  /** What the last replace did, and what it left as it was. */
  const [outcome, setOutcome] = createSignal<{ done: string | null; left: string[] } | null>(null);
  const [busy, setBusy] = createSignal(false);
  let queryEl: HTMLInputElement | undefined;
  let replaceEl: HTMLInputElement | undefined;
  let treeEl: HTMLDivElement | undefined;

  /** What is typed now is what the results on screen were asked with. */
  const current = () => sameAsked(askedOf(state()), state().asked);
  const canReplace = () => state().replacing && current() && !busy() && !state().searching;

  const set = (change: Partial<FindState>, now = false) => {
    setFind(taskId, change);
    setOutcome(null);
    setAsking(null);
    if (now) void searchNow(taskId);
    else searchSoon(taskId);
  };

  // ----- the keyboard -----

  const rowEl = (key: string | null): HTMLElement | null => {
    if (key === null || !treeEl) return null;
    for (const row of treeEl.querySelectorAll<HTMLElement>('[data-key]')) if (row.dataset.key === key) return row;
    return null;
  };
  const focusRow = (key: string | null) => {
    const row = rowEl(key);
    if (!row) return false;
    setPicked(key);
    row.focus();
    row.scrollIntoView({ block: 'nearest' });
    return true;
  };
  const focusQuery = (select = false) => {
    queryEl?.focus();
    if (select) queryEl?.select();
  };
  /** After a row went away the keyboard goes to the row that took its place, or to the box. */
  const focusNear = (index: number) => {
    const next = walk()[Math.min(index, walk().length - 1)] ?? null;
    if (!focusRow(next)) focusQuery();
  };

  // Asked for with the key or from a menu: the caret is in the box, with what is in it selected.
  let focused = 0;
  createEffect(() => {
    if (!props.shown || props.focus === focused) return;
    focused = props.focus;
    queueMicrotask(() => focusQuery(true));
    // The terminal under the code takes the keyboard a frame after the view it is in comes to
    // the front. The search was asked for after that view was, so the search has the last word.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (props.shown && document.activeElement?.closest('.terminal')) focusQuery(true);
      }),
    );
  });

  const groupOf = (key: string) => groups().find((group) => group.key === key);
  const rowOf = (key: string): MatchRow | undefined => {
    for (const group of groups()) for (const row of group.rows) if (row.key === key) return row;
    return undefined;
  };

  const open = (row: MatchRow) => props.onOpen(row.path, row.line, row.from + 1, row.to - row.from);

  const drop = (key: string) => {
    const index = walk().indexOf(key);
    const inTree = Boolean(treeEl?.contains(document.activeElement));
    const group = groupOf(key);
    leaveOut(taskId, group ? { file: group.path } : { match: key });
    if (inTree) focusNear(index);
  };

  const onTreeKey = (event: KeyboardEvent) => {
    const at = event.target instanceof HTMLElement ? (event.target.dataset.key ?? null) : null;
    // A key pressed on a button of a row is the button's.
    if (at === null || event.altKey || event.metaKey || event.ctrlKey) return;
    const group = groupOf(at);
    const row = group ? undefined : rowOf(at);
    const done = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    switch (event.key) {
      case 'ArrowDown':
        done();
        focusRow(stepTo(walk(), at, 1));
        return;
      case 'ArrowUp':
        done();
        // Above the first row is the box the search is typed in.
        if (walk()[0] === at) focusQuery();
        else focusRow(stepTo(walk(), at, -1));
        return;
      case 'Home':
        done();
        focusRow(walk()[0] ?? null);
        return;
      case 'End':
        done();
        focusRow(walk()[walk().length - 1] ?? null);
        return;
      case 'ArrowRight':
        done();
        if (group && state().folded[group.path]) setFolded(taskId, group.path, false);
        else if (group) focusRow(group.rows[0]?.key ?? null);
        return;
      case 'ArrowLeft':
        done();
        if (group && !state().folded[group.path]) setFolded(taskId, group.path, true);
        else if (row) focusRow(fileKey(row.path));
        return;
      case 'Enter':
      case ' ':
        done();
        if (group) setFolded(taskId, group.path, !state().folded[group.path]);
        else if (row) open(row);
        return;
      case 'Delete':
      case 'Backspace':
        done();
        drop(at);
        return;
    }
  };

  const onPanelKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    // A question that waits is answered "no" first; the next press goes back to the code.
    if (asking()) {
      setAsking(null);
      focusQuery();
    } else props.toEditor();
  };

  const onBoxKey = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void searchNow(taskId);
    } else if (event.key === 'ArrowDown' && walk().length > 0) {
      event.preventDefault();
      // Down from the box is the top of the list, wherever the keyboard was in it before.
      focusRow(walk()[0] ?? null);
    }
  };

  // ----- replacing -----

  const run = async (plan: Plan) => {
    const asked = state().asked;
    if (!asked || busy()) return;
    setAsking(null);
    const index = picked() === null ? -1 : walk().indexOf(picked()!);
    const inTree = Boolean(treeEl?.contains(document.activeElement));
    setBusy(true);
    try {
      const done =
        plan.files.length > 0 ? await replaceInProject(taskId, asked, state().replacement, plan.files) : null;
      setOutcome(outcomeOf(done, plan.unsaved));
    } catch (error) {
      setOutcome({ done: null, left: [`Nothing was replaced. ${message(error)}`] });
    } finally {
      // What is left to find is asked for again: the files are other files now.
      await searchNow(taskId);
      setBusy(false);
      if (inTree && index >= 0) focusNear(index);
    }
  };

  /** Replaces the matches of these files. More than one file: the user is asked first. */
  const replace = (of: Group[]) => {
    if (!canReplace()) return;
    const plan = planOf(of, props.unsaved);
    if (plan.files.length === 0 && plan.unsaved.length === 0) return;
    if (asksFirst(plan)) {
      setOutcome(null);
      setAsking(plan);
    } else void run(plan);
  };
  const replaceOne = (row: MatchRow) => {
    const group = groupOf(fileKey(row.path));
    if (group) replace([{ ...group, rows: [row] }]);
  };

  // ----- keeping what is shown true -----

  let lookAgain: ReturnType<typeof setTimeout> | undefined;
  let outOfDate = false;
  const again = () => {
    if (state().query === '' || lookAgain !== undefined) return;
    lookAgain = setTimeout(() => {
      lookAgain = undefined;
      // A replace asks again by itself when it is done.
      if (busy()) return;
      if (props.shown) void searchNow(taskId);
      else outOfDate = true;
    }, LOOK_AGAIN_AFTER);
  };
  onMount(() => {
    // Back at a task whose search was left open: the files may be other files by now.
    if (state().query !== '') void searchNow(taskId);
    const stop = core.onEvent((event) => {
      const about = ['review.changed', 'files.changed', 'files.disk'].includes(event.event);
      if (about && event.data.taskId === taskId) again();
      if (event.event === 'link.open') again();
    });
    onCleanup(stop);
    onCleanup(() => clearTimeout(lookAgain));
  });
  createEffect(
    on(
      () => props.shown,
      (shown) => {
        if (shown && outOfDate) {
          outOfDate = false;
          void searchNow(taskId);
        }
      },
    ),
  );

  // ----- what is drawn -----

  const toggle = (label: string, sign: string, on: () => boolean, flip: () => void): JSX.Element => (
    // The sign is drawn by the style sheet: it is a picture of the switch, not a word of its name.
    <button
      type="button"
      class="find-switch"
      data-sign={sign}
      aria-label={label}
      title={label}
      aria-pressed={on()}
      onClick={flip}
    />
  );

  const problemOf = (field: 'query' | 'include' | 'exclude') => {
    const unreadable = state().unreadable;
    return unreadable && unreadable.field === field ? unreadable.problem : null;
  };
  const problemId = (field: string) => `find-${taskId}-${field}-problem`;
  const problemLine = (field: 'query' | 'include' | 'exclude'): JSX.Element => (
    <Show when={problemOf(field)}>
      <p class="find-problem" id={problemId(field)} role="alert">
        {problemOf(field)}
      </p>
    </Show>
  );

  const matchMenu = (event: MouseEvent, row: MatchRow) =>
    showMenu(
      event,
      matchItems(row, props.task.info.cwd, {
        open: () => open(row),
        replace: canReplace() ? () => replaceOne(row) : undefined,
        leaveOut: () => drop(row.key),
      }),
      `Line ${row.line} of ${row.path}`,
    );
  const fileMenu = (event: MouseEvent, group: Group) =>
    showMenu(
      event,
      foundFileItems(group.path, props.task.info.cwd, {
        open: () => group.rows[0] && open(group.rows[0]),
        replace: canReplace() ? () => replace([group]) : undefined,
        leaveOut: () => drop(group.key),
      }),
      group.path,
    );

  /**
   * A row is read aloud by the words kept for a screen reader, not by what is drawn: the drawing
   * is cut to the width of the pane, and its buttons are also in the row's menu and on the keys.
   */
  const matchRow = (row: MatchRow): JSX.Element => {
    const shown = previewOf(row);
    return (
      <div
        role="treeitem"
        aria-level="2"
        class="find-match"
        tabindex={isTabStop(row.key) ? 0 : -1}
        data-key={row.key}
        data-path={row.path}
        onFocus={() => setPicked(row.key)}
        onClick={() => open(row)}
        onContextMenu={(event) => matchMenu(event, row)}
      >
        <span class="sr-only">{spokenOf(row)}</span>
        <span class="find-line" aria-hidden="true">
          <span class="find-text">
            {shown.before}
            <mark>{shown.match}</mark>
            {shown.after}
          </span>
          <span class="find-at">{row.line}</span>
          <span class="find-actions">
            <Show when={canReplace()}>
              <button
                type="button"
                tabindex="-1"
                aria-label="Replace this match"
                title="Replace"
                onClick={(event) => {
                  // The press is the button's alone: the row under it is not opened as well.
                  event.stopPropagation();
                  replaceOne(row);
                }}
              >
                <ReplaceMark />
              </button>
            </Show>
            <button
              type="button"
              tabindex="-1"
              aria-label="Leave this line out of the list"
              title="Leave it out of the list"
              onClick={(event) => {
                event.stopPropagation();
                drop(row.key);
              }}
            >
              <Icon.Close />
            </button>
          </span>
        </span>
      </div>
    );
  };

  /** A file and, under it, its matches. The rows of a tree stand one after another; their level says which is whose. */
  const fileGroup = (group: Group): JSX.Element => {
    const folded = () => Boolean(state().folded[group.path]);
    return (
      <>
        <div
          role="treeitem"
          aria-level="1"
          aria-expanded={!folded()}
          class="find-file"
          tabindex={isTabStop(group.key) ? 0 : -1}
          data-key={group.key}
          data-path={group.path}
          onFocus={() => setPicked(group.key)}
          onClick={() => setFolded(taskId, group.path, !folded())}
          onContextMenu={(event) => fileMenu(event, group)}
        >
          <span class="sr-only">
            {group.path}, {group.rows.length} {group.rows.length === 1 ? 'result' : 'results'}
          </span>
          <span class="find-line" aria-hidden="true">
            <Twisty />
            <FileIcon path={group.path} />
            <span class="find-name" title={group.path}>
              {baseName(group.path)}
            </span>
            <span class="find-folder">{folderOf(group.path)}</span>
            <span class="find-count">{group.rows.length}</span>
            <span class="find-actions">
              <Show when={canReplace()}>
                <button
                  type="button"
                  tabindex="-1"
                  aria-label={`Replace all in ${group.path}`}
                  title="Replace all in this file"
                  onClick={(event) => {
                    event.stopPropagation();
                    replace([group]);
                  }}
                >
                  <ReplaceMark />
                </button>
              </Show>
              <button
                type="button"
                tabindex="-1"
                aria-label={`Leave ${group.path} out of the list`}
                title="Leave the file out of the list"
                onClick={(event) => {
                  event.stopPropagation();
                  drop(group.key);
                }}
              >
                <Icon.Close />
              </button>
            </span>
          </span>
        </div>
        <Show when={!folded()}>
          <For each={group.rows}>{matchRow}</For>
        </Show>
      </>
    );
  };

  /** How many matches and files were left out of the list by hand. */
  const leftOut = () => state().left.files.length + state().left.matches.length;
  const named = () => state().asked !== null && (state().asked!.include !== '' || state().asked!.exclude !== '');

  return (
    <div class="find" role="search" aria-label="Find in the project" onKeyDown={onPanelKey}>
      <div class="find-row">
        <input
          ref={queryEl}
          class="find-box"
          type="text"
          aria-label="Find in the project"
          placeholder="Find in the project"
          spellcheck={false}
          autocomplete="off"
          autocapitalize="off"
          value={state().query}
          aria-invalid={problemOf('query') ? 'true' : undefined}
          aria-describedby={problemOf('query') ? problemId('query') : undefined}
          onInput={(event) => set({ query: event.currentTarget.value })}
          onKeyDown={onBoxKey}
        />
      </div>
      <div class="find-row">
        {toggle(
          'Match the letter case',
          'Aa',
          () => state().matchCase,
          () => set({ matchCase: !state().matchCase }, true),
        )}
        {toggle(
          'Whole words only',
          'ab',
          () => state().wholeWord,
          () => set({ wholeWord: !state().wholeWord }, true),
        )}
        {toggle(
          'Regular expression',
          '.*',
          () => state().regex,
          () => set({ regex: !state().regex }, true),
        )}
        <span class="grow" />
        <button
          type="button"
          class="seg"
          aria-expanded={state().replacing}
          onClick={() => {
            setFind(taskId, { replacing: !state().replacing });
            // Asked for, the box is where the next keys go.
            if (state().replacing) queueMicrotask(() => replaceEl?.focus());
          }}
        >
          Replace
        </button>
        <button
          type="button"
          class="seg"
          aria-expanded={state().naming}
          title="Name the files to read, or the ones to leave out"
          onClick={() => setFind(taskId, { naming: !state().naming })}
        >
          Files
        </button>
      </div>
      {problemLine('query')}

      <Show when={state().replacing}>
        <div class="find-row">
          <input
            class="find-box"
            type="text"
            ref={replaceEl}
            aria-label="Replace with"
            placeholder="Replace with"
            spellcheck={false}
            autocomplete="off"
            autocapitalize="off"
            value={state().replacement}
            onInput={(event) => {
              setFind(taskId, { replacement: event.currentTarget.value });
              setAsking(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                // The results may be of what was typed a moment ago: they are brought up to date, not replaced blindly.
                if (current()) replace(groups());
                else void searchNow(taskId);
              }
            }}
          />
          <button
            type="button"
            class="btn tiny"
            disabled={!canReplace() || count() === 0}
            title={`Replace every result in the list (Enter in the box)`}
            onClick={() => replace(groups())}
          >
            Replace all
          </button>
        </div>
        <Show when={state().regex}>
          <p class="find-hint">$1 is what the first group of the expression caught.</p>
        </Show>
      </Show>

      <Show when={state().naming}>
        <div class="find-row">
          <input
            class="find-box"
            type="text"
            aria-label="Files to read"
            placeholder="Only in: src/**, *.ts"
            spellcheck={false}
            autocomplete="off"
            autocapitalize="off"
            value={state().include}
            aria-invalid={problemOf('include') ? 'true' : undefined}
            aria-describedby={problemOf('include') ? problemId('include') : undefined}
            onInput={(event) => set({ include: event.currentTarget.value })}
            onKeyDown={onBoxKey}
          />
        </div>
        {problemLine('include')}
        <div class="find-row">
          <input
            class="find-box"
            type="text"
            aria-label="Files to leave out"
            placeholder="Not in: dist, *.min.js"
            spellcheck={false}
            autocomplete="off"
            autocapitalize="off"
            value={state().exclude}
            aria-invalid={problemOf('exclude') ? 'true' : undefined}
            aria-describedby={problemOf('exclude') ? problemId('exclude') : undefined}
            onInput={(event) => set({ exclude: event.currentTarget.value })}
            onKeyDown={onBoxKey}
          />
        </div>
        {problemLine('exclude')}
      </Show>

      {/* A replace of more than one file waits here for a yes. */}
      <Show when={asking()}>
        {(plan) => (
          <div class="find-ask" role="group" aria-label={questionOf(plan())}>
            <span class="grow">
              {questionOf(plan())}{' '}
              <Show when={state().replacement !== ''} fallback="The matches are taken out: there is nothing to put in.">
                They become <span class="mono">{state().replacement}</span>.
              </Show>
            </span>
            <button
              type="button"
              class="btn tiny"
              ref={(el) => queueMicrotask(() => el.focus())}
              onClick={() => void run(plan())}
            >
              Replace
            </button>
            <button
              type="button"
              class="btn tiny ghost"
              onClick={() => {
                setAsking(null);
                focusQuery();
              }}
            >
              Leave them
            </button>
          </div>
        )}
      </Show>
      <Show when={outcome()}>
        {(told) => (
          <div class="find-told">
            <Show when={told().done}>
              <p role="status">{told().done}</p>
            </Show>
            <Show when={told().left.length > 0}>
              <ul role="alert" aria-label="Files that were left as they are">
                <For each={told().left}>{(line) => <li>{line}</li>}</For>
              </ul>
            </Show>
          </div>
        )}
      </Show>

      {/* The search reads the disk. With edits that are not saved, what it shows is not what the editor shows. */}
      <Show when={props.unsaved.length > 0 && state().query !== ''}>
        <p class="find-note">
          <span class="grow">
            {props.unsaved.length === 1
              ? `${baseName(props.unsaved[0]!)} has edits that are not saved.`
              : `${props.unsaved.length} open files have edits that are not saved.`}{' '}
            The search reads what is saved.
          </span>
          <button type="button" class="btn tiny" onClick={() => void props.saveAll().then(() => searchNow(taskId))}>
            {props.unsaved.length === 1 ? 'Save it' : 'Save them'}
          </button>
        </p>
      </Show>

      <p class="find-summary" role="status" aria-live="polite">
        <Show
          when={state().query !== ''}
          fallback="Type what to look for. Every file of the project is read, except what git ignores."
        >
          <Show when={!state().failure} fallback={`The search could not be made. ${state().failure}`}>
            <Show when={!state().unreadable}>
              <Show when={state().found} fallback={state().searching ? 'Searching' : ''}>
                {(found) => (
                  <Show
                    when={count() > 0}
                    fallback={
                      found().matches > 0
                        ? 'Every result was left out of the list.'
                        : `Nothing found for “${state().asked?.query ?? state().query}”.${named() ? ' Only the files you named were read.' : ''}`
                    }
                  >
                    {summaryOf(count(), groups().length)}
                    <Show when={found().capped}>
                      . The first {found().matches} results are shown: narrow the search to see the rest
                    </Show>
                  </Show>
                )}
              </Show>
            </Show>
          </Show>
        </Show>
      </p>
      <Show when={leftOut() > 0 && state().found}>
        <p class="find-note">
          <span class="grow">
            {leftOut() === 1
              ? 'One entry was left out of the list.'
              : `${leftOut()} entries were left out of the list.`}
          </span>
          <button type="button" class="btn tiny" onClick={() => setFind(taskId, { left: { files: [], matches: [] } })}>
            Bring {leftOut() === 1 ? 'it' : 'them'} back
          </button>
        </p>
      </Show>

      <Show when={groups().length > 0}>
        <div class="find-tree" role="tree" aria-label="Results" ref={treeEl} onKeyDown={onTreeKey}>
          <For each={groups()}>{fileGroup}</For>
        </div>
      </Show>
      {/* Said once, where the eye lands after the last result: the keys that go through the list. */}
      <Show when={groups().length > 0}>
        <p class="find-hint foot">
          ↑ ↓ move, Enter opens, {onMac ? '⌫' : 'Del'} leaves out, Esc goes back to the code.
        </p>
      </Show>
    </div>
  );
}
