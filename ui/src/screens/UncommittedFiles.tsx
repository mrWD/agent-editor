import { createEffect, createMemo, createSignal, For, Show, type JSX } from 'solid-js';
import { Chip } from '../components/bits';
import { FileIcon } from '../components/FileIcon';
import { Chevron } from '../components/PipelineCard';
import {
  changedTree,
  filesIn,
  filesUnder,
  keepChangedAs,
  keptChangedAs,
  UNCOMMITTED_AS_KEY,
  type ChangedAs,
  type ChangedNode,
} from '../core/changedTree';
import { createKept } from '../core/kept';
import type { GitFile } from '../core/store';
import { groupsOf, intoTheCommit, tickedOf, type ChangedBy, type Ticked } from '../core/uncommitted';
import { FileCount } from './Span';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** How far in a row of the tree starts, by how deep it lies. */
const indent = (depth: number) => `${8 + depth * 18}px`;

/** A path cut where its file's name starts: the folders without the last "/", then the name. */
function split(path: string): [string, string] {
  const at = path.lastIndexOf('/');
  return at < 0 ? ['', path] : [path.slice(0, at), path.slice(at + 1)];
}

/**
 * Nodes of a tree that read the same as before are kept as they were, so the rows drawn for them
 * stay too: a Revert that waits for its second press keeps waiting when the files are read again.
 */
function steadyNodes<T>(before: ChangedNode<T>[], now: ChangedNode<T>[]): ChangedNode<T>[] {
  const same = new Map(before.map((node) => [JSON.stringify(node), node]));
  const folders = new Map(before.flatMap((node) => (node.kind === 'folder' ? [[node.path, node] as const] : [])));
  return now.map((node) => {
    const kept = same.get(JSON.stringify(node));
    if (kept) return kept;
    const old = node.kind === 'folder' ? folders.get(node.path) : undefined;
    return node.kind === 'folder' && old?.kind === 'folder'
      ? { ...node, children: steadyNodes(old.children, node.children) }
      : node;
  });
}

/**
 * The files that are not committed, grouped by who changed them: the task's agent, the agent and
 * the user, the user by hand, and files nobody's marks cover. Each file has its box for the commit,
 * its name and folder, its counts and Revert (seen on the row under the pointer or in focus). The
 * files show as one list, or as a tree of their folders under each group, where a folder folds,
 * says how many of its files changed, and ticks or unticks everything under it. The choice is the
 * user's and is kept after a reload.
 */
