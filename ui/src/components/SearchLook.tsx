import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js';
import { copyText } from '../core/clipboard';
import { stageOfTask } from '../core/requests';
import { changedWords, everyPlace, lastSaid, linesAround, type FoundIssue } from '../core/searchLook';
import { stageWord } from '../core/stages';
import {
  agentOf,
  gitShow,
  isByHand,
  peekFile,
  projectName,
  state,
  type ChatHit,
  type CommitHit,
  type ShownCommit,
  type Task,
} from '../core/store';
import { ago, Chip, modKey, StateGlyph } from './bits';
import { FileIcon } from './FileIcon';
import { HostMark } from './Previews';

/** What the preview beside the list of the search shows for the picked result. */
export type Look =
  /** A file of a task, at a line when it was found by a line of its code. */
  | { kind: 'file'; task: Task; path: string; line?: number; pathMarks: number[] }
  | { kind: 'task'; task: Task }
  | { kind: 'commit'; task: Task; hit: CommitHit }
  | { kind: 'chat'; task: Task; hit: ChatHit }
  | { kind: 'issue'; issue: FoundIssue; marks: number[] }
  /** A result with nothing more to show than a word on what Enter does: a command, an offer to look through the code. */
  | { kind: 'note'; text: string };

/** Text with some of its characters marked: what was looked for. */
export function Marked(props: { text: string; marks: number[] }): JSX.Element {
  // Runs of marked and plain characters, so a long text is a handful of nodes, not one per letter.
  const pieces = createMemo(() => {
    const marked = new Set(props.marks);
    const out: { text: string; on: boolean }[] = [];
    Array.from(props.text).forEach((char, index) => {
      const on = marked.has(index);
      const last = out[out.length - 1];
      if (last && last.on === on) last.text += char;
      else out.push({ text: char, on });
    });
    return out;
  });
  return <For each={pieces()}>{(piece) => (piece.on ? <mark>{piece.text}</mark> : <>{piece.text}</>)}</For>;
}

/**
 * What was read for the preview, kept while the search is open: going back to
 * a result shows it at once. A search opened anew reads again.
 */
const peeked = new Map<string, { text: string } | { problem: string }>();
const shown = new Map<string, ShownCommit | { problem: string }>();
export function forgetLooks() {
  peeked.clear();
  shown.clear();
}

/** A result is read only once the pick rests on it a moment: running through the list with the arrows reads nothing. */
const REST_MS = 70;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Reads what `key` names once the pick rests on it, and gives it back; `null`
 * while it is on its way. What was read before is given at once.
 */
function createReadOnRest<T>(
  key: () => string,
  kept: Map<string, T | { problem: string }>,
  read: (key: string) => Promise<T>,
): () => T | { problem: string } | null {
  const [got, setGot] = createSignal<{ key: string; value: T | { problem: string } } | null>(null);
  createEffect(
    on(key, (wanted) => {
      const known = kept.get(wanted);
      if (known) {
        setGot({ key: wanted, value: known });
        return;
      }
      let gone = false;
      const timer = setTimeout(() => {
        void read(wanted)
          .then(
            (value): T | { problem: string } => value,
            (error: unknown) => ({ problem: message(error) }),
          )
          .then((value) => {
            kept.set(wanted, value);
            if (!gone) setGot({ key: wanted, value });
          });
      }, REST_MS);
      onCleanup(() => {
        gone = true;
        clearTimeout(timer);
      });
    }),
  );
  return () => {
    const now = got();
    return now && now.key === key() ? now.value : null;
  };
}

const enterKey = () => (
  <kbd class="look-key" aria-hidden="true">
    ↵
  </kbd>
);
const taskKey = () => (
  <kbd class="look-key" aria-hidden="true">
    {modKey}↵
  </kbd>
);

type Acts = {
  /** What Enter does with the picked result. */
  open: () => void;
  /** What Cmd/Ctrl+Enter does: goes to the task the result belongs to. */
  toTask?: () => void;
  /** Gives the keyboard back to the search field after a press here. */
  refocus: () => void;
  /** Closes the search and goes to a task. */
  goToTask: (taskId: string) => void;
};

const trackerName = { github: 'GitHub', gitlab: 'GitLab', linear: 'Linear' } as const;

/**
 * A button that copies a text: its label says "Copied" for a moment after a
 * press, or that it could not copy. The keyboard goes back to the search field.
 */
function createCopy(text: () => string, label: string, refocus: () => void) {
  const [said, setSaid] = createSignal<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const show = (words: string) => {
    setSaid(words);
    clearTimeout(timer);
    timer = setTimeout(() => setSaid(null), 1500);
  };
  return {
    label: () => said() ?? label,
    press: () => {
      void copyText(text()).then(
        () => show('Copied'),
        () => show('Could not copy'),
      );
      refocus();
    },
  };
}

