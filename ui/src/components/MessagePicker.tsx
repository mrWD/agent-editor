import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, Show, type JSX } from 'solid-js';
import {
  commandAt,
  commandsFor,
  entriesFor,
  mentionAt,
  stepIn,
  withoutMention,
  type Command,
  type Entry,
  type Mention,
} from '../core/attached';
import { searchFiles } from '../core/store';
import { FileIcon } from './FileIcon';

/** What the list is open for: a file to find after "@", or a command after "/". */
type Asked = { kind: 'mention'; mention: Mention } | { kind: 'command'; query: string };
type Row = { kind: 'entry'; entry: Entry } | { kind: 'command'; command: Command };

const baseName = (path: string) => path.split('/').pop() ?? path;
const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** One line of the list: what it is, and a few words about it. */
function rowWords(row: Row): JSX.Element {
  if (row.kind === 'command') {
    return (
      <>
        <span class="mono what">/{row.command.name}</span>
        <span class="hint">
          {row.command.description}
          <Show when={row.command.input?.hint}>{(hint) => <span class="then"> Then: {hint()}</span>}</Show>
        </span>
      </>
    );
  }
  const entry = row.entry;
  if ('path' in entry) {
    return (
      <>
        <FileIcon path={entry.path} isDir={entry.kind === 'folder'} />
        <span class="what">{baseName(entry.path)}</span>
        <span class="hint mono">{entry.kind === 'folder' ? `${entry.path}/` : folderOf(entry.path)}</span>
      </>
    );
  }
  return (
    <>
      <span class="what">{entry.label}</span>
      <span class="hint">{entry.hint}</span>
    </>
  );
}

/**
 * The list that opens over the message box: the files and folders of the
 * project and what the editor can add, after "@"; the agent's own commands,
 * after "/" in an empty box. The keyboard stays in the box all along: the
 * arrows move through the list, Enter or Tab takes a line, Escape closes the
 * list and leaves the text as it is.
 */
