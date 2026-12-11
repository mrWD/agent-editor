import { selectAll } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import { EditorSelection, type EditorState } from '@codemirror/state';
import { keymap, type EditorView, type KeyBinding } from '@codemirror/view';
import { canPaste, copyText, readClipboard } from '../core/clipboard';
import { seedOf } from '../core/find';
import { askedByKeys, type MenuItem } from '../core/menu';
import { authorsField } from '../editor/marks';

/**
 * What a right click offers in the code: the clipboard, the language server,
 * the agent, and what the agent wrote in the file.
 *
 * Nothing is done here that a key does not do already: "Go to definition",
 * "Ask the agent" and "Find" run the very command their key runs, looked up
 * in the editor's own table of keys.
 */

/** What is known of the place in the code that was clicked. */
export type CodeAbout = {
  /** Something is selected. */
  selection: boolean;
  /** The line under the pointer was written by the agent and is not reviewed yet. */
  agentLine: boolean;
  /** The file has lines of the agent that are not reviewed yet. */
  agentLines: number;
  /** The file has edits that are not saved. */
  dirty: boolean;
  /** The language server of the file answers "where is this defined?". */
  definition: boolean;
  /** "Paste" can be offered here (see `clipboard`). */
  paste: boolean;
  agentName: string;
  /** Nobody but the user works on the task: there is no agent to ask. */
  byHand?: boolean;
};

/** What the items do. */
export type CodeDoes = {
  definition: () => void;
  cut: () => unknown;
  copy: () => unknown;
  paste: () => unknown;
  selectAll: () => void;
  /** Asks the agent about the selection, or about the line when nothing is selected. */
  ask: () => void;
  find: () => void;
  /** Shows the search of the whole project, with the selection as what to look for. */
  findInProject: () => void;
  save: () => void;
  keep: () => unknown;
  undo: () => unknown;
};

/** The items of the code, from what is known of the place. Pure, so it can be checked without an editor. */
export function codeItems(about: CodeAbout, does: CodeDoes): MenuItem[] {
  const needsSelection = about.selection ? undefined : 'Nothing is selected';
  const items: MenuItem[] = [];
  if (about.definition) {
    items.push({ group: 'open', label: 'Go to definition', keys: 'F12', run: does.definition });
  }
  if (about.dirty) items.push({ group: 'edit', label: 'Save', keys: 'Mod+S', run: does.save });
  if (about.agentLine) {
    items.push({ group: 'edit', label: `Keep what ${about.agentName} wrote in this file`, run: does.keep });
    items.push({
      group: 'danger',
      label: `Undo what ${about.agentName} wrote in this file`,
      disabled: about.dirty ? 'Save your own edits first' : undefined,
      run: does.undo,
    });
  }
  items.push({ group: 'clipboard', label: 'Cut', keys: 'Mod+X', disabled: needsSelection, run: does.cut });
  items.push({ group: 'clipboard', label: 'Copy', keys: 'Mod+C', disabled: needsSelection, run: does.copy });
  if (about.paste) items.push({ group: 'clipboard', label: 'Paste', keys: 'Mod+V', run: does.paste });
  items.push({ group: 'clipboard', label: 'Select all', keys: 'Mod+A', run: does.selectAll });
  if (!about.byHand) {
    items.push(
      about.selection
        ? { group: 'agent', label: `Ask ${about.agentName} about the selection`, keys: 'Mod+K', run: does.ask }
        : { group: 'agent', label: `Ask ${about.agentName} about this line`, run: does.ask },
    );
  }
  items.push({ group: 'view', label: 'Find…', keys: 'Mod+F', run: does.find });
  items.push({ group: 'view', label: 'Find in the project…', keys: 'Mod+Shift+F', run: does.findInProject });
  return items;
}

/** The command a key of the editor runs, as the file on screen has it bound. */
function bound(state: EditorState, key: string): KeyBinding | undefined {
  return state
    .facet(keymap)
    .flat()
    .find((binding) => binding.key === key);
}