export function UncommittedFiles(props: {
  taskId: string;
  files: GitFile[];
  who: (path: string) => ChangedBy;
  agent: { id: string; short: string; name: string };
  /** The file whose lines are in the middle. */
  selected: string | null;
  onShow: (path: string) => void;
  /** How much of a file goes into the commit. */
  ticked: (path: string) => Ticked;
  /** How many of a file's changes go into the commit. */
  changesIn: (file: GitFile) => number;
  /** Puts the files into the commit whole, or leaves them out. */
  onTick: (paths: string[], into: boolean) => void;
  /** The file's own Revert button. */
  revert: (file: GitFile) => JSX.Element;
  onMenu: (event: MouseEvent, file: GitFile) => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.taskId;
  const [as, setAs] = createSignal<ChangedAs>(keptChangedAs(UNCOMMITTED_AS_KEY));
  const choose = (next: ChangedAs) => {
    setAs(next);
    keepChangedAs(next, UNCOMMITTED_AS_KEY);
  };
  /** Folded folders, by the group they are in and their path. Remembered while the window is open. */
  const [folded, setFolded] = createKept<string[]>(`task:${taskId}:changes.folded`, []);
  const isFolded = (key: string) => folded().includes(key);
  const fold = (key: string) =>
    setFolded((now) => (now.includes(key) ? now.filter((one) => one !== key) : [...now, key]));

  const groups = createMemo(() =>
    groupsOf(
      props.files.map((file) => file.path),
      (path) => props.who(path),
    ),
  );
  const going = () => props.files.filter((file) => props.ticked(file.path) !== 'none').length;

  const groupName = (who: ChangedBy) =>
    who === 'agent'
      ? props.agent.name
      : who === 'both'
        ? `${props.agent.name} and you`
        : who === 'you'
          ? 'You, by hand'
          : 'Not marked';
  const groupHint = (who: ChangedBy) =>
    who === 'unmarked'
      ? 'No line of these is marked with who wrote it: lines kept after a review, files that are not text, files that were there before git'
      : who === 'both'
        ? `Some lines by ${props.agent.name}, some by you`
        : who === 'agent'
          ? `Lines written by ${props.agent.name} since the last review`
          : 'Lines you wrote yourself since the last review';
  const mark = (who: ChangedBy) => (
    <>
      <Show when={who === 'agent' || who === 'both'}>
        <Chip agentId={props.agent.id} short={props.agent.short} flat />
      </Show>
      <Show when={who === 'you' || who === 'both'}>
        <Chip agentId="you" short="You" flat />
      </Show>
    </>
  );

  /** What is said of a file's changes beside its name: how many, and how many of them go in. */
  const changesWord = (file: GitFile) => {
    if (file.changes <= 1) return '';
    return props.ticked(file.path) === 'some'
      ? `${props.changesIn(file)} of ${file.changes} changes ticked`
      : plural(file.changes, 'change');
  };

  /** The box that puts files into the commit: a file's own, or a folder's for everything under it. */
  const box = (paths: () => string[], label: string): JSX.Element => {
    const state = () => tickedOf(paths().map((path) => props.ticked(path)));
    return (
      <input
        type="checkbox"
        checked={state() === 'all'}
        ref={(el) => createEffect(() => (el.indeterminate = state() === 'some'))}
        aria-label={label}
        onChange={() => props.onTick(paths(), state() !== 'all')}
      />
    );
  };

  /** A file: in the list by its name with its folder under it, in the tree by its name under its folder. */
  const fileRow = (file: GitFile, depth: number | null): JSX.Element => {
    const [folder, name] = split(file.path);
    const under = () => [folder, changesWord(file)].filter(Boolean).join(' · ');
    return (
      <div
        class="git-file"
        classList={{ 'in-tree': depth !== null }}
        aria-current={file.path === props.selected ? 'true' : undefined}
        style={depth === null ? undefined : { 'padding-left': indent(depth) }}
        onContextMenu={(event) => props.onMenu(event, file)}
      >
        {/* A file's own box: ticked or not for the whole file, a dash while only some of its changes go in. */}
        <input
          type="checkbox"
          checked={props.ticked(file.path) !== 'none'}
          ref={(el) => createEffect(() => (el.indeterminate = props.ticked(file.path) === 'some'))}
          aria-label={`Put ${file.path} into the commit`}
          onChange={() => props.onTick([file.path], props.ticked(file.path) === 'none')}
        />
        <button type="button" class="git-file-name" title={file.path} onClick={() => props.onShow(file.path)}>
          <Show
            when={depth !== null}
            fallback={
              <>
                <span class="path">{name}</span>
                <Show when={under()}>
                  <span class="git-file-where">{under()}</span>
                </Show>
              </>
            }
          >
            <FileIcon path={file.path} />
            <span class="path">{name}</span>
            <Show when={changesWord(file)}>
              <span class="git-file-where">{changesWord(file)}</span>
            </Show>
          </Show>
        </button>
        <FileCount file={file} />
        {props.revert(file)}
      </div>
    );
  };

  const level = (nodes: ChangedNode<GitFile>[], depth: number, who: ChangedBy): JSX.Element => (
    <For each={nodes}>
      {(node) => {
        if (node.kind === 'file') return fileRow(node.file, depth);
        const key = `${who}:${node.path}`;
        const paths = () => filesIn(node).map((file) => file.path);
        return (
          <>
            <div class="uncommitted-folder" style={{ 'padding-left': indent(depth) }}>
              {box(paths, `Put everything in ${node.path} into the commit`)}
              <button
                type="button"
                class="committed-folder"
                aria-expanded={!isFolded(key)}
                title={node.path}
                onClick={() => fold(key)}
              >
                <Chevron down={!isFolded(key)} />
                <FileIcon path={node.path} isDir={true} open={!isFolded(key)} />
                <span class="name">{node.name}</span>
                <span class="fine">{plural(filesUnder(node), 'file')}</span>
              </button>
            </div>
            <Show when={!isFolded(key)}>{level(node.children, depth + 1, who)}</Show>
          </>
        );
      }}
    </For>
  );

  return (
    <section class="uncommitted-files" aria-label="The files that are not committed">
      <div class="uncommitted-files-head">
        <span class="fine grow">{intoTheCommit(going(), props.files.length)}</span>
        <div class="switcher committed-as" role="group" aria-label="Show the files as">
          <button
            type="button"
            aria-pressed={as() === 'list'}
            title="One list, each file with its folder"
            onClick={() => choose('list')}
          >
            List
          </button>
          <button
            type="button"
            aria-pressed={as() === 'tree'}
            title="A tree of the folders the files are in; a folder folds"
            onClick={() => choose('tree')}
          >
            Tree
          </button>
        </div>
      </div>
      <For each={groups()}>
        {(who) => {
          const files = createMemo(() => props.files.filter((file) => props.who(file.path) === who));
          const tree = createMemo<ChangedNode<GitFile>[]>((before) => steadyNodes(before, changedTree(files())), []);
          const headId = `uncommitted-${taskId}-${who}`;
          return (
            <div class="uncommitted-group" role="group" aria-labelledby={headId}>
              <h3 id={headId} class="uncommitted-label" title={groupHint(who)}>
                {mark(who)}
                {groupName(who)}
                <span> · {plural(files().length, 'file')}</span>
              </h3>
              <Show when={as() === 'tree'} fallback={<For each={files()}>{(file) => fileRow(file, null)}</For>}>
                {level(tree(), 0, who)}
              </Show>
            </div>
          );
        }}
      </For>
    </section>
  );
}
