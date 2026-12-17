import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import { bracketMatching, foldedRanges, foldEffect, indentOnInput, indentUnit } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  Text,
  Transaction,
  type Annotation as AnnotationValue,
  type Extension,
  type StateEffect,
  type TransactionSpec,
} from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  tooltips,
} from '@codemirror/view';
import { createStore } from 'solid-js/store';
import { editing, onEditing, type Editing } from '../core/editing';
import type { Run } from '../core/store';
import { lineChanges } from '../core/unsaved';
import { abbreviationKindOf, abbreviations, abbreviationSource } from './abbreviations';
import { completionKeys } from './accept';
import { blockSource } from './blocks';
import { folding } from './folding';
import { guides, isOffside } from './guides';
import { importFolding, importKindOf, withImportsFolded } from './importBlock';
import { indentInUse, type IndentInUse } from './indent';
import type { WrittenSnippet } from './snippetFiles';
import { snippets, snippetSource } from './snippets';
import type { Language } from './languages';
import { pinnedLines, scrollUnpinned } from './pinned';
import { agentLineCount, authorsField, authorsFromRuns, fromOutside, marks, setAuthors } from './marks';
import { ruler } from './ruler';
import { onTestMark, setTestMarks, testAtCaret, testsBase, testsColumn, type TestMark } from './tests';
import { graphite } from './theme';

/** What the rest of the interface wants to know about an open file as it changes. */
export type FileMeta = {
  dirty: boolean;
  line: number;
  column: number;
  /** Lines of the selection when something is selected. */
  selection: { fromLine: number; toLine: number } | null;
  /** How many lines of the agent are not reviewed yet. */
  agentLines: number;
};

/** Where a file was left: its selection, and the first line in view. */
export type Place = { anchor: number; head: number; top: number };

/**
 * Marks the unsaved text of a file being brought back after the window was closed. It counts as
 * the user's own lines, but it is not typing: an agent at work is not stopped by it.
 */
const restoring = Annotation.define<boolean>();
/**
 * Marks a change that one editor on screen was handed because the same file changed in another, or
 * because the file itself was changed for all of them: it is not handed on a second time.
 */
const synced = Annotation.define<boolean>();
/** How many letters the steps of undo of one file may take when they are written down to be kept. */
const UNDO_MOST = 1024 * 1024;

export type HostOptions = {
  /** The agent's two letters, shown on its lines. */
  short: string;
  onMeta: (path: string, meta: FileMeta) => void;
  onSave: (path: string) => void;
  /** The user changed the text with their own hands. */
  onUserEdit: (path: string) => void;
  /** The user pressed the ask key with code selected. */
  onAsk: (path: string, fromLine: number, toLine: number, text: string) => void;
  /** A file is no longer held. */
  onClosed?: (path: string) => void;
  /** The text of a file changed, by whatever hand. */
  onText?: (path: string) => void;
  /** The caret or the scroll of the file on screen moved. */
  onPlace?: (path: string) => void;
  /** The key that cuts the code into two panes was pressed in a pane. */
  onSplit?: (side: 'right' | 'down') => void;
  /** The mark of a test was pressed, or the key that runs the test the caret is in. */
  onTest?: (path: string, mark: TestMark) => void;
};

/**
 * One editor on screen: the pane it is in, and the file it shows. The first editor to show a file
 * shows the file itself. An editor that shows a file another one shows already is a `mirror`: it
 * has the same text, kept the same change by change, and a caret, a scroll and folds of its own.
 */
type Shown = { id: string; view: EditorView; current: string | null; mirror: boolean };

/**
 * The editors on screen, one in each pane of the code, and the state of every open file behind
 * them. Switching files in a pane swaps the state, so each file keeps its own undo history, caret
 * and scroll position while it is open. A file shown in two panes at once is one file: what is
 * typed in one is in the other at once, and undo takes back the last change whichever pane made it.
 */
