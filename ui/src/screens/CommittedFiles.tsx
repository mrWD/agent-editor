import { createMemo, createSignal, For, Show, type JSX } from 'solid-js';
import { FileIcon } from '../components/FileIcon';
import { Chevron } from '../components/PipelineCard';
import {
  changedTree,
  COMMITTED_AS_KEY,
  filesUnder,
  keepChangedAs,
  keptChangedAs,
  type ChangedAs,
  type ChangedNode,
} from '../core/changedTree';
import { createKept } from '../core/kept';
import type { SpanFile } from '../core/store';
import { FileCount, type SpanWatch } from './Span';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** How far in a row of the tree starts, by how deep it lies. */
const indent = (depth: number) => `${6 + depth * 14}px`;

/** A path cut where its file's name starts: the folders, then the name. */
function split(path: string): [string, string] {
  const at = path.lastIndexOf('/');
  return at < 0 ? ['', path] : [path.slice(0, at + 1), path.slice(at + 1)];
}

/**
 * What the commits that are not pushed change, file by file: as one list, each file with its
 * folders before its name, or as a tree of the folders, which fold, each saying how many of its
 * files changed. The choice is the user's and is kept after a reload. A press on a file shows or
 * hides its lines in the middle.
 */
export function CommittedFiles(props: { taskId: string; span: SpanWatch; title: string; none: string }): JSX.Element {
  const [as, setAs] = createSignal<ChangedAs>(keptChangedAs(COMMITTED_AS_KEY));
  const choose = (next: ChangedAs) => {
    setAs(next);
    keepChangedAs(next, COMMITTED_AS_KEY);
  };
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task
  const taskId = props.taskId;
  const [folded, setFolded] = createKept<string[]>(`task:${taskId}:committed.folded`, []);
  const isFolded = (folder: string) => folded().includes(folder);
  const fold = (folder: string) =>
    setFolded((now) => (now.includes(folder) ? now.filter((one) => one !== folder) : [...now, folder]));

  const files = () => props.span.files() ?? [];
  const tree = createMemo(() => changedTree(files()));
  const shown = (path: string) => Boolean(props.span.open()[path]);
  const toggle = (path: string) => (shown(path) ? props.span.hide(path) : void props.span.show(path));
  const headId = `committed-files-${taskId}`;

  /** A file: in the list with its folders in a quieter colour, in the tree by its name under its folder. */
  const fileRow = (file: SpanFile, depth: number | null): JSX.Element => {
    const [folders, name] = split(file.path);
    return (
      <div class="git-file" aria-current={shown(file.path) ? 'true' : undefined}>
        <button
          type="button"
          class="git-file-name"
          aria-expanded={shown(file.path)}
          title={file.path}
          style={depth === null ? undefined : { 'padding-left': indent(depth) }}
          onClick={() => toggle(file.path)}
        >
          <Show
            when={depth !== null}
            fallback={
              <span class="path">
                <Show when={folders}>
                  <span class="folders">{folders}</span>
                </Show>
                <span class="name">{name}</span>
              </span>
            }
          >
            <span class="room" aria-hidden="true" />
            <FileIcon path={file.path} />
            <span class="path">
              <span class="name">{name}</span>
            </span>
          </Show>
          <FileCount file={file} />
        </button>
      </div>
    );
  };
  const level = (nodes: ChangedNode<SpanFile>[], depth: number): JSX.Element => (
    <For each={nodes}>
      {(node) =>
        node.kind === 'file' ? (
          fileRow(node.file, depth)
        ) : (
          <>
            <button
              type="button"
              class="committed-folder"
              aria-expanded={!isFolded(node.path)}
              title={node.path}
              style={{ 'padding-left': indent(depth) }}
              onClick={() => fold(node.path)}
            >
              <Chevron down={!isFolded(node.path)} />
              <FileIcon path={node.path} isDir={true} open={!isFolded(node.path)} />
              <span class="name">{node.name}</span>
              <span class="fine">{plural(filesUnder(node), 'file')}</span>
            </button>
            <Show when={!isFolded(node.path)}>{level(node.children, depth + 1)}</Show>
          </>
        )
      }
    </For>
  );

  return (
    <section class="committed-block committed-files" aria-labelledby={headId}>
      <div class="committed-files-head">
        <h3 id={headId} class="committed-label grow">
          {props.title}
          <Show when={files().length > 0}>
            <span> · {plural(files().length, 'file')}</span>
          </Show>
        </h3>
        <Show when={files().length > 0}>
          <div class="switcher committed-as" role="group" aria-label="Show the files as">
            <button
              type="button"
              aria-pressed={as() === 'list'}
              title="One list, each file with its whole path"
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
        </Show>
      </div>
      <Show when={props.span.files() === null}>
        <p class="fine">Reading the changes</p>
      </Show>
      <Show when={props.span.files()?.length === 0}>
        <p class="fine">{props.span.problem() ?? props.none}</p>
      </Show>
      <Show when={as() === 'tree'} fallback={<For each={files()}>{(file) => fileRow(file, null)}</For>}>
        {level(tree(), 0)}
      </Show>
    </section>
  );
}