/**
 * The preview beside the list of the search: the picked result, larger. A
 * file shows its lines around what was found; a commit what it changed; a
 * task, a thing said and an issue what is known of them. Its buttons do what
 * Enter and Cmd/Ctrl+Enter do, and a little more.
 */
export function SearchLook(
  props: Acts & {
    look: Look | undefined;
    /** What was typed, marked in the lines shown. */
    query: string;
    /** The task on screen, if any. */
    hereId: string | undefined;
  },
): JSX.Element {
  return (
    <section class="look" aria-label="Picked result">
      <Show when={props.look} keyed>
        {(look) => {
          switch (look.kind) {
            case 'file':
              return <FileLook look={look} query={props.query} hereId={props.hereId} {...acts(props)} />;
            case 'task':
              return <TaskLook task={look.task} {...acts(props)} />;
            case 'commit':
              return <CommitLook look={look} {...acts(props)} />;
            case 'chat':
              return <ChatLook look={look} {...acts(props)} />;
            case 'issue':
              return <IssueLook look={look} {...acts(props)} />;
            case 'note':
              return <p class="look-quiet">{look.text}</p>;
          }
        }}
      </Show>
    </section>
  );
}

/** The presses of the picked result, handed on to the part of the preview that shows it. */
const acts = (props: Acts): Acts => ({
  get open() {
    return props.open;
  },
  get toTask() {
    return props.toTask;
  },
  get refocus() {
    return props.refocus;
  },
  get goToTask() {
    return props.goToTask;
  },
});

/** "shop · main": the project of a task and its branch. */
const whereOf = (task: Task) =>
  `${projectName(task.info.projectId)}${task.info.branch ? ` · ${task.info.branch}` : ''}`;

function FileLook(
  props: Acts & { look: Extract<Look, { kind: 'file' }>; query: string; hereId: string | undefined },
): JSX.Element {
  const owner = () => props.look.task;
  const read = createReadOnRest(
    () => `${owner().info.id}\n${props.look.path}`,
    peeked,
    async (key) => {
      const [taskId = '', path = ''] = key.split('\n');
      return { text: (await peekFile(taskId, path)).file.text };
    },
  );
  const stretch = createMemo(() => {
    const got = read();
    return got && 'text' in got ? linesAround(got.text, props.look.line) : null;
  });
  // Who changed this file and has not reviewed it yet: in this task, and in the other tasks of its project.
  const changers = createMemo(() => {
    const mine = owner();
    const path = props.look.path;
    return Object.values(state.tasks)
      .filter((task) => task.info.projectId === mine.info.projectId)
      .flatMap((task) => {
        const file = task.changed.find((one) => one.path === path);
        return file ? [{ task, file }] : [];
      })
      .sort((a, b) => Number(b.task === mine) - Number(a.task === mine))
      .slice(0, 3);
  });
  const copy = createCopy(
    () => props.look.path,
    'Copy path',
    () => props.refocus(),
  );
  return (
    <>
      <div class="look-head">
        <FileIcon path={props.look.path} />
        <span class="look-path mono">
          <Marked text={props.look.path} marks={props.look.pathMarks} />
        </span>{' '}
        <span class="look-where">{whereOf(owner())}</span>{' '}
        <Show when={stretch()}>
          {(known) => (
            <span class="look-at">
              {props.look.line
                ? `line ${props.look.line} of ${known().total}`
                : `${known().total} ${known().total === 1 ? 'line' : 'lines'}`}
            </span>
          )}
        </Show>
      </div>
      <For each={changers()}>
        {(one) => (
          <p class="look-who">
            <Show when={one.file.agentLines > 0} fallback={<Chip agentId="you" short="You" flat />}>
              <Chip agentId={one.task.info.agentId} short={agentOf(one.task)?.short ?? 'Ag'} flat />
            </Show>{' '}
            <span>
              {changedWords(agentOf(one.task)?.name ?? 'The agent', one.file.agentLines, one.file.yourLines)} in
            </span>{' '}
            <Show when={one.task.info.id !== props.hereId} fallback={<span>this task</span>}>
              <button type="button" class="link-button look-task" onClick={() => props.goToTask(one.task.info.id)}>
                {one.task.info.title}
              </button>
            </Show>
          </p>
        )}
      </For>
      <div class="look-code mono" classList={{ quiet: !stretch() }}>
        <Show when={read()}>
          {(got) => {
            const known = got();
            return 'problem' in known ? (
              <p class="look-quiet">{known.problem}</p>
            ) : (
              <Show when={stretch()?.total} fallback={<p class="look-quiet">The file is empty.</p>}>
                <For each={stretch()?.lines}>
                  {(text, index) => {
                    const number = () => (stretch()?.first ?? 1) + index();
                    return (
                      <div class="look-line" classList={{ found: number() === props.look.line }}>
                        <span class="look-n">{number()}</span>
                        <span class="look-text">
                          <Marked text={text} marks={everyPlace(text, props.query)} />
                        </span>
                      </div>
                    );
                  }}
                </For>
              </Show>
            );
          }}
        </Show>
      </div>
      <div class="look-actions">
        <button type="button" class="btn primary small" aria-keyshortcuts="Enter" onClick={() => props.open()}>
          Open in Code
          {enterKey()}
        </button>
        <Show when={props.toTask && owner().info.id !== props.hereId}>
          <button
            type="button"
            class="btn small"
            aria-keyshortcuts={`${modKey === '⌘' ? 'Meta' : 'Control'}+Enter`}
            onClick={() => props.toTask?.()}
          >
            Open its task
            {taskKey()}
          </button>
        </Show>
        <span class="grow" />
        <button type="button" class="btn ghost small" onClick={() => copy.press()}>
          {copy.label()}
        </button>
      </div>
    </>
  );
}

