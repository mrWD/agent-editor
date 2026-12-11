import { createSignal, For, Show, type JSX } from 'solid-js';
import { createStore } from 'solid-js/store';
import {
  chipWords,
  isPicture,
  refusalOfFile,
  refusalOfMore,
  sameThing,
  sentWords,
  type AttachedName,
  type Waiting,
} from '../core/attached';
import { attachedUrl } from '../core/store';
import { FileIcon } from './FileIcon';
import { addPictures } from './Pictures';

/**
 * What goes with a message besides pictures: the things that wait above the
 * message box until the message is sent, and the same things in the
 * conversation once it was.
 */

// What waits for each task's unsent message. It lives outside the pane, so it survives a look at another task.
const [waiting, setWaiting] = createStore<Record<string, { list: Waiting[]; problem: string | null }>>({});
const of = (taskId: string) => waiting[taskId] ?? { list: [], problem: null };

export const attachedCount = (taskId: string) => of(taskId).list.length;

/** Says why something could not be added, next to what waits. `null` takes it away. */
export function sayAttachProblem(taskId: string, problem: string | null) {
  setWaiting(taskId, { list: of(taskId).list, problem });
}

/** Adds one thing to the unsent message of a task. Gives `false`, with the reason said, when it cannot go. */
export function addWaiting(taskId: string, thing: Waiting): boolean {
  const list = of(taskId).list;
  // The same file or commit goes along once; asking for it again is not a mistake.
  if (list.some((other) => sameThing(other, thing))) {
    sayAttachProblem(taskId, null);
    return true;
  }
  const full = refusalOfMore(list);
  if (full) {
    sayAttachProblem(taskId, full);
    return false;
  }
  setWaiting(taskId, { list: [...list, thing], problem: null });
  return true;
}

const read = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error(`${file.name} could not be read.`));
    reader.readAsDataURL(file);
  });

/** What the agent of a task takes, as far as files go. */
export type TakesFiles = { name: string; pictures: boolean; audio: boolean };

/**
 * Puts files from the computer into the unsent message of a task: a picture
 * goes the way pictures go, anything else waits here. What cannot go is said
 * next to what waits.
 */
export async function addFiles(taskId: string, files: File[], agent: TakesFiles): Promise<void> {
  let problem: string | null = null;
  // The pictures go together, the way pictures go: what cannot be one is said next to them.
  const pictures = files.filter(isPicture);
  if (pictures.length > 0) {
    if (agent.pictures) await addPictures(taskId, pictures);
    else problem = `${agent.name} does not take pictures. Say it in words, or hand the task to an agent that does.`;
  }
  for (const file of files) {
    if (isPicture(file)) continue;
    const why = refusalOfFile(file, of(taskId).list, agent);
    if (why) {
      problem = why;
      continue;
    }
    try {
      const shown = await read(file);
      const data = shown.slice(shown.indexOf(',') + 1);
      const name = file.name || 'file';
      addWaiting(taskId, { kind: 'file', name, mimeType: file.type, data, size: file.size });
    } catch (error) {
      // A folder dragged in from outside the project reads as a file that cannot be read.
      problem = error instanceof Error && error.message ? error.message : `${file.name} could not be read.`;
    }
  }
  if (problem) sayAttachProblem(taskId, problem);
}

/** Takes what waits out of the message box to send it. `putBackAttached` returns it if sending failed. */
export function takeAttached(taskId: string): Waiting[] {
  const list = of(taskId).list;
  if (list.length > 0 || of(taskId).problem) setWaiting(taskId, { list: [], problem: null });
  return list;
}
export function putBackAttached(taskId: string, list: Waiting[]) {
  if (list.length > 0) setWaiting(taskId, { list, problem: null });
}

/** The task whose message box something dragged from the file tree is held over, if any. */
const [aimed, setAimed] = createSignal<string | null>(null);
export const aimedAt = aimed;
export const aimAt = (taskId: string | null) => void setAimed(taskId);

