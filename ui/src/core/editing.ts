import { createSignal } from 'solid-js';
import { core } from './client';

/** Which key takes the suggestion picked in the list of completions. */
export type AcceptWith = 'tab' | 'enter' | 'either';

/** One step of indentation: tabs, or so many spaces. For tabs, `size` is how wide a tab is shown. */
export type Indent = { size: number; tabs: boolean };

/** The indentation of the files whose endings (or whole names) a rule names. */
export type IndentRule = Indent & { extensions: string[] };

/** What the user chose for typing in the editor. Kept by the core, for every project. */
export type Editing = {
  acceptWith: AcceptWith;
  /** The indentation of all files, and the rules that override it. */
  indent: Indent & { rules: IndentRule[] };
};

/** What the editor comes with. The core says the same; this holds until its answer is there. */
export const EDITING_DEFAULT: Editing = {
  acceptWith: 'tab',
  indent: {
    size: 4,
    tabs: false,
    rules: [
      {
        extensions: [
          'js',
          'jsx',
          'ts',
          'tsx',
          'mjs',
          'cjs',
          'json',
          'html',
          'css',
          'scss',
          'vue',
          'svelte',
          'yaml',
          'yml',
          'md',
        ],
        size: 2,
        tabs: false,
      },
      { extensions: ['go', 'Makefile'], size: 4, tabs: true },
    ],
  },
};

/** The widest indentation the core takes. */
const WIDEST = 8;
/** What is said about a width the core would refuse. */
export const WIDTH_PROBLEM = `The width of an indentation is a whole number from 1 to ${WIDEST}.`;

/** A width of indentation as it was typed, or `null` when it is no width. */
export function readWidth(text: string): number | null {
  const typed = text.trim();
  if (!/^\d+$/.test(typed)) return null;
  const width = Number(typed);
  return width >= 1 && width <= WIDEST ? width : null;
}

/** File endings as they were typed on one line: parted by commas or spaces, with or without their dots. */
export function readEndings(text: string): string[] {
  const endings: string[] = [];
  for (const part of text.split(/[\s,;]+/)) {
    const ending = part.replace(/^\*?\.+/, '');
    if (ending !== '' && !endings.some((known) => known.toLowerCase() === ending.toLowerCase())) endings.push(ending);
  }
  return endings;
}

const [editing, setEditing] = createSignal<Editing>(EDITING_DEFAULT);
const listeners = new Set<(now: Editing) => void>();

/** What holds for typing in the editor right now. Reactive. */
export { editing };

function take(now: Editing | undefined) {
  // An older core says nothing about the editor: what it comes with stays.
  if (!now?.indent || !Array.isArray(now.indent.rules)) return;
  setEditing(now);
  for (const listener of listeners) listener(now);
}

/**
 * Calls `listener` whenever the settings for typing change, for code that is
 * not drawn by the interface's own means, such as the editor of a task.
 * Returns a function that stops it.
 */
export function onEditing(listener: (now: Editing) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

let watching = false;

/** Keeps the settings for typing current: read once, and again whenever any window changes them. Call once. */
export function watchEditing() {
  if (watching) return;
  watching = true;
  const read = () =>
    core
      .request<{ editor?: Editing }>('settings.get')
      .then((settings) => take(settings.editor))
      .catch(() => {
        // Without the core's answer the editor types as it comes.
      });
  core.onEvent((event) => {
    // A change carries the editor's part with it, so nothing is asked again.
    if (event.event === 'settings.changed') take(event.data?.editor as Editing | undefined);
    // The connection is there, for the first time or again: the core may be another one.
    else if (event.event === 'link.open') void read();
  });
  if (core.status() === 'open') void read();
}