function TaskLook(props: Acts & { task: Task }): JSX.Element {
  const said = () => lastSaid(props.task.feed);
  const agent = () => agentOf(props.task);
  const changed = () => props.task.changed;
  return (
    <>
      <div class="look-head">
        <StateGlyph state={props.task.info.state} byHand={isByHand(props.task)} />
        <span class="look-title">{props.task.info.title}</span> <span class="look-at">{ago(props.task.lastAt)}</span>
      </div>
      <p class="look-sub">
        <Show when={!isByHand(props.task)}>
          <Chip agentId={props.task.info.agentId} short={agent()?.short ?? 'Ag'} flat />{' '}
          <span>{agent()?.name ?? 'Agent'} ·</span>{' '}
        </Show>
        <span>
          {projectName(props.task.info.projectId)} · {stageWord(stageOfTask(props.task))}
        </span>
        <Show when={props.task.info.branch}>
          {(branch) => (
            <>
              {' '}
              <span class="mono look-branch">{branch()}</span>
            </>
          )}
        </Show>
      </p>
      <p class="look-label">{props.task.info.state === 'running' ? 'Working now. Said last' : 'Said last'}</p>
      <p class="look-said">{said() ?? 'Nothing said yet.'}</p>
      <Show when={changed().length > 0}>
        <p class="look-label">
          Not reviewed yet: {changed().length} {changed().length === 1 ? 'file' : 'files'}
        </p>
        <ul class="look-files">
          <For each={changed().slice(0, 6)}>
            {(file) => (
              <li>
                <FileIcon path={file.path} />
                <span class="mono look-file">{file.path}</span>
                <span class="look-lines">
                  {file.agentLines + file.yourLines} {file.agentLines + file.yourLines === 1 ? 'line' : 'lines'}
                </span>
              </li>
            )}
          </For>
          <Show when={changed().length > 6}>
            <li class="look-more">and {changed().length - 6} more</li>
          </Show>
        </ul>
      </Show>
      <div class="look-actions">
        <button type="button" class="btn primary small" aria-keyshortcuts="Enter" onClick={() => props.open()}>
          Open task
          {enterKey()}
        </button>
      </div>
    </>
  );
}

function CommitLook(props: Acts & { look: Extract<Look, { kind: 'commit' }> }): JSX.Element {
  const read = createReadOnRest(
    () => `${props.look.task.info.id}\n${props.look.hit.hash}`,
    shown,
    (key) => {
      const [taskId = '', hash = ''] = key.split('\n');
      return gitShow(taskId, hash);
    },
  );
  const commit = () => {
    const got = read();
    return got && !('problem' in got) ? got : null;
  };
  const copy = createCopy(
    () => props.look.hit.hash,
    'Copy id',
    () => props.refocus(),
  );
  return (
    <>
      <div class="look-head">
        <span class="mono look-id">{props.look.hit.short}</span>{' '}
        <span class="look-title">{props.look.hit.subject}</span>
      </div>
      <p class="look-sub">
        <span>
          {props.look.hit.author}, {ago(props.look.hit.at)} ·{' '}
          {props.look.hit.onBranch
            ? 'on the branch of this task'
            : `a commit of ${projectName(props.look.task.info.projectId)}`}
        </span>
      </p>
      <Show when={commit()?.body.trim()}>{(body) => <p class="look-said">{body()}</p>}</Show>
      <Show when={read() && 'problem' in read()! ? (read() as { problem: string }).problem : null}>
        {(problem) => <p class="look-quiet">{problem()}</p>}
      </Show>
      <Show when={commit()}>
        {(known) => (
          <>
            <p class="look-label">
              {known().files.length} {known().files.length === 1 ? 'file' : 'files'} changed
            </p>
            <ul class="look-files">
              <For each={known().files.slice(0, 8)}>
                {(file) => (
                  <li>
                    <FileIcon path={file.path} />
                    <span class="mono look-file">{file.path}</span>
                    <span class="look-lines">
                      {file.kind === 'added'
                        ? 'new'
                        : file.kind === 'deleted'
                          ? 'deleted'
                          : file.binary
                            ? 'binary'
                            : `+${file.added} −${file.removed}`}
                    </span>
                  </li>
                )}
              </For>
              <Show when={known().files.length > 8}>
                <li class="look-more">and {known().files.length - 8} more</li>
              </Show>
            </ul>
          </>
        )}
      </Show>
      <div class="look-actions">
        <button type="button" class="btn primary small" aria-keyshortcuts="Enter" onClick={() => props.open()}>
          Show in Changes
          {enterKey()}
        </button>
        <span class="grow" />
        <button type="button" class="btn ghost small" onClick={() => copy.press()}>
          {copy.label()}
        </button>
      </div>
    </>
  );
}