/**
 * A file let go anywhere but on a place that takes it would make the window show that file in
 * place of the editor. Such a drop is refused for the whole window. The places that take files,
 * the message box for one, have answered before the window is asked. Gives back how to undo it.
 */
export function refuseStrayDrops(): () => void {
  const refuse = (event: DragEvent) => {
    if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  };
  window.addEventListener('dragover', refuse);
  window.addEventListener('drop', refuse);
  return () => {
    window.removeEventListener('dragover', refuse);
    window.removeEventListener('drop', refuse);
  };
}

/** What waits to be sent, above the message box, each with a way to leave it out. */
export function WaitingAttached(props: { taskId: string; onIntoBox: (text: string) => void }): JSX.Element {
  const mine = () => of(props.taskId);
  const remove = (index: number) =>
    setWaiting(props.taskId, { list: mine().list.filter((_, at) => at !== index), problem: null });
  return (
    <>
      <Show when={mine().list.length > 0}>
        <ul class="attached waiting" aria-label="Goes with your message">
          <For each={mine().list}>
            {(thing, index) => {
              const words = () => chipWords(thing);
              return (
                <li>
                  <Show when={thing.kind === 'path' || thing.kind === 'file'}>
                    <FileIcon path={words().name} isDir={thing.kind === 'path' && thing.folder} />
                  </Show>
                  <span class="name" classList={{ mono: thing.kind === 'path' }} title={words().name}>
                    {words().name}
                  </span>
                  <Show when={words().more}>
                    <span class="more">{words().more}</span>
                  </Show>
                  <Show when={thing.kind === 'text' && thing.what === 'pasted' && thing}>
                    {(pasted) => (
                      <button
                        type="button"
                        class="btn tiny"
                        title="Put it into the message as plain text after all"
                        onClick={() => {
                          props.onIntoBox(pasted().text);
                          remove(index());
                        }}
                      >
                        Put it into the box
                      </button>
                    )}
                  </Show>
                  <button
                    type="button"
                    class="out"
                    aria-label={`Leave ${words().name} out`}
                    onClick={() => remove(index())}
                  >
                    ×
                  </button>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
      <Show when={mine().problem}>
        <p class="notice danger" role="alert">
          {mine().problem}
        </p>
      </Show>
    </>
  );
}

/**
 * What went with a message that was sent, in the conversation. A file of the
 * project opens in the editor, a commit in the Changes view; a file that was
 * kept opens in a new tab as plain text, or is saved, and never runs.
 */
export function MessageAttached(props: {
  taskId: string;
  attached: AttachedName[];
  onOpen: (path: string) => void;
  onCommit: (hash: string) => void;
}): JSX.Element {
  return (
    <Show when={props.attached.length > 0}>
      <ul class="attached sent" aria-label="Sent with this message">
        <For each={props.attached}>
          {(thing) => {
            const words = () => sentWords(thing);
            return (
              <li>
                <Show when={thing.kind === 'path' || thing.kind === 'file'}>
                  <FileIcon path={words().name} isDir={thing.kind === 'path' && thing.folder} />
                </Show>
                {thing.kind === 'path' && !thing.folder ? (
                  <button type="button" class="name mono link" onClick={() => props.onOpen(thing.path)}>
                    {words().name}
                  </button>
                ) : thing.kind === 'commit' ? (
                  <button type="button" class="name link" onClick={() => props.onCommit(thing.hash)}>
                    {words().name}
                  </button>
                ) : thing.kind === 'file' || thing.kind === 'text' ? (
                  <a
                    class="name"
                    href={attachedUrl(props.taskId, thing.id)}
                    target="_blank"
                    rel="noreferrer"
                    title="Open what was sent"
                  >
                    {words().name}
                  </a>
                ) : (
                  <span class="name mono">{words().name}</span>
                )}
                <Show when={words().more}>
                  <span class="more">{words().more}</span>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
    </Show>
  );
}