export class EditorHost {
  /** The editors on screen, by the pane each is in. */
  private shown = new Map<string, Shown>();
  private byView = new WeakMap<EditorView, Shown>();
  /** The pane the user is in. */
  private frontId: string | null = null;
  /** Whether Shift was held when the last key went down. */
  private shiftHeld = false;
  private states = new Map<string, EditorState>();
  private saved = new Map<string, Text>();
  /** What the state of each held file was made of, and its language once that is fetched: to make it anew with its steps of undo. */
  private made = new Map<string, { extensions: Extension[]; language: Extension | null }>();
  private scrolls = new Map<string, number>();
  /** The first line in view of each file behind, as it was when it was left. */
  private tops = new Map<string, number>();
  /** Files brought back with a line to show at the top the first time they are on screen. */
  private placeTops = new Map<string, number>();
  private language = new Compartment();
  /** The key that takes a suggestion, as Settings say. The same for every file. */
  private keys = new Compartment();
  /** The indentation of a file: Settings and the file's own text decide it, file by file. */
  private indent = new Compartment();
  /** The line that shows where a line of code gets too long, as Settings say. The same for every file. */
  private ruler = new Compartment();
  /** The first lines of the blocks around the top of the screen, pinned above the code as Settings say. The same for every file. */
  private pinned = new Compartment();
  /** Whether abbreviations are offered in a file, as Settings say, and as what kind of file. */
  private abbreviated = new Compartment();
  /** The snippets a file is offered: the user's own, the project's, and the skeleton it can start as. */
  private snipped = new Compartment();
  /** The snippets the project brings in its files of snippets, as last read. */
  private ofProject: WrittenSnippet[] = [];
  /** The column with the marks of the tests: only a file that holds tests has it. */
  private tests = new Compartment();
  /** The marks each file was last given, to tell a change from the same again. */
  private testMarks = new Map<string, string>();
  private base: Extension;
  /** What Settings say about typing, as last heard. */
  private editing: Editing = editing();
  private stopEditing: () => void;
  /** The indentation each open file is edited with, for whoever shows it. */
  private indents;
  private setIndents;
  /** Where completions, hover texts and problems pop up: outside the editor, so its frame cuts none of them off. */
  private popups: HTMLElement;

