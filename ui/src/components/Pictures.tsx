import { createStore } from 'solid-js/store';
import { For, Show, type JSX } from 'solid-js';
import { refusal, sizeWords } from '../core/pictures';
import { pictureUrl, type PictureName, type PictureToSend } from '../core/store';

/** A picture waiting in the message box: what will be sent, and an address to show it by until then. */
type Waiting = PictureToSend & { shown: string; size: number };

// The pictures of each task's unsent message. They live outside the pane, so they survive a look at another task.
const [waiting, setWaiting] = createStore<Record<string, { list: Waiting[]; problem: string | null }>>({});
const of = (taskId: string) => waiting[taskId] ?? { list: [], problem: null };

export const pictureCount = (taskId: string) => of(taskId).list.length;

const read = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error(`${file.name} could not be read.`));
    reader.readAsDataURL(file);
  });

/**
 * Puts pictures into the unsent message of a task. What cannot go is said next to the pictures.
 * They get here from the one button for everything that goes with a message, from a paste and
 * from a drop (see `Attached`), and from the Preview's screenshots.
 */
export async function addPictures(taskId: string, files: File[]): Promise<void> {
  let problem: string | null = null;
  for (const file of files) {
    const why = refusal(file, of(taskId).list.length);
    if (why) {
      problem = why;
      continue;
    }
    try {
      const shown = await read(file);
      const data = shown.slice(shown.indexOf(',') + 1);
      const one: Waiting = { name: file.name || 'picture', mimeType: file.type, data, shown, size: file.size };
      setWaiting(taskId, { list: [...of(taskId).list, one], problem: of(taskId).problem });
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
  }
  setWaiting(taskId, { list: of(taskId).list, problem });
}

/** Takes the pictures out of the message box to send them. `putBack` returns them if sending failed. */
export function takePictures(taskId: string): Waiting[] {
  const list = of(taskId).list;
  if (list.length > 0 || of(taskId).problem) setWaiting(taskId, { list: [], problem: null });
  return list;
}
export function putBack(taskId: string, list: PictureToSend[]) {
  if (list.length > 0) setWaiting(taskId, { list: list as Waiting[], problem: null });
}

/** The pictures waiting to be sent, above the message box, each with a way to leave it out. */
export function WaitingPictures(props: { taskId: string }): JSX.Element {
  const mine = () => of(props.taskId);
  const remove = (index: number) =>
    setWaiting(props.taskId, { list: mine().list.filter((_, at) => at !== index), problem: null });
  return (
    <>
      <Show when={mine().list.length > 0}>
        <ul class="pictures waiting" aria-label="Pictures that go with your message">
          <For each={mine().list}>
            {(picture, index) => (
              <li>
                <img src={picture.shown} alt="" />
                <span class="name">{picture.name}</span>
                <span class="size">{sizeWords(picture.size)}</span>
                <button type="button" aria-label={`Leave ${picture.name} out`} onClick={() => remove(index())}>
                  ×
                </button>
              </li>
            )}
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

/** The pictures of a message that was sent, in the conversation. Each opens whole in a new tab. */
export function MessagePictures(props: { taskId: string; images: PictureName[] }): JSX.Element {
  return (
    <Show when={props.images.length > 0}>
      <ul class="pictures sent" aria-label="Pictures sent with this message">
        <For each={props.images}>
          {(picture) => (
            <li>
              <a href={pictureUrl(props.taskId, picture)} target="_blank" rel="noreferrer" title={picture.name}>
                <img src={pictureUrl(props.taskId, picture)} alt={picture.name} loading="lazy" />
              </a>
            </li>
          )}
        </For>
      </ul>
    </Show>
  );
}
