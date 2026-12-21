import { createEffect, createMemo, createSignal, For, on, Show, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { Chip } from '../components/bits';
import {
  changedAt,
  choosePart,
  compareOf,
  filesOf,
  linesWord,
  mixFile,
  othersOn,
  partsTaken,
  sectionsOf,
  setCompare,
  sourcesOf,
  treeOf,
  whoWord,
  type FileLine,
  type Section,
} from '../core/compare';
import {
  checksWord,
  raceFile,
  raceVersus,
  type AlignedRow,
  type Entrant,
  type RaceFile,
  type VersusPiece,
  type VersusVersion,
} from '../core/race';
import type { GitFile } from '../core/store';
import { openInEditor } from '../core/work';
import { useCompare } from './compareActions';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Opens one result's file in the editor, in that result's own task. */
function openFile(taskId: string, path: string, line = 1) {
  go(taskHref(taskId, 'code'));
  setTimeout(() => openInEditor(taskId, path, line), 0);
}

/** "only Claude", "all three", "Claude and Gemini". */
function sharedWord(ids: string[], all: number, nameOf: (id: string) => string): string {
  if (ids.length === 1) return `only ${nameOf(ids[0]!)}`;
  if (ids.length === all) return all === 2 ? 'both' : `all ${['', 'one', 'two', 'three', 'four'][all] ?? all}`;
  return ids.map(nameOf).join(' and ');
}

/** What one result did to one file, in a cell: "not touched", "new +56", "+5 −2", "deleted −40", and the dependencies it adds there. */
function FileCell(props: { file: GitFile | undefined; most: number; adds: string[] }): JSX.Element {
  const size = () => (props.file ? props.file.added + props.file.removed : 0);
  return (
    <Show when={props.file} fallback={<span class="quiet">not touched</span>}>
      {(file) => (
        <span class="race-file-cell">
          <Show when={file().kind !== 'modified'}>
            <span class="race-kind">{file().kind === 'added' ? 'new' : 'deleted'}</span>
          </Show>
          <Show
            when={file().binary}
            fallback={
              <span class="mono">
                <Show when={file().added > 0}>
                  <span class="plus">+{file().added}</span>{' '}
                </Show>
                <Show when={file().removed > 0}>
                  <span class="minus">−{file().removed}</span>
                </Show>
              </span>
            }
          >
            <span class="quiet">not text</span>
          </Show>
          <Show when={props.most > 0 && size() > 0}>
            <span class="race-bar-size" aria-hidden="true">
              <span class="add" style={{ width: `${(file().added / props.most) * 64}px` }} />
              <span class="del" style={{ width: `${(file().removed / props.most) * 64}px` }} />
            </span>
          </Show>
          <Show when={props.adds.length > 0}>
            <span class="race-adds">adds {props.adds.join(', ')}</span>
          </Show>
        </span>
      )}
    </Show>
  );
}

/** Files: which files each result changed, side by side. */
export function FilesTable(): JSX.Element {
  const compare = useCompare();
  const view = () => compareOf(compare.raceId());
  const shown = () => compare.shown();
  const lines = createMemo(() => filesOf(shown()));
  const who = (line: FileLine) =>
    shown()
      .filter((one) => line.by[one.taskId])
      .map((one) => one.taskId);
  const shared = () => lines().filter((line) => who(line).length === shown().length && shown().length > 1);
  const alone = () => lines().filter((line) => who(line).length === 1);
  const picked = () => {
    const filter = view().filter;
    return filter === 'shared' ? shared() : filter === 'alone' ? alone() : lines();
  };
  const rows = createMemo(() => treeOf(picked(), view().list));
  const sideBySide = (path: string) => setCompare(compare.raceId(), { tab: 'file', file: path });
  const seeOne = (taskId: string, path: string) =>
    setCompare(compare.raceId(), { tab: 'agent', agent: taskId, file: path });
  const filter = (name: 'all' | 'shared' | 'alone', label: string, count: number) => (
    <button
      type="button"
      aria-pressed={view().filter === name}
      onClick={() => setCompare(compare.raceId(), { filter: name })}
    >
      {label} <span class="count">{count}</span>
    </button>
  );

  return (
    <section class="race-files-view" aria-label="Files changed">
      <div class="race-files-head">
        <h2 class="race-kicker">Files changed</h2>
        <span class="fine">
          {lines().length} in all
          <Show when={shown().length > 1}>
            : {shared().length} changed by {shown().length === 2 ? 'both' : 'all'}, {alone().length} by one agent alone
          </Show>
        </span>
        <span class="grow" />
        <div class="race-toggle" role="group" aria-label="Which files">
          {filter('all', 'All', lines().length)}
          <Show when={shown().length > 1}>
            {filter('shared', shown().length === 2 ? 'By both' : `By all ${shown().length}`, shared().length)}
            {filter('alone', 'By one agent', alone().length)}
          </Show>
        </div>
        <div class="race-toggle" role="group" aria-label="Show the files">
          <button
            type="button"
            aria-pressed={!view().list}
            onClick={() => setCompare(compare.raceId(), { list: false })}
          >
            Tree
          </button>
          <button type="button" aria-pressed={view().list} onClick={() => setCompare(compare.raceId(), { list: true })}>
            List
          </button>
        </div>
      </div>
      <Show when={lines().length > 0} fallback={<p class="fine race-empty">No result changed a file yet.</p>}>
        <div class="race-board-scroll">
          <table class="race-table race-files-table" aria-label="The files each result changed">
            <thead>
              <tr>
                <th scope="col">File</th>
                <For each={shown()}>
                  {(one) => (
                    <th scope="col">
                      <span class="race-col-head">
                        <Chip agentId={one.agentId} short={one.short ?? '··'} />
                        <span class="who">{one.agentName}</span>
                      </span>
                      <span class="fine">
                        {one.files.length === 1 ? '1 file' : `${one.files.length} files`} ·{' '}
                        <span class="plus">+{one.added}</span> <span class="minus">−{one.removed}</span>
                      </span>
                    </th>
                  )}
                </For>
                <th scope="col">Open</th>
              </tr>
            </thead>
            <tbody>
              <For each={rows()}>
                {(row) =>
                  row.kind === 'folder' ? (
                    <tr class="race-folder">
                      <th
                        scope="row"
                        colSpan={shown().length + 2}
                        style={{ 'padding-left': `${12 + row.depth * 18}px` }}
                      >
                        {row.name}
                      </th>
                    </tr>
                  ) : (
                    (() => {
                      const ids = who(row.line);
                      const most = Math.max(...ids.map((id) => row.line.by[id]!.added + row.line.by[id]!.removed));
                      return (
                        <tr>
                          <th scope="row" style={{ 'padding-left': `${12 + row.depth * 18}px` }}>
                            <span class="mono" title={row.line.path}>
                              {row.name}
                            </span>{' '}
                            <span class="race-shared">{sharedWord(ids, shown().length, compare.nameOf)}</span>
                          </th>
                          <For each={shown()}>
                            {(one) => (
                              <td>
                                <FileCell
                                  file={row.line.by[one.taskId]}
                                  most={ids.length > 1 ? most : 0}
                                  adds={one.dependencies.added
                                    .filter((dependency) => dependency.file === row.line.path)
                                    .map((dependency) => dependency.name)}
                                />
                              </td>
                            )}
                          </For>
                          <td>
                            <Show
                              when={ids.length > 1}
                              fallback={
                                <button
                                  type="button"
                                  class="btn tiny ghost"
                                  onClick={() => seeOne(ids[0]!, row.line.path)}
                                >
                                  See {compare.nameOf(ids[0]!)}'s change
                                </button>
                              }
                            >
                              <button type="button" class="btn tiny" onClick={() => sideBySide(row.line.path)}>
                                Side by side
                              </button>
                            </Show>
                          </td>
                        </tr>
                      );
                    })()
                  )
                }
              </For>
            </tbody>
          </table>
        </div>
        <p class="fine race-foot">
          The bars compare how much each agent changed the same file. Side by side opens the file in By file, every
          result's change next to the others.
        </p>
      </Show>
    </section>
  );
}

/** The file a view of one file shows: the one picked, else the first that any result changed. */
function useFile(paths: () => string[]) {
  const compare = useCompare();
  return () => {
    const picked = compareOf(compare.raceId()).file;
    return picked && paths().includes(picked) ? picked : (paths()[0] ?? null);
  };
}

/** Reads something about one file again whenever the file, or what the results did to it, changes. */
function useLoaded<T>(key: () => string | null, load: () => Promise<T>) {
  const [value, setValue] = createSignal<T | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  createEffect(
    on(key, (now) => {
      if (!now) return;
      setProblem(null);
      load()
        .then((got) => key() === now && setValue(() => got))
        .catch((error) => key() === now && setProblem(message(error)));
    }),
  );
  return { value, problem };
}

/** One row of a file laid along the base, as each shown result has it. */
function AlignedLine(props: { row: AlignedRow; at: number[] }): JSX.Element {
  return (
    <div class="race-arow" classList={{ put: props.row.base === undefined }}>
      <span class="no">{props.row.base ?? ''}</span>
      <For each={props.at}>
        {(at) => {
          const cell = () => props.row.cells[at]!;
          return (
            <span class={`race-acell ${cell().kind}`}>
              <span class="sign" aria-hidden="true">
                {cell().kind === 'added' ? '+' : cell().kind === 'removed' ? '−' : ''}
              </span>
              <span class="text">
                {cell().kind === 'added' ? cell().text : cell().kind === 'none' ? '' : props.row.text}
              </span>
            </span>
          );
        }}
      </For>
    </div>
  );
}

/** A stretch of a file where nobody changed a line, folded until it is asked for. */
function Fold(props: { section: Section; children: JSX.Element; note?: JSX.Element }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="race-fold">
      <div class="race-section-head">
        <span>{linesWord(props.section)}</span>
        <span class="fine">{props.note ?? 'nobody changed them'}</span>
        <span class="grow" />
        <button type="button" class="btn tiny ghost" aria-expanded={open()} onClick={() => setOpen(!open())}>
          {open() ? 'Hide these lines' : 'Show these lines'}
        </button>
      </div>
      <Show when={open()}>{props.children}</Show>
    </div>
  );
}