/** What the editor's screen lends to the menu of the code. */
export type CodeContext = {
  view: EditorView;
  path: string;
  dirty: boolean;
  agentLines: number;
  agentName: string;
  /** Nobody but the user works on the task: the menu offers no question to an agent. */
  byHand?: boolean;
  /** Asks the agent about lines of the file: they go along with the next message. */
  ask: (path: string, fromLine: number, toLine: number, text: string) => void;
  save: (path: string) => void;
  keep: (path: string) => unknown;
  undo: (path: string) => unknown;
  /** Shows the search of the whole project. With `query` that is looked for at once. */
  findInProject: (query: string | null) => void;
};

/**
 * The menu of the code for a right click. The caret goes where the click was,
 * unless the click was on the selection: "Paste" then pastes where the user
 * pointed, and "Copy" copies what they selected.
 */
export function codeMenu(
  event: MouseEvent,
  context: CodeContext,
): { items: MenuItem[]; label: string; at: { x: number; y: number } | null } {
  const { view, path } = context;
  // A Mac selects the word under a right click just before it tells the page, also the last word
  // of a line for a click in the empty room after it. The editor has not heard of that yet, and
  // is not told: here a right click is a place in the code, the way it is in other code editors.
  // Giving the editor the keyboard below puts the page's selection back in line with its own.
  let at = view.state.selection.main.head;
  if (!askedByKeys()) {
    // The nearest place in the text: a click on an empty line, or past the end of one, is a place too.
    const clicked = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    const range = view.state.selection.main;
    at = clicked;
    if (range.empty || clicked < range.from || clicked > range.to) {
      view.dispatch({ selection: EditorSelection.cursor(clicked) });
    }
  }
  view.focus();

  const state = view.state;
  const range = state.selection.main;
  const line = state.doc.lineAt(Math.min(at, state.doc.length));
  const authors = state.field(authorsField, false);
  const definition = bound(state, 'F12');
  const askKey = bound(state, 'Mod-k');
  const selected = () =>
    view.state.selection.ranges
      .filter((one) => !one.empty)
      .map((one) => view.state.sliceDoc(one.from, one.to))
      .join(view.state.lineBreak);

  const items = codeItems(
    {
      selection: !range.empty,
      agentLine: authors?.[line.number - 1] === 'a',
      agentLines: context.agentLines,
      dirty: context.dirty,
      definition: definition !== undefined,
      paste: canPaste(),
      agentName: context.agentName,
      byHand: context.byHand,
    },
    {
      definition: () => {
        // The key asks about the place of the caret; the menu asks about the place that was clicked.
        if (view.state.selection.main.empty) view.dispatch({ selection: EditorSelection.cursor(at) });
        definition?.run?.(view);
      },
      cut: async () => {
        const text = selected();
        await copyText(text);
        view.dispatch(view.state.replaceSelection(''), { userEvent: 'delete.cut', scrollIntoView: true });
      },
      copy: () => copyText(selected()),
      paste: async () => {
        const text = await readClipboard();
        if (text === '') throw new Error('There is no text on the clipboard.');
        view.dispatch(view.state.replaceSelection(view.state.toText(text)), {
          userEvent: 'input.paste',
          scrollIntoView: true,
        });
        view.focus();
      },
      selectAll: () => void selectAll(view),
      ask: () => {
        // With a selection this is the key's own command, lines counted the way the key counts them.
        if (!view.state.selection.main.empty && askKey?.run?.(view)) return;
        context.ask(path, line.number, line.number, line.text);
      },
      find: () => void openSearchPanel(view),
      // A selection on one line is what to look for; without one the search opens as it was left.
      findInProject: () => {
        const now = view.state.selection.main;
        context.findInProject(seedOf(view.state.sliceDoc(now.from, now.to)));
      },
      save: () => context.save(path),
      keep: () => context.keep(path),
      undo: () => context.undo(path),
    },
  );
  // Asked for from the keyboard, the menu stands under the caret.
  const caret = askedByKeys() ? view.coordsAtPos(view.state.selection.main.head) : null;
  return { items, label: `Code of ${path}`, at: caret ? { x: caret.left, y: caret.bottom } : null };
}