  constructor(private options: HostOptions) {
    const [indents, setIndents] = createStore<Record<string, IndentInUse | undefined>>({});
    this.indents = indents;
    this.setIndents = setIndents;
    this.popups = document.createElement('div');
    this.popups.className = 'editor-popups';
    document.body.append(this.popups);
    this.base = [
      marks(options.short),
      lineNumbers(),
      testsBase,
      onTestMark.of((view, mark) => {
        const path = this.byView.get(view)?.current;
        if (path) this.options.onTest?.(path, mark);
      }),
      folding(),
      highlightActiveLineGutter(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      // Which key takes a suggestion is the user's choice: see `keys`.
      autocompletion({ defaultKeymap: false }),
      // Whole blocks, such as `try` with what catches an error, are suggested in every file whose language has
      // them, and so are abbreviations, such as `!` for the skeleton of a page.
      // Before both stand the snippets the user wrote and the project brings.
      EditorState.languageData.of(() => [
        { autocomplete: snippetSource },
        { autocomplete: blockSource },
        { autocomplete: abbreviationSource },
      ]),
      // Placed from the corner of the window in every browser: left to itself, the editor does so in
      // some and falls back to its own frame in others, where the frame then cuts the popups off.
      tooltips({ parent: this.popups, position: 'absolute' }),
      highlightActiveLine(),
      highlightSelectionMatches(),
      // Long lines wrap: the design has no horizontal scrolling.
      EditorView.lineWrapping,
      search({ top: false }),
      keymap.of([
        {
          key: 'Mod-s',
          preventDefault: true,
          run: (view) => {
            const path = this.byView.get(view)?.current;
            if (path) this.options.onSave(path);
            return true;
          },
        },
        {
          // With code selected the key asks the agent about it; without, it falls through to the search.
          key: 'Mod-k',
          run: (view) => {
            const range = view.state.selection.main;
            const path = this.byView.get(view)?.current;
            if (range.empty || !path) return false;
            const doc = view.state.doc;
            const end = doc.lineAt(range.to);
            // A selection that ends at the very start of a line does not include that line.
            const toLine =
              end.from === range.to && end.number > doc.lineAt(range.from).number ? end.number - 1 : end.number;
            this.options.onAsk(path, doc.lineAt(range.from).number, toLine, doc.sliceString(range.from, range.to));
            return true;
          },
        },
        {
          // Runs the test the caret is in: what a press on its mark does, for who keeps to the keys.
          key: 'Mod-Shift-Enter',
          preventDefault: true,
          run: (view) => {
            const path = this.byView.get(view)?.current;
            const mark = testAtCaret(view.state);
            if (!path || !mark) return false;
            this.options.onTest?.(path, mark);
            return true;
          },
        },
        // The code is cut into two panes: this file is in both.
        { key: 'Mod-\\', preventDefault: true, run: () => (this.options.onSplit?.('right'), true) },
        { key: 'Mod-Alt-\\', preventDefault: true, run: () => (this.options.onSplit?.('down'), true) },
        // Undo belongs to the file, not to the pane: in a second pane of a file it takes back the
        // file's last change, as it does in the first.
        // With Shift held the key is redo, whatever case its letter comes in: the editor looks a
        // letter up without Shift first, and with Caps Lock on (or from a test) the letter of
        // Ctrl+Shift+Z is a small one, which would undo instead.
        { key: 'Mod-z', preventDefault: true, run: (view) => !this.shiftHeld && this.history(view, undo) },
        { key: 'Mod-y', mac: 'Mod-Shift-z', preventDefault: true, run: (view) => this.history(view, redo) },
        { linux: 'Ctrl-Shift-z', preventDefault: true, run: (view) => this.history(view, redo) },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        // Undo and redo are bound above, for the file and not for the pane: the ready-made bindings
        // of the two would act on the pane's own history, and take a key meant for the other.
        ...historyKeymap.filter((binding) => binding.run !== undo && binding.run !== redo),
        indentWithTab,
      ]),
      // Whether Shift is held is noted before the keys are looked up: see the binding of undo.
      Prec.highest(
        EditorView.domEventHandlers({
          keydown: (event) => {
            this.shiftHeld = event.shiftKey;
            return false;
          },
        }),
      ),
      graphite,
      EditorView.contentAttributes.of({ 'aria-label': 'Code' }),
      EditorView.updateListener.of((update) => {
        const shown = this.byView.get(update.view);
        const path = shown?.current;
        if (!shown || !path) return;
        // What the user did in this pane, as against what the pane was handed from elsewhere.
        const own = update.transactions.filter((tr) => !tr.annotation(synced));
        for (const tr of own) if (tr.docChanged) this.passOn(path, tr, shown);
        if (shown.mirror) {
          // The file itself tells of its text; this pane only of where its caret is.
          if (own.length > 0 && (update.docChanged || update.selectionSet)) {
            const state = this.stateOf(path);
            if (state) this.options.onMeta(path, this.metaOf(path, state));
          }
          return;
        }
        if (
          update.docChanged &&
          update.transactions.some((tr) => tr.docChanged && !tr.annotation(fromOutside) && !tr.annotation(restoring))
        ) {
          this.options.onUserEdit(path);
        }
        if (update.docChanged) this.options.onText?.(path);
        else if (update.selectionSet) this.options.onPlace?.(path);
        if (
          update.docChanged ||
          update.selectionSet ||
          update.startState.field(authorsField) !== update.state.field(authorsField)
        ) {
          this.options.onMeta(path, this.metaOf(path, update.state));
        }
      }),
    ];
    this.stopEditing = onEditing((now) => this.applyEditing(now));
  }

  // ----- the editors on screen -----

  /** Puts an editor into a pane. It shows nothing until a file is shown in it. */
  addView(id: string, parent: HTMLElement) {
    if (this.shown.has(id)) return;
    const view = new EditorView({ parent, state: this.idleState() });
    const shown: Shown = { id, view, current: null, mirror: false };
    this.shown.set(id, shown);
    this.byView.set(view, shown);
    view.scrollDOM.addEventListener(
      'scroll',
      () => {
        if (!shown.current || shown.mirror) return;
        this.noteScroll(shown);
        this.options.onPlace?.(shown.current);
      },
      { passive: true },
    );
    this.frontId ??= id;
  }

  /** Takes the editor of a pane away. The files it showed stay open. */
  removeView(id: string) {
    const shown = this.shown.get(id);
    if (!shown) return;
    this.leave(shown);
    this.shown.delete(id);
    shown.view.destroy();
    if (this.frontId === id) this.frontId = this.shown.keys().next().value ?? null;
  }

  /** The user is in this pane now: its caret is the one that is told of. */
  front(id: string) {
    if (this.frontId === id || !this.shown.has(id)) return;
    this.frontId = id;
    const path = this.shown.get(id)!.current;
    const state = path ? this.stateOf(path) : undefined;
    if (path && state) this.options.onMeta(path, this.metaOf(path, state));
  }

  /** The editor of the pane the user is in. */
  get view(): EditorView | undefined {
    return (this.frontId ? this.shown.get(this.frontId) : undefined)?.view;
  }

  /** The editor of a pane. */
  viewOf(id: string): EditorView | undefined {
    return this.shown.get(id)?.view;
  }

  /** The file a pane shows. */
  shownIn(id: string): string | null {
    return this.shown.get(id)?.current ?? null;
  }

  /** The editor that shows the file itself, when one does. */
  private firstOf(path: string): Shown | undefined {
    for (const shown of this.shown.values()) if (shown.current === path && !shown.mirror) return shown;
    return undefined;
  }

  /** The other editors that show a file. */
  private mirrorsOf(path: string): Shown[] {
    return [...this.shown.values()].filter((shown) => shown.current === path && shown.mirror);
  }

  /** A pane stops showing its file. The file's state is kept for the next time. */
  private leave(shown: Shown) {
    if (shown.current && !shown.mirror) {
      this.states.set(shown.current, shown.view.state);
      this.noteScroll(shown);
    }
    shown.current = null;
    shown.mirror = false;
  }

  /** A change with the mark that it is not to be handed on again. */
  private handed(spec: TransactionSpec): TransactionSpec {
    const given = spec.annotations;
    const annotations: AnnotationValue<unknown>[] = Array.isArray(given) ? [...given] : given ? [given] : [];
    return { ...spec, annotations: [...annotations, synced.of(true)] };
  }

  /**
   * What the user changed in one pane of a file goes to the file's other panes, and to the file
   * itself when the pane is a second one, so they all read the same.
   */
  private passOn(path: string, tr: Transaction, from: Shown) {
    const annotations: AnnotationValue<unknown>[] = [synced.of(true)];
    const userEvent = tr.annotation(Transaction.userEvent);
    if (userEvent) annotations.push(Transaction.userEvent.of(userEvent));
    if (tr.annotation(Transaction.addToHistory) === false) annotations.push(Transaction.addToHistory.of(false));
    const spec: TransactionSpec = { changes: tr.changes, annotations };
    const first = this.firstOf(path);
    if (from.mirror) {
      if (first) first.view.dispatch(spec);
      else this.changeBehind(path, spec, true);
    }
    for (const mirror of this.mirrorsOf(path)) if (mirror !== from) mirror.view.dispatch(spec);
  }

  /** Changes a file no pane shows itself, and tells of it as its editor would. */
  private changeBehind(path: string, spec: TransactionSpec, byUser: boolean) {
    const state = this.states.get(path);
    if (!state) return;
    const next = state.update(spec).state;
    this.states.set(path, next);
    if (next.doc !== state.doc) {
      if (byUser) this.options.onUserEdit(path);
      this.options.onText?.(path);
    }
    this.options.onMeta(path, this.metaOf(path, next));
  }

  /** Undo and redo of the file a pane shows, whichever pane of that file the key was pressed in. */
  private history(view: EditorView, step: typeof undo): boolean {
    const shown = this.byView.get(view);
    const path = shown?.current;
    if (!shown || !path) return false;
    if (!shown.mirror) return step(view);
    const first = this.firstOf(path);
    if (first) return step(first.view);
    const state = this.states.get(path);
    if (!state) return false;
    return step({
      state,
      dispatch: (tr) => {
        this.states.set(path, tr.state);
        if (tr.docChanged) {
          const spec = this.handed({ changes: tr.changes, annotations: Transaction.userEvent.of('undo') });
          for (const mirror of this.mirrorsOf(path)) mirror.view.dispatch(spec);
          this.options.onUserEdit(path);
          this.options.onText?.(path);
        }
        this.options.onMeta(path, this.metaOf(path, tr.state));
      },
    });
  }

  /** Settings changed: every open file gets the new key for suggestions, the line for the longest line, the pinned lines and whether abbreviations are offered, and its indentation is looked at anew. */
  private applyEditing(now: Editing) {
    this.editing = now;
    for (const path of [...this.states.keys()]) {
      const state = this.stateOf(path);
      if (!state) continue;
      this.change(path, {
        effects: [
          this.keys.reconfigure(completionKeys(now.acceptWith)),
          this.indent.reconfigure(this.indentOf(path, state.doc.iterLines())),
          this.ruler.reconfigure(ruler(now.ruler)),
          this.pinned.reconfigure(pinnedLines(now.pinned ? now.pinnedMost : 0)),
          this.abbreviated.reconfigure(abbreviations(abbreviationKindOf(path), now.abbreviations)),
          this.snipped.reconfigure(this.snippetsOf(path)),
        ],
      });
    }
  }

  /** The snippets a file is offered, as Settings and the project have them now. */
  private snippetsOf(path: string): Extension {
    const { abbreviations: on, snippets: own, acceptWith } = this.editing;
    return snippets(path, on, own, this.ofProject, acceptWith);
  }

  /** The files of snippets of the project were read, for the first time or anew: every open file is offered what they hold now. */
  setProjectSnippets(read: WrittenSnippet[]) {
    this.ofProject = read;
    for (const path of [...this.states.keys()]) {
      if (this.stateOf(path)) this.change(path, { effects: this.snipped.reconfigure(this.snippetsOf(path)) });
    }
  }

  /**
   * The indentation a file is edited with, as a part of its state. Settings
   * decide it for a new or empty file; a file that is indented already keeps
   * its own, so it is never indented two ways.
   */
  private indentOf(path: string, lines: Iterable<string>): Extension {
    const use = indentInUse(path, lines, this.editing.indent);
    this.setIndents(path, use);
    return [indentUnit.of(use.tabs ? '\t' : ' '.repeat(use.size)), EditorState.tabSize.of(use.size)];
  }

  /** The indentation a file is edited with, and where it comes from. Reactive. */
  indentInUse(path: string): IndentInUse | undefined {
    return this.indents[path];
  }

  /**
   * What the editor holds while no file is on screen. The completion extension
   * is part of it for one reason: after a keystroke it keeps a timer that reads
   * its own field from whatever state the editor has when the timer fires. A
   * tab closed right after typing would otherwise end in an error nobody catches.
   */
  private idleState(): EditorState {
    return EditorState.create({ doc: '', extensions: [EditorState.readOnly.of(true), graphite, autocompletion()] });
  }

  /** What is told of a file: its text from the file itself, its caret from the pane the user is in when that pane shows it. */
  private metaOf(path: string, state: EditorState): FileMeta {
    const front = this.frontId ? this.shown.get(this.frontId) : undefined;
    const caret = front && front.current === path && front.mirror ? front.view.state : state;
    const range = caret.selection.main;
    const line = caret.doc.lineAt(range.head);
    const saved = this.saved.get(path);
    return {
      dirty: saved ? !state.doc.eq(saved) : false,
      line: line.number,
      column: range.head - line.from + 1,
      selection: range.empty
        ? null
        : { fromLine: caret.doc.lineAt(range.from).number, toLine: caret.doc.lineAt(range.to).number },
      agentLines: agentLineCount(state),
    };
  }

  /** The state of a file, whether it is on screen or behind. */
  stateOf(path: string): EditorState | undefined {
    return this.firstOf(path)?.view.state ?? this.states.get(path);
  }

  /**
   * Applies a change to a file wherever its state lives, and reports the result. Every pane that
   * shows the file gets it; a second pane keeps its own caret.
   */
  change(path: string, spec: TransactionSpec) {
    if (!this.states.has(path)) return;
    const first = this.firstOf(path);
    if (first) first.view.dispatch(this.handed(spec));
    else this.changeBehind(path, this.handed(spec), false);
    const mirrors = this.mirrorsOf(path);
    if (mirrors.length === 0) return;
    const { selection: _selection, ...rest } = spec;
    for (const mirror of mirrors) mirror.view.dispatch(this.handed(rest));
  }

  has(path: string): boolean {
    return this.states.has(path);
  }

  /** Starts holding a file. Its language is fetched in the background. */
  open(path: string, text: string, runs: Run[], language: Language) {
    const extensions = [
      this.base,
      this.language.of([]),
      this.keys.of(completionKeys(this.editing.acceptWith)),
      this.indent.of(this.indentOf(path, text.split(/\r\n?|\n/))),
      this.ruler.of(ruler(this.editing.ruler)),
      this.pinned.of(pinnedLines(this.editing.pinned ? this.editing.pinnedMost : 0)),
      this.abbreviated.of(abbreviations(abbreviationKindOf(path), this.editing.abbreviations)),
      this.snipped.of(this.snippetsOf(path)),
      this.tests.of([]),
      guides(isOffside(path)),
      importFolding(importKindOf(path)),
      authorsField.init((created) => authorsFromRuns(created.doc.lines, runs)),
    ];
    const created = EditorState.create({ doc: text, extensions });
    // Settings may ask for a file to open with its imports out of the way. A file that is open keeps its folds as they are.
    const state = this.editing.foldImports ? withImportsFolded(created) : created;
    this.states.set(path, state);
    this.saved.set(path, state.doc);
    const made: { extensions: Extension[]; language: Extension | null } = { extensions, language: null };
    this.made.set(path, made);
    void language.load().then(
      (extension) => {
        made.language = extension;
        if (this.has(path)) this.change(path, { effects: this.language.reconfigure(extension) });
      },
      () => {
        // Without its language a file is still editable, only not coloured.
      },
    );
  }

  /** Puts a held file on screen in a pane. */
  show(path: string, id: string) {
    const shown = this.shown.get(id);
    if (!shown || shown.current === path) return;
    this.leave(shown);
    // The file itself goes to the first pane that shows it; a pane after that gets the same text beside it.
    const state = this.stateOf(path);
    if (!state) {
      shown.view.setState(this.idleState());
      return;
    }
    shown.mirror = Boolean(this.firstOf(path));
    shown.current = path;
    shown.view.setState(state);
    const top = this.placeTops.get(path);
    const scroller = shown.view.scrollDOM;
    const wanted = this.scrolls.get(path) ?? 0;
    // Firefox, when an editor that was hidden is drawn again, goes back by itself to where it was
    // scrolled before it was hidden: the place of the file it showed then. It gives that up only
    // once the page has scrolled the editor itself, and setting the scroll the editor already has
    // does not count. So the editor is scrolled a hair past the place first, and then to it.
    // Without this a press on a line of a file just opened could land some lines below it.
    scroller.scrollTop = wanted + 1;
    if (top === undefined || shown.mirror) {
      scroller.scrollTop = wanted;
    } else {
      this.placeTops.delete(path);
      this.scrollToLine(shown.view, top);
    }
    this.options.onMeta(path, this.metaOf(path, state));
  }

  /** A pane shows no file: the one it showed is closed there, or still being read. */
  hide(id: string) {
    const shown = this.shown.get(id);
    if (!shown || !shown.current) return;
    this.leave(shown);
    shown.view.setState(this.idleState());
  }

  /** Whether an editor is drawn. While a file is being read, or another view is in front, it is not. */
  private drawn(view: EditorView): boolean {
    return view.scrollDOM.clientHeight > 0;
  }

  /**
   * Notes how far the file of a pane is scrolled. An editor that is not drawn reads as scrolled to
   * the top, so it is not asked then: what was noted while it was drawn stands.
   */
  private noteScroll(shown: Shown) {
    if (!shown.current || !this.drawn(shown.view)) return;
    this.scrolls.set(shown.current, shown.view.scrollDOM.scrollTop);
    this.tops.set(shown.current, this.topLine(shown.view));
  }

  /** The number of the first line in view of an editor. */
  private topLine(view: EditorView): number {
    const height = Math.max(0, view.scrollDOM.scrollTop - view.documentPadding.top);
    return view.state.doc.lineAt(view.lineBlockAtHeight(height).from).number;
  }

  private scrollToLine(view: EditorView, top: number) {
    const doc = view.state.doc;
    const line = doc.line(Math.min(Math.max(1, top), doc.lines));
    // The line was the first one on screen, under what was pinned there: it goes back to the very top.
    scrollUnpinned(view);
    view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'start' }) });
  }

  /** Where a held file is: its selection, and the first line in view. */
  placeOf(path: string): Place | null {
    const state = this.stateOf(path);
    if (!state) return null;
    const { anchor, head } = state.selection.main;
    const first = this.firstOf(path);
    const top =
      first && this.drawn(first.view)
        ? this.topLine(first.view)
        : (this.placeTops.get(path) ?? this.tops.get(path) ?? 1);
    return { anchor, head, top };
  }

  /** Puts the caret and the scroll of a held file back where they were left. */
  place(path: string, place: Place) {
    const state = this.stateOf(path);
    if (!state) return;
    const length = state.doc.length;
    const selection = EditorSelection.single(Math.min(place.anchor, length), Math.min(place.head, length));
    const first = this.firstOf(path);
    if (first) {
      first.view.dispatch({ selection });
      this.scrollToLine(first.view, place.top);
    } else {
      this.states.set(path, state.update({ selection }).state);
      this.scrolls.delete(path);
      this.placeTops.set(path, place.top);
    }
  }

  /**
   * Brings back text the user had typed and not saved, on top of the file as it is on disk. Only
   * the lines that differ change, so only they are marked as the user's. It is not a step to undo:
   * the editor opens with it, as it was left.
   */
  restoreText(path: string, text: string) {
    const state = this.stateOf(path);
    if (!state) return;
    const changes = lineChanges(state.doc.toString(), text);
    if (changes.length === 0) return;
    this.change(path, { changes, annotations: [restoring.of(true), Transaction.addToHistory.of(false)] });
  }

  /**
   * The steps undo goes back through in a file, written down to be kept with its unsaved text, or
   * `null` when there are none worth keeping. They fit the text as it is now and no other.
   */
  undoOf(path: string): unknown {
    const state = this.stateOf(path);
    if (!state) return null;
    const written = state.toJSON({ history: historyField }) as { history?: { done?: unknown[]; undone?: unknown[] } };
    const steps = written.history;
    if (!steps || ((steps.done?.length ?? 0) === 0 && (steps.undone?.length ?? 0) === 0)) return null;
    // The steps are a help, not the text: past a size they are left behind.
    return JSON.stringify(steps).length > UNDO_MOST ? null : { history: steps };
  }

  /**
   * Gives a file whose unsaved text was just brought back the steps of undo it was left with, so
   * what was typed can be taken back step by step as if the editor had never been left. `text` is
   * the text the steps were written down for: with any other text in the editor they are not used.
   * Says whether they were taken.
   */
  restoreUndo(path: string, text: string, kept: unknown): boolean {
    const state = this.stateOf(path);
    const made = this.made.get(path);
    const steps = (kept as { history?: unknown } | null)?.history;
    if (!state || !made || !steps || state.doc.toString() !== text) return false;
    let next: EditorState;
    try {
      next = EditorState.fromJSON(
        { doc: text, selection: state.selection.toJSON(), history: steps },
        { extensions: made.extensions },
        { history: historyField },
      );
      // Steps that do not fit the text would fail when the first one is taken: it is tried here, and not taken.
      undo({ state: next, dispatch: () => {} });
    } catch {
      return false;
    }
    // The lines keep the authors the bringing back gave them, and the file its language and its folds.
    const effects: StateEffect<unknown>[] = [setAuthors.of(state.field(authorsField))];
    foldedRanges(state).between(0, state.doc.length, (from, to) => void effects.push(foldEffect.of({ from, to })));
    if (made.language) effects.push(this.language.reconfigure(made.language));
    next = next.update({ effects, annotations: [restoring.of(true), Transaction.addToHistory.of(false)] }).state;
    this.states.set(path, next);
    for (const shown of this.shown.values()) if (shown.current === path) shown.view.setState(next);
    // A state made anew holds no marks of tests: whoever gives them is to give them again.
    this.testMarks.delete(path);
    this.options.onMeta(path, this.metaOf(path, next));
    return true;
  }

  /** Stops holding a file. */
  close(path: string) {
    for (const shown of this.shown.values()) {
      if (shown.current !== path) continue;
      shown.current = null;
      shown.mirror = false;
      shown.view.setState(this.idleState());
    }
    this.states.delete(path);
    this.saved.delete(path);
    this.made.delete(path);
    this.testMarks.delete(path);
    this.scrolls.delete(path);
    this.tops.delete(path);
    this.placeTops.delete(path);
    this.setIndents(path, undefined);
    this.options.onClosed?.(path);
  }

  /** The text of a file as it stands in the editor, and a handle to tell later if it changed. */
  snapshot(path: string): { text: string; doc: Text } | null {
    const state = this.stateOf(path);
    return state ? { text: state.doc.toString(), doc: state.doc } : null;
  }

  /** Records that `doc` is what is on disk now. `runs` are the marks the core computed for it. */
  markSaved(path: string, doc: Text, runs: Run[]) {
    const state = this.stateOf(path);
    if (!state) return;
    this.saved.set(path, doc);
    if (state.doc === doc) {
      // Nothing was typed while the save was under way, so the core's marks fit the text.
      this.change(path, { effects: setAuthors.of(authorsFromRuns(doc.lines, runs)) });
    } else {
      this.options.onMeta(path, this.metaOf(path, state));
    }
  }

  /** Replaces a file's text with what is on disk now. The caret stays where it was when it can. */
  replaceFromDisk(path: string, text: string, runs: Run[]) {
    const state = this.stateOf(path);
    if (!state) return;
    const head = Math.min(state.selection.main.head, text.length);
    const next = Text.of(text.split('\n'));
    this.saved.set(path, next);
    this.change(path, {
      changes: { from: 0, to: state.doc.length, insert: next },
      selection: EditorSelection.cursor(head),
      annotations: fromOutside.of(true),
      // The file may be written another way now, or be indented for the first time.
      effects: [
        setAuthors.of(authorsFromRuns(next.lines, runs)),
        this.indent.reconfigure(this.indentOf(path, next.iterLines())),
      ],
    });
    // The replacement made a new document object; remember that one as saved.
    const after = this.stateOf(path);
    if (after) {
      this.saved.set(path, after.doc);
      this.options.onMeta(path, this.metaOf(path, after));
    }
  }

  /** Sets the marks of a file to what the core says, when the text on screen is the saved text. */
  setRuns(path: string, runs: Run[]) {
    const state = this.stateOf(path);
    const saved = this.saved.get(path);
    if (!state || !saved || !state.doc.eq(saved)) return;
    this.change(path, { effects: setAuthors.of(authorsFromRuns(state.doc.lines, runs)) });
  }

  /** Stops marking the agent's lines of a file: the user has accepted them. */
  clearAgentMarks(path: string) {
    const state = this.stateOf(path);
    if (!state) return;
    const authors = state.field(authorsField).map((author) => (author === 'a' ? 'b' : author));
    this.change(path, { effects: setAuthors.of(authors) });
  }

  /**
   * Says where the tests of a file are and how each stands. Every pane that shows the file gets
   * the marks. The same marks given again change nothing.
   */
  setTests(path: string, marks: TestMark[]) {
    const state = this.stateOf(path);
    if (!state) return;
    const written = JSON.stringify(marks);
    if ((this.testMarks.get(path) ?? '[]') === written) return;
    this.testMarks.set(path, written);
    const effects: StateEffect<unknown>[] = [setTestMarks.of(marks)];
    // The column is there while there is a mark to show in it.
    const shown = this.tests.get(state) === testsColumn;
    if (shown !== marks.length > 0) effects.push(this.tests.reconfigure(marks.length > 0 ? testsColumn : []));
    this.change(path, { effects });
  }

  /** Moves the caret to a place in the file the user's pane shows and brings it into view. */
  reveal(line: number, column = 1, length = 0) {
    const view = this.view;
    if (!view) return;
    const doc = view.state.doc;
    const target = doc.line(Math.min(Math.max(1, line), doc.lines));
    const from = Math.min(target.from + Math.max(0, column - 1), target.to);
    const to = Math.min(from + length, target.to);
    view.dispatch({
      selection: EditorSelection.range(from, to),
      effects: EditorView.scrollIntoView(from, { y: 'center' }),
    });
    view.focus();
  }

  focus() {
    this.view?.focus();
  }

  destroy() {
    this.stopEditing();
    for (const shown of this.shown.values()) shown.view.destroy();
    this.shown.clear();
    this.popups.remove();
  }
}