/** The results' versions of one file, every one against the base, aligned on the base's lines. */
function AgainstBase(props: { path: string; key: string; shown: Entrant[] }): JSX.Element {
  const compare = useCompare();
  const loaded = useLoaded(
    () => props.key,
    () => raceFile(compare.raceId(), props.path),
  );
  const file = () => {
    const got = loaded.value();
    return got && got.path === props.path ? got : null;
  };
  /** Where each shown result is in the file's rows. */
  const at = () => {
    const known = file();
    if (!known) return [];
    return props.shown
      .map((one) => known.entrants.findIndex((entrant) => entrant.taskId === one.taskId))
      .filter((index) => index >= 0);
  };
  const sections = createMemo(() => (file() ? sectionsOf(file()!.rows, at()) : []));
  const names = (section: Section) => section.who.map((index) => file()!.entrants[index]!.agentName);

  return (
    <div class="race-abase" style={{ '--race-cols': String(Math.max(1, at().length)) }}>
      <Show when={loaded.problem()}>
        <p class="notice danger" role="alert">
          {loaded.problem()}
        </p>
      </Show>
      <Show
        when={file()}
        fallback={
          <Show when={!loaded.problem()}>
            <p class="fine">Reading the file</p>
          </Show>
        }
      >
        {(known) => (
          <>
            <div class="race-arow race-acols">
              <span class="no">Base</span>
              <For each={at()}>{(index) => <ColumnHead file={known()} index={index} path={props.path} />}</For>
            </div>
            <Show when={!known().sameBase}>
              <p class="fine race-note">
                These results did not all start from the same commit; each is laid along the first one's.
              </p>
            </Show>
            <Show
              when={!known().binary}
              fallback={<p class="fine race-note">This file is not text, or too large to lay out line by line.</p>}
            >
              <Show
                when={sections().some((section) => section.kind === 'change')}
                fallback={<p class="fine race-note">None of the results shown changed this file.</p>}
              >
                <For each={sections()}>
                  {(section) => (
                    <Show
                      when={section.kind === 'change'}
                      fallback={
                        <Fold
                          section={section}
                          note={
                            <>
                              {props.shown
                                .map((one, index) => {
                                  const counts = known().entrants[at()[index]!];
                                  return counts ? `${one.agentName} +${counts.added ?? 0} −${counts.removed ?? 0}` : '';
                                })
                                .filter(Boolean)
                                .join(' · ')}
                            </>
                          }
                        >
                          <For each={section.rows}>{(row) => <AlignedLine row={row} at={at()} />}</For>
                        </Fold>
                      }
                    >
                      <div class="race-section">
                        <div class="race-section-head">
                          <span>{linesWord(section)}</span>
                          <span class="fine">{whoWord(names(section), at().length)}</span>
                        </div>
                        <For each={section.rows}>{(row) => <AlignedLine row={row} at={at()} />}</For>
                      </div>
                    </Show>
                  )}
                </For>
              </Show>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

/** The head of one result's column in By file: who, what it did to the file, and what can be done with it. */
function ColumnHead(props: { file: RaceFile; index: number; path: string }): JSX.Element {
  const compare = useCompare();
  const entrant = () => props.file.entrants[props.index]!;
  const one = () => compare.race()!.entrants.find((known) => known.taskId === entrant().taskId);
  const mix = () => compareOf(compare.raceId()).mix;
  /** The result parts would be taken into: the base of the mix, else the one on screen. */
  const base = () => mix()?.base ?? compare.onScreen();
  const taken = () => mix()?.files[props.path];
  /** The result the whole file is taken from, if it is taken whole. */
  const whole = () => {
    const now = taken();
    return now && 'whole' in now ? now.whole : null;
  };
  const word = () => (one()?.checks ? checksWord(one()!.checks!) : null);
  return (
    <span class="race-acol">
      <span class="race-col-head">
        <Chip agentId={entrant().agentId} short={one()?.short ?? '··'} />
        <span class="who">{entrant().agentName}</span>
        <Show when={!entrant().same} fallback={<span class="quiet">not touched</span>}>
          <Show when={entrant().there} fallback={<span class="minus">deleted</span>}>
            <span class="mono">
              <span class="plus">+{entrant().added ?? 0}</span> <span class="minus">−{entrant().removed ?? 0}</span>
            </span>
          </Show>
        </Show>
        <Show when={word()}>
          <span class={`fine ${word()!.tone}`}>{word()!.text.toLowerCase()}</span>
        </Show>
      </span>
      <span class="race-col-actions" role="group" aria-label={`${entrant().agentName}'s file`}>
        <Show
          when={entrant().taskId !== base()}
          fallback={<span class="fine">{taken() ? 'Kept, with parts taken in' : 'The file that is kept'}</span>}
        >
          <button
            type="button"
            class="btn tiny"
            aria-pressed={whole() === entrant().taskId}
            onClick={() =>
              mixFile(
                compare.raceId(),
                base(),
                props.path,
                whole() === entrant().taskId ? null : { whole: entrant().taskId },
              )
            }
          >
            {whole() === entrant().taskId
              ? `Taken from ${entrant().agentName}`
              : `Take this file from ${entrant().agentName}`}
          </button>
        </Show>
        <button type="button" class="btn tiny ghost" onClick={() => openFile(entrant().taskId, props.path)}>
          Open in the editor
        </button>
        <button
          type="button"
          class="btn tiny ghost"
          disabled={compare.busy() !== null}
          onClick={() => compare.archive(entrant().taskId)}
        >
          Archive
        </button>
      </span>
    </span>
  );
}

/** "Claude", "Claude and Gemini", "Claude, Codex and Gemini". */
function listWord(words: string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

/** One side's lines of a part, numbered as in its own file. */
function VersusLines(props: { from: number; lines: string[] }): JSX.Element {
  return (
    <div class="race-vlines">
      <For each={props.lines}>
        {(line, index) => (
          <div class="race-vline">
            <span class="no">{props.from + index()}</span>
            <span class="text">{line}</span>
          </div>
        )}
      </For>
    </div>
  );
}

/**
 * One part of the kept file set against the others: each one's lines side by side, what the mix
 * takes there now, and a button for every other way of having it. Where the others differ from
 * each other, one of them is taken, never two.
 */
function VersusPart(props: {
  piece: Extract<VersusPiece, { kind: 'part' }>;
  count: number;
  a: Entrant;
  others: Entrant[];
  /** The result the part is taken from now, or `null` when it is as the kept file has it. */
  from: string | null;
  choose: (from: string | null) => void;
}): JSX.Element {
  const compare = useCompare();
  const names = (version: VersusVersion) => listWord(version.by.map(compare.nameOf));
  const theirs = (version: VersusVersion) => listWord(version.by.map((id) => `${compare.nameOf(id)}'s`));
  const one = () => props.others.length === 1;
  const chosen = () => props.piece.versions.find((version) => props.from !== null && version.by.includes(props.from));
  /** Who has what here: lines only one result has, lines several have the same way, or lines they have each their own way. */
  const tag = () => {
    const versions = props.piece.versions;
    const first = versions[0];
    if (!first) return null;
    if (one()) {
      if (first.lines.length === 0) return `only in ${props.a.agentName}'s`;
      return props.piece.a.lines.length === 0 ? `only in ${theirs(first)}` : null;
    }
    if (versions.length > 1)
      return `${listWord(versions.flatMap((version) => version.by).map(compare.nameOf))} differ here`;
    if (first.lines.length === 0) return `not in ${theirs(first)}`;
    return first.by.length === 1 ? `only in ${theirs(first)}` : `the same in ${theirs(first)}`;
  };
  const label = (version: VersusVersion) => {
    if (version.lines.length > 0) return `Take this part from ${names(version)}`;
    return one() ? 'Leave it out' : `Leave it out, as in ${theirs(version)}`;
  };
  return (
    <section
      class="race-part"
      classList={{ taken: chosen() !== undefined }}
      aria-label={`Part ${props.piece.index + 1} of ${props.count}`}
    >
      <div class="race-section-head">
        <span>
          Part {props.piece.index + 1} of {props.count}
        </span>
        <Show when={tag()}>
          <span class="race-shared">{tag()}</span>
        </Show>
        <span class="grow" />
        <Show
          when={chosen()}
          fallback={
            <span class="fine">Now: {props.piece.a.lines.length === 0 ? 'left out' : `${props.a.agentName}'s`}</span>
          }
        >
          {(version) => (
            <span class="race-taken">
              {version().lines.length === 0 ? 'Left out' : `Taken from ${names(version())}`}
            </span>
          )}
        </Show>
        <For each={props.piece.versions}>
          {(version) => (
            <Show when={version !== chosen()}>
              <button type="button" class="btn tiny" onClick={() => props.choose(version.by[0]!)}>
                {label(version)}
              </button>
            </Show>
          )}
        </For>
        <Show when={chosen()}>
          <button type="button" class="btn tiny ghost" onClick={() => props.choose(null)}>
            {props.piece.a.lines.length === 0 ? 'Leave it out' : `Keep ${props.a.agentName}'s`}
          </button>
        </Show>
      </div>
      <div class="race-vbody">
        <VersusLines from={props.piece.a.from} lines={props.piece.a.lines} />
        <For each={props.others}>
          {(other) => {
            const version = () => props.piece.versions.find((one) => one.by.includes(other.taskId));
            return (
              <Show
                when={version()}
                fallback={
                  <div class="race-vlines">
                    <p class="fine race-vas">As in {props.a.agentName}'s</p>
                  </div>
                }
              >
                {(known) => (
                  <VersusLines from={known().at[known().by.indexOf(other.taskId)] ?? 1} lines={known().lines} />
                )}
              </Show>
            );
          }}
        </For>
      </div>
    </section>
  );
}

/**
 * The kept result's file set against one or more of the others, in parts: wherever any of them
 * differs, each one's lines side by side. A part can be taken from any of them into the mix;
 * where they differ from each other, from one of them.
 */
function AgainstOthers(props: { path: string; key: string; a: Entrant; others: Entrant[] }): JSX.Element {
  const compare = useCompare();
  const ids = () => props.others.map((one) => one.taskId);
  const loaded = useLoaded(
    () => `${props.key}|${props.a.taskId}|${ids().join(',')}`,
    () => raceVersus(compare.raceId(), props.path, props.a.taskId, ids()),
  );
  const versus = () => {
    const got = loaded.value();
    const same = got?.others.map((one) => one.taskId).join(',') === ids().join(',');
    return got && same && got.path === props.path && got.a.taskId === props.a.taskId ? got : null;
  };
  const mix = () => compareOf(compare.raceId()).mix;
  const entry = () => (mix()?.base === props.a.taskId ? mix()!.files[props.path] : undefined);
  const parts = () => (versus()?.pieces ?? []).filter((piece) => piece.kind === 'part');
  /** The parts the mix takes, by their numbers; `null` when it holds this file in a way this comparison cannot show. */
  const taken = createMemo(() => {
    const known = versus();
    return known ? partsTaken(entry(), known, ids()) : new Map<number, string>();
  });
  const choose = (index: number, from: string | null) => {
    const known = versus();
    if (!known?.fingerprint) return;
    mixFile(compare.raceId(), props.a.taskId, props.path, choosePart(entry(), known, ids(), index, from));
  };
  const whole = () => {
    const now = entry();
    return now && 'whole' in now ? now.whole : null;
  };
  /** What the mix holds of this file that this comparison cannot show. */
  const elsewhere = () => {
    const now = entry();
    if (!now || !versus() || taken() !== null) return null;
    if (!('whole' in now) && now.against.join(',') === ids().join(',')) {
      return 'This file changed since its parts were taken into the mix. Taking a part here starts them again.';
    }
    const order = (compare.race()?.entrants ?? []).map((one) => one.taskId);
    const from = sourcesOf(now).sort((x, y) => order.indexOf(x) - order.indexOf(y));
    return `In the mix this file takes from ${listWord(from.map(compare.nameOf))}. Taking a part here starts it again.`;
  };

  return (
    <div class="race-versus" style={{ '--race-vcols': String(1 + props.others.length) }}>
      <Show when={loaded.problem()}>
        <p class="notice danger" role="alert">
          {loaded.problem()}
        </p>
      </Show>
      <Show when={elsewhere()}>
        <p class="fine race-note">{elsewhere()}</p>
      </Show>
      <div class="race-vhead">
        <span class="race-vside">
          <Chip agentId={props.a.agentId} short={props.a.short ?? '··'} />
          <span class="who">{props.a.agentName}'s file</span>
          <span class="grow" />
          <button type="button" class="btn tiny ghost" onClick={() => openFile(props.a.taskId, props.path)}>
            Open in the editor
          </button>
        </span>
        <For each={props.others}>
          {(other) => (
            <span class="race-vside">
              <Chip agentId={other.agentId} short={other.short ?? '··'} />
              <span class="who">{other.agentName}'s file</span>
              <span class="grow" />
              <button type="button" class="btn tiny ghost" onClick={() => openFile(other.taskId, props.path)}>
                Open in the editor
              </button>
              <button
                type="button"
                class="btn tiny"
                aria-pressed={whole() === other.taskId}
                onClick={() =>
                  mixFile(
                    compare.raceId(),
                    props.a.taskId,
                    props.path,
                    whole() === other.taskId ? null : { whole: other.taskId },
                  )
                }
              >
                {whole() === other.taskId ? `Taken from ${other.agentName}` : `Take this file from ${other.agentName}`}
              </button>
            </span>
          )}
        </For>
      </div>
      <Show
        when={versus()}
        fallback={
          <Show when={!loaded.problem()}>
            <p class="fine">{props.others.length === 1 ? 'Reading both files' : 'Reading the files'}</p>
          </Show>
        }
      >
        {(known) => (
          <Show
            when={!known().binary}
            fallback={
              <p class="fine race-note">This file is not text in one of them, so it is taken whole or not at all.</p>
            }
          >
            <Show
              when={parts().length > 0}
              fallback={
                <p class="fine race-note">
                  {props.others.length === 1 ? 'The two files are the same.' : 'The files are all the same.'}
                </p>
              }
            >
              <For each={known().pieces}>
                {(piece) =>
                  piece.kind === 'same' ? (
                    <div class="race-vsame fine">
                      {piece.lines.length === 1 ? '1 line the same' : `${piece.lines.length} lines the same`}
                    </div>
                  ) : (
                    <VersusPart
                      piece={piece}
                      count={parts().length}
                      a={props.a}
                      others={props.others}
                      from={taken()?.get(piece.index) ?? null}
                      choose={(from) => choose(piece.index, from)}
                    />
                  )
                }
              </For>
            </Show>
          </Show>
        )}
      </Show>
    </div>
  );
}

/** By file: one file of every result side by side, against the base, or the kept one against the others. */
export function ByFile(): JSX.Element {
  const compare = useCompare();
  const view = () => compareOf(compare.raceId());
  const lines = createMemo(() => filesOf(compare.shown()));
  const paths = () => lines().map((line) => line.path);
  const path = useFile(paths);
  const at = () => (path() ? paths().indexOf(path()!) : -1);
  const shown = () => compare.shown().filter((one) => !view().hidden.includes(one.taskId));
  /** What says whether the results' versions of the file are still those that were read. */
  const key = () => {
    const now = path();
    if (!now) return null;
    const line = lines().find((one) => one.path === now);
    const by = compare.shown().map((one) => {
      const file = line?.by[one.taskId];
      return `${one.taskId}:${file ? `${file.added}:${file.removed}:${file.kind}` : '-'}`;
    });
    return `${now}|${by.join(',')}`;
  };
  /** Against each other: the kept one (the base of the mix, else the one on screen) and those set against it. */
  const kept = () => {
    const base = view().mix?.base ?? compare.onScreen();
    return compare.shown().find((one) => one.taskId === base) ?? compare.shown()[0];
  };
  const others = () => compare.shown().filter((one) => one.taskId !== kept()?.taskId);
  /** The one picked to set against the kept one, else all the others. */
  const picked = () => others().find((one) => one.taskId === view().other);
  const against = () => (picked() ? [picked()!] : others());
  const step = (by: number) => {
    const next = paths()[at() + by];
    if (next) setCompare(compare.raceId(), { file: next });
  };
  const toggle = (taskId: string) => {
    const hidden = view().hidden.includes(taskId)
      ? view().hidden.filter((id) => id !== taskId)
      : [...view().hidden, taskId];
    setCompare(compare.raceId(), { hidden });
  };

  return (
    <section class="race-by-file" aria-label="By file">
      <Show when={paths().length > 0} fallback={<p class="fine race-empty">No result changed a file yet.</p>}>
        <div class="race-file-tools">
          <label class="race-file-pick">
            <span class="sr-only">File</span>
            <select
              value={path() ?? ''}
              onChange={(event) => setCompare(compare.raceId(), { file: event.currentTarget.value })}
            >
              <For each={paths()}>{(one) => <option value={one}>{one}</option>}</For>
            </select>
          </label>
          <button type="button" class="btn tiny ghost" disabled={at() <= 0} onClick={() => step(-1)}>
            Previous
          </button>
          <button type="button" class="btn tiny ghost" disabled={at() >= paths().length - 1} onClick={() => step(1)}>
            Next
          </button>
          <span class="fine">
            {at() + 1} of {paths().length}
          </span>
          <span class="grow" />
          <Show when={view().against === 'base'}>
            <div class="race-toggle" role="group" aria-label="Show">
              <span class="fine">Show</span>
              <For each={compare.shown()}>
                {(one) => (
                  <button
                    type="button"
                    aria-pressed={!view().hidden.includes(one.taskId)}
                    onClick={() => toggle(one.taskId)}
                  >
                    <Chip agentId={one.agentId} short={one.short ?? '··'} />
                    {one.agentName}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <Show when={view().against === 'other' && compare.shown().length > 2}>
            <label class="race-file-pick">
              <span class="fine">Against</span>
              <select
                value={picked()?.taskId ?? ''}
                onChange={(event) => setCompare(compare.raceId(), { other: event.currentTarget.value || null })}
              >
                <option value="">All the others</option>
                <For each={others()}>{(one) => <option value={one.taskId}>{one.agentName}</option>}</For>
              </select>
            </label>
          </Show>
          <div class="race-toggle" role="group" aria-label="Compare against">
            <button
              type="button"
              aria-pressed={view().against === 'base'}
              onClick={() => setCompare(compare.raceId(), { against: 'base' })}
            >
              Against the base
            </button>
            <button
              type="button"
              aria-pressed={view().against === 'other'}
              disabled={compare.shown().length < 2}
              onClick={() => setCompare(compare.raceId(), { against: 'other' })}
            >
              Against each other
            </button>
          </div>
        </div>
        <Show when={path()}>
          <Show
            when={view().against === 'other' && kept() && against().length > 0}
            fallback={
              <Show
                when={shown().length > 0}
                fallback={<p class="fine race-empty">Pick at least one result to show.</p>}
              >
                <AgainstBase path={path()!} key={key()!} shown={shown()} />
              </Show>
            }
          >
            <AgainstOthers path={path()!} key={key()!} a={kept()!} others={against()} />
          </Show>
        </Show>
      </Show>
    </section>
  );
}

/** By agent: one result's whole change, file by file, with marks where the others changed the same lines. */
export function ByAgent(): JSX.Element {
  const compare = useCompare();
  const view = () => compareOf(compare.raceId());
  const me = () =>
    compare.shown().find((one) => one.taskId === view().agent) ??
    compare.shown().find((one) => one.taskId === compare.onScreen()) ??
    compare.shown()[0];
  const others = () => compare.shown().filter((one) => one.taskId !== me()?.taskId);
  const marked = () => others().filter((one) => !view().hidden.includes(one.taskId));
  const lines = createMemo(() => filesOf(compare.shown()));
  const mine = () => lines().filter((line) => me() && line.by[me()!.taskId]);
  const theirs = () => lines().filter((line) => me() && !line.by[me()!.taskId]);
  const path = () => {
    const picked = view().file;
    const all = [...mine(), ...theirs()].map((line) => line.path);
    return picked && all.includes(picked) ? picked : (mine()[0]?.path ?? null);
  };
  const key = () => {
    const now = path();
    if (!now) return null;
    const line = lines().find((one) => one.path === now);
    return `${now}|${compare
      .shown()
      .map((one) => `${one.taskId}:${line?.by[one.taskId]?.added ?? '-'}:${line?.by[one.taskId]?.removed ?? '-'}`)
      .join(',')}`;
  };
  const choose = (path: string) => setCompare(compare.raceId(), { file: path });
  const alsoBy = (line: FileLine) => others().filter((one) => line.by[one.taskId]);
  const toggle = (taskId: string) => {
    const hidden = view().hidden.includes(taskId)
      ? view().hidden.filter((id) => id !== taskId)
      : [...view().hidden, taskId];
    setCompare(compare.raceId(), { hidden });
  };

  return (
    <section class="race-by-agent" aria-label="By agent">
      <Show when={me()} fallback={<p class="fine race-empty">No result is left to show.</p>}>
        <div class="race-file-tools">
          <label class="race-file-pick">
            <span class="sr-only">Whose change</span>
            <select
              value={me()!.taskId}
              onChange={(event) => setCompare(compare.raceId(), { agent: event.currentTarget.value, file: null })}
            >
              <For each={compare.shown()}>{(one) => <option value={one.taskId}>{one.agentName}'s change</option>}</For>
            </select>
          </label>
          <span class="fine">
            {me()!.files.length === 1 ? '1 file' : `${me()!.files.length} files`} ·{' '}
            <span class="plus">+{me()!.added}</span> <span class="minus">−{me()!.removed}</span>
            <Show when={me()!.checks}> · {checksWord(me()!.checks!).text.toLowerCase()}</Show>
          </span>
          <span class="grow" />
          <Show when={others().length > 0}>
            <div class="race-toggle" role="group" aria-label="Marks from">
              <span class="fine">Marks from</span>
              <For each={others()}>
                {(one) => (
                  <button
                    type="button"
                    aria-pressed={!view().hidden.includes(one.taskId)}
                    onClick={() => toggle(one.taskId)}
                  >
                    <Chip agentId={one.agentId} short={one.short ?? '··'} />
                    {one.agentName}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
        <div class="race-agent-split">
          <nav class="race-agent-files" aria-label={`Files of ${me()!.agentName}'s change`}>
            <p class="race-kicker">
              {me()!.agentName} changed <span class="fine">{mine().length}</span>
            </p>
            <For each={mine()} fallback={<p class="fine">No file.</p>}>
              {(line) => (
                <button
                  type="button"
                  class="race-agent-file"
                  aria-current={line.path === path() ? 'true' : undefined}
                  onClick={() => choose(line.path)}
                >
                  <span class="name mono">{line.path.split('/').at(-1)}</span>
                  <span class="dir fine">{line.path.split('/').slice(0, -1).join('/')}</span>
                  <Show when={alsoBy(line).length > 0}>
                    <span class="also fine">
                      also{' '}
                      <For each={alsoBy(line)}>
                        {(one) => <Chip agentId={one.agentId} short={one.short ?? '··'} label={one.agentName} />}
                      </For>
                    </span>
                  </Show>
                  <span class="mono size">
                    <span class="plus">+{line.by[me()!.taskId]!.added}</span>
                    <Show when={line.by[me()!.taskId]!.removed > 0}>
                      {' '}
                      <span class="minus">−{line.by[me()!.taskId]!.removed}</span>
                    </Show>
                  </span>
                </button>
              )}
            </For>
            <Show when={theirs().length > 0}>
              <p class="race-kicker">
                Only the others <span class="fine">{theirs().length}</span>
              </p>
              <For each={theirs()}>
                {(line) => (
                  <button
                    type="button"
                    class="race-agent-file"
                    aria-current={line.path === path() ? 'true' : undefined}
                    onClick={() => choose(line.path)}
                  >
                    <span class="name mono">{line.path.split('/').at(-1)}</span>
                    <span class="dir fine">{line.path.split('/').slice(0, -1).join('/')}</span>
                    <span class="also">
                      <For each={alsoBy(line)}>
                        {(one) => <Chip agentId={one.agentId} short={one.short ?? '··'} label={one.agentName} />}
                      </For>
                    </span>
                  </button>
                )}
              </For>
            </Show>
            <p class="fine race-foot">
              A mark beside a line says another result changed that line too. Their lines are not part of this change.
            </p>
          </nav>
          <Show when={path()} fallback={<p class="fine race-empty">{me()!.agentName} changed no file.</p>}>
            <OneFile path={path()!} key={key()!} me={me()!} marked={marked()} />
          </Show>
        </div>
      </Show>
    </section>
  );
}

/** One file of one result's change, with what the others did on the same lines beside it. */
function OneFile(props: { path: string; key: string; me: Entrant; marked: Entrant[] }): JSX.Element {
  const compare = useCompare();
  const loaded = useLoaded(
    () => props.key,
    () => raceFile(compare.raceId(), props.path),
  );
  const file = () => {
    const got = loaded.value();
    return got && got.path === props.path ? got : null;
  };
  const index = (taskId: string) => file()?.entrants.findIndex((one) => one.taskId === taskId) ?? -1;
  const meAt = () => index(props.me.taskId);
  const othersAt = () => props.marked.map((one) => index(one.taskId)).filter((at) => at >= 0);
  const all = () => file()?.entrants.map((_, at) => at) ?? [];
  const sections = createMemo(() => (file() && meAt() >= 0 ? sectionsOf(file()!.rows, [meAt(), ...othersAt()]) : []));
  const entrantAt = (at: number) => compare.shown().find((one) => one.taskId === file()!.entrants[at]!.taskId);
  const mineIn = (section: Section) => section.who.includes(meAt());
  const also = () =>
    compare
      .shown()
      .filter(
        (one) =>
          one.taskId !== props.me.taskId &&
          file()?.entrants.some((entrant) => entrant.taskId === one.taskId && !entrant.same),
      );
  const sideBySide = () => setCompare(compare.raceId(), { tab: 'file', file: props.path, against: 'base' });

  return (
    <section class="race-one" aria-label={`${props.me.agentName}'s change to ${props.path}`}>
      <div class="race-one-head">
        <span class="mono">{props.path}</span>
        <Show when={file()?.entrants[meAt()]}>
          {(mine) => (
            <span class="mono">
              <span class="plus">+{mine().added ?? 0}</span> <span class="minus">−{mine().removed ?? 0}</span>
            </span>
          )}
        </Show>
        <Show when={also().length > 0}>
          <span class="fine">
            also changed by{' '}
            <For each={also()}>
              {(one) => <Chip agentId={one.agentId} short={one.short ?? '··'} label={one.agentName} />}
            </For>
          </span>
        </Show>
        <span class="grow" />
        <Show when={also().length > 0}>
          <button type="button" class="btn tiny ghost" onClick={sideBySide}>
            See them side by side
          </button>
        </Show>
        <button type="button" class="btn tiny ghost" onClick={() => openFile(props.me.taskId, props.path)}>
          Open in the editor
        </button>
      </div>
      <Show when={loaded.problem()}>
        <p class="notice danger" role="alert">
          {loaded.problem()}
        </p>
      </Show>
      <Show
        when={file()}
        fallback={
          <Show when={!loaded.problem()}>
            <p class="fine">Reading the file</p>
          </Show>
        }
      >
        {(known) => (
          <Show
            when={!known().binary}
            fallback={<p class="fine race-note">This file is not text, or too large to show line by line.</p>}
          >
            <For each={sections()}>
              {(section) => (
                <Show
                  when={section.kind === 'change' && mineIn(section)}
                  fallback={
                    <Fold
                      section={section}
                      note={
                        section.kind === 'change' ? (
                          <>
                            {props.me.agentName} left them as they are.{' '}
                            {whoWord(
                              section.who.map((at) => known().entrants[at]!.agentName),
                              all().length,
                            ).replace(/^changed/, 'Changed')}
                            .
                          </>
                        ) : (
                          `${props.me.agentName} left them as they are`
                        )
                      }
                    >
                      <For each={section.rows.filter((row) => row.cells[meAt()]?.kind !== 'none')}>
                        {(row) => (
                          <OneLine
                            row={row}
                            me={meAt()}
                            rows={known().rows}
                            others={othersAt()}
                            entrantAt={entrantAt}
                            onLine={(line) => openFile(props.me.taskId, props.path, line)}
                          />
                        )}
                      </For>
                    </Fold>
                  }
                >
                  <div class="race-section">
                    <div class="race-section-head">
                      <span>{linesWord(section)}</span>
                      <span class="grow" />
                      <Show when={othersAt().length > 0}>
                        <span class="fine">Others on these lines</span>
                      </Show>
                    </div>
                    <For each={section.rows}>
                      {(row) => (
                        <OneLine
                          row={row}
                          me={meAt()}
                          rows={known().rows}
                          others={othersAt()}
                          entrantAt={entrantAt}
                          onLine={(line) => openFile(props.me.taskId, props.path, line)}
                        />
                      )}
                    </For>
                  </div>
                </Show>
              )}
            </For>
          </Show>
        )}
      </Show>
    </section>
  );
}

/** A line of one result's change, and beside it what the others did there. Lines only others put in are named under it. */
function OneLine(props: {
  row: AlignedRow;
  me: number;
  rows: AlignedRow[];
  others: number[];
  entrantAt: (at: number) => Entrant | undefined;
  /** Opens the result's file at one of its lines. */
  onLine: (line: number) => void;
}): JSX.Element {
  const cell = () => props.row.cells[props.me]!;
  const index = () => props.rows.indexOf(props.row);
  const marks = () => othersOn(props.rows, index(), props.me, props.others);
  /** On a row of lines put in that this result has no line of: what the others put there. */
  const theirs = () =>
    cell().kind === 'none'
      ? props.others
          .filter((at) => changedAt(props.row, at))
          .map((at) => ({ at, text: props.row.cells[at]!.text ?? '' }))
      : [];
  return (
    <Show
      when={cell().kind !== 'none'}
      fallback={
        <Show when={theirs().length > 0}>
          <div class="race-oline theirs">
            <span class="no" />
            <span class="text">
              <For each={theirs()}>
                {(put) => (
                  <span class="race-put">
                    <Chip
                      agentId={props.entrantAt(put.at)?.agentId ?? ''}
                      short={props.entrantAt(put.at)?.short ?? '··'}
                      label={props.entrantAt(put.at)?.agentName}
                    />
                    <span class="mono">{put.text}</span>
                  </span>
                )}
              </For>
            </span>
            <span class="race-marks" />
          </div>
        </Show>
      }
    >
      <div class={`race-oline ${cell().kind}`}>
        <Show when={cell().no} fallback={<span class="no">{props.row.base ?? ''}</span>}>
          {(no) => (
            <button type="button" class="no" title="Open the file at this line" onClick={() => props.onLine(no())}>
              {no()}
            </button>
          )}
        </Show>
        <span class="sign" aria-hidden="true">
          {cell().kind === 'added' ? '+' : cell().kind === 'removed' ? '−' : ''}
        </span>
        <span class="text">{cell().kind === 'added' ? cell().text : props.row.text}</span>
        <span class="race-marks">
          <For each={marks()}>
            {(mark) => (
              <span class="race-mark">
                <Chip
                  agentId={props.entrantAt(mark.at)?.agentId ?? ''}
                  short={props.entrantAt(mark.at)?.short ?? '··'}
                  label={props.entrantAt(mark.at)?.agentName}
                />
                {mark.word}
              </span>
            )}
          </For>
        </span>
      </div>
    </Show>
  );
}