function ChatLook(props: Acts & { look: Extract<Look, { kind: 'chat' }> }): JSX.Element {
  const task = () => props.look.task;
  const hit = () => props.look.hit;
  return (
    <>
      <div class="look-head">
        <Show
          when={hit().who === 'you'}
          fallback={<Chip agentId={task().info.agentId} short={agentOf(task())?.short ?? 'Ag'} flat />}
        >
          <Chip agentId="you" short="You" flat />
        </Show>{' '}
        <span class="look-title">
          {hit().who === 'you' ? 'You said' : `${agentOf(task())?.name ?? 'The agent'} said`}
        </span>{' '}
        <span class="look-at">{ago(hit().at)}</span>
      </div>
      <p class="look-sub">
        <span>
          In {task().info.title} · {projectName(task().info.projectId)} · {stageWord(stageOfTask(task()))}
        </span>
      </p>
      <p class="look-said">
        <Marked text={hit().text} marks={Array.from({ length: hit().length }, (_, i) => hit().column + i)} />
      </p>
      <div class="look-actions">
        <button type="button" class="btn primary small" aria-keyshortcuts="Enter" onClick={() => props.open()}>
          Open its task
          {enterKey()}
        </button>
      </div>
    </>
  );
}

function IssueLook(props: Acts & { look: Extract<Look, { kind: 'issue' }> }): JSX.Element {
  const issue = () => props.look.issue;
  const task = () => (issue().taskId ? state.tasks[issue().taskId!] : undefined);
  const facts = () =>
    [
      trackerName[issue().host],
      issue().projectId ? projectName(issue().projectId!) : null,
      issue().state,
      issue().assignee,
      `changed ${ago(issue().updatedAt)}`,
    ].filter((fact): fact is string => Boolean(fact));
  return (
    <>
      <div class="look-head">
        <HostMark host={issue().host} />
        <span class="mono look-id">{issue().key}</span>{' '}
        <span class="look-title">
          <Marked text={issue().title} marks={props.look.marks} />
        </span>
      </div>
      <p class="look-sub">
        <span>{facts().join(' · ')}</span>
      </p>
      <Show when={issue().labels.length > 0}>
        <p class="look-labels">
          <For each={issue().labels}>{(label) => <span class="look-tag">{label}</span>}</For>
        </p>
      </Show>
      <p class="look-said" classList={{ quiet: !issue().body.trim() }}>
        {issue().body.trim() || 'No description.'}
      </p>
      <Show when={task()}>
        {(working) => (
          <p class="look-who">
            <StateGlyph state={working().info.state} byHand={isByHand(working())} />
            <span>
              A task works on it: {working().info.title} · {stageWord(stageOfTask(working()))}
            </span>
          </p>
        )}
      </Show>
      <div class="look-actions">
        <button type="button" class="btn primary small" aria-keyshortcuts="Enter" onClick={() => props.open()}>
          Show in Issues
          {enterKey()}
        </button>
        <Show when={props.toTask}>
          <button
            type="button"
            class="btn small"
            aria-keyshortcuts={`${modKey === '⌘' ? 'Meta' : 'Control'}+Enter`}
            onClick={() => props.toTask?.()}
          >
            Open its task
            {taskKey()}
          </button>
        </Show>
        <span class="grow" />
        <a class="btn ghost small" href={issue().url} target="_blank" rel="noreferrer" onClick={() => props.refocus()}>
          Open in {trackerName[issue().host]}
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M6 3H3v10h10v-3M9 3h4v4M13 3L7 9" />
          </svg>
        </a>
      </div>
    </>
  );
}