export function createPicker(options: {
  taskId: () => string;
  box: () => HTMLTextAreaElement | undefined;
  setText: (text: string) => void;
  commands: () => Command[];
  /** The files open in the editor, the one in front first: offered before anything is typed. */
  open: () => string[];
  /** Adds what was picked to the message. */
  take: (entry: Entry) => void;
  agentName: () => string;
}) {
  const listId = createUniqueId();
  const [asked, setAsked] = createSignal<Asked | null>(null);
  const [found, setFound] = createSignal<string[]>([]);
  const [at, setAt] = createSignal(0);
  // Where the word begins that the list was closed on with Escape. The list stays closed for that word:
  // an "@" that was not meant to find a file can be typed to its end, and Enter then sends the message.
  let closedAt: number | null = null;

  const query = () => {
    const now = asked();
    return now === null ? null : now.kind === 'mention' ? now.mention.query : now.query;
  };

  const rows = createMemo<Row[]>(() => {
    const now = asked();
    if (!now) return [];
    if (now.kind === 'command') {
      return commandsFor(now.query, options.commands()).map((command): Row => ({ kind: 'command', command }));
    }
    return entriesFor(now.mention.query, found(), options.open()).map((entry): Row => ({ kind: 'entry', entry }));
  });
  const isOpen = () => rows().length > 0;
  const activeId = () => (isOpen() ? `${listId}-${Math.min(at(), rows().length - 1)}` : undefined);

  // The files are looked for a moment after the last key, in the task the box belongs to.
  createEffect(
    on(
      () => {
        const now = asked();
        return now?.kind === 'mention' ? now.mention.query.trim() : null;
      },
      (wanted) => {
        if (wanted === null || wanted === '') {
          setFound([]);
          return;
        }
        const taskId = options.taskId();
        let stale = false;
        const timer = setTimeout(() => {
          searchFiles(taskId, wanted, 20).then(
            ({ hits }) => !stale && setFound(hits.map((hit) => hit.path)),
            () => !stale && setFound([]),
          );
        }, 80);
        onCleanup(() => {
          stale = true;
          clearTimeout(timer);
        });
      },
    ),
  );
  // Another list starts at its first line; the line the keyboard is on stays in view.
  createEffect(on(query, () => setAt(0), { defer: true }));
  createEffect(() => {
    const id = activeId();
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
  });

  /** Reads the box again: called whenever its text or the place of the caret may have changed. */
  const look = () => {
    const box = options.box();
    if (!box) return;
    const text = box.value;
    const caret = box.selectionStart ?? text.length;
    const command = options.commands().length > 0 ? commandAt(text, caret) : null;
    const mention = command === null ? mentionAt(text, caret) : null;
    // A command begins where the text does.
    const begins = command !== null ? 0 : (mention?.from ?? null);
    if (begins === null || begins !== closedAt) closedAt = null;
    if (closedAt !== null) {
      setAsked(null);
      return;
    }
    if (command !== null) setAsked({ kind: 'command', query: command });
    else setAsked(mention ? { kind: 'mention', mention } : null);
  };

  /** Closes the list. With `stay`, it does not open again for the word the caret is in. */
  const close = (stay = false) => {
    const now = asked();
    if (stay && now) closedAt = now.kind === 'mention' ? now.mention.from : 0;
    setAsked(null);
  };

  const put = (text: string, caret: number) => {
    options.setText(text);
    const box = options.box();
    if (!box) return;
    // The box shows the new text once the page has caught up; the caret goes where the text was taken from.
    box.value = text;
    box.focus();
    box.setSelectionRange(caret, caret);
  };

  const take = (row: Row | undefined) => {
    const now = asked();
    const box = options.box();
    if (!row || !now || !box) return;
    setAsked(null);
    if (row.kind === 'command') {
      const text = `/${row.command.name} `;
      put(text, text.length);
      return;
    }
    if (now.kind === 'mention') {
      const next = withoutMention(box.value, now.mention);
      put(next.text, next.caret);
    }
    options.take(row.entry);
  };

  /** The keys of the list. Gives `true` when the key was the list's, so the box does nothing with it. */
  const onKeyDown = (event: KeyboardEvent): boolean => {
    if (!isOpen() || event.isComposing) return false;
    const taken = () => {
      event.preventDefault();
      return true;
    };
    switch (event.key) {
      case 'ArrowDown':
        setAt(stepIn(rows().length, Math.min(at(), rows().length - 1), 1));
        return taken();
      case 'ArrowUp':
        setAt(stepIn(rows().length, Math.min(at(), rows().length - 1), -1));
        return taken();
      case 'Enter':
      case 'Tab':
        if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
        take(rows()[Math.min(at(), rows().length - 1)]);
        return taken();
      case 'Escape':
        close(true);
        // The key closed the list and nothing else: a panel around the box stays as it is.
        event.stopPropagation();
        return taken();
    }
    return false;
  };

  const label = () =>
    asked()?.kind === 'command'
      ? `Commands of ${options.agentName()}`
      : 'Files, folders and more to add to your message';

  const List = (): JSX.Element => (
    <Show when={isOpen()}>
      <ul class="picker" role="listbox" id={listId} aria-label={label()}>
        <For each={rows()}>
          {(row, index) => (
            <li
              role="option"
              id={`${listId}-${index()}`}
              aria-selected={index() === Math.min(at(), rows().length - 1)}
              // What a command does is a sentence: it is read whole, on as many lines as it takes.
              classList={{ tall: row.kind === 'command' }}
              // The press must not take the keyboard out of the box.
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => at() !== index() && setAt(index())}
              onClick={() => take(row)}
            >
              {rowWords(row)}
            </li>
          )}
        </For>
      </ul>
    </Show>
  );

  return { look, close, onKeyDown, isOpen, activeId, listId, List };
}
