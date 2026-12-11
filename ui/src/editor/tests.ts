import {
  Facet,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
} from '@codemirror/state';
import { Decoration, EditorView, gutter, GutterMarker, type DecorationSet } from '@codemirror/view';

/**
 * The mark beside each test of a file: a button in a column left of the code, on the line the
 * test starts on. Before a run it offers to run the test; while the test runs it says so; after,
 * it is the verdict, and a press runs the test again. A mark on a group runs the group.
 *
 * The columns left of the code are hidden from screen readers and no key walks through them, as
 * with the folding arrows. So the line of the test itself says how the test stands, and a key
 * runs the test the caret is in (see `host.ts`); the Tests tab under the code has every test that
 * was run as a button of its own.
 */

/** How the mark of one test is to look and what it says. */
export type TestMark = {
  /** The line the test starts on, counted from 1. */
  line: number;
  /** The last line of the test: the caret anywhere up to it is in the test. */
  endLine: number;
  /** The whole name, as the runner is asked for it. */
  name: string;
  group: boolean;
  state: 'none' | 'running' | 'passed' | 'failed' | 'skipped';
  /** The verdict is from before the files last changed. */
  stale: boolean;
  /** What the button is called: "Run test_demo", "test_demo failed: run it again". */
  label: string;
  /** What went wrong, for a test that failed. */
  message: string;
};

/** Replaces the marks of a file. */
export const setTestMarks = StateEffect.define<TestMark[]>();

/** What a press on a mark does. Given by whoever holds the editor. */
export const onTestMark = Facet.define<
  (view: EditorView, mark: TestMark) => void,
  (view: EditorView, mark: TestMark) => void
>({
  combine: (values) => values[0] ?? (() => {}),
});

/** The drawings of the marks, each by its own shape: nobody has to tell them apart by colour. */
const SHAPES: Record<TestMark['state'], string> = {
  // A triangle: run.
  none: '<path d="M4.5 3.2v7.6L11 7z" fill="currentColor" stroke="none"/>',
  // A broken ring: at work.
  running: '<path d="M7 2.5a4.5 4.5 0 1 0 4.5 4.5" />',
  // A tick in a ring.
  passed: '<circle cx="7" cy="7" r="5.2"/><path d="M4.6 7.2 6.3 8.9 9.5 5.4"/>',
  // A cross in a ring.
  failed: '<circle cx="7" cy="7" r="5.2"/><path d="M5 5l4 4M9 5l-4 4"/>',
  // A dash in a ring.
  skipped: '<circle cx="7" cy="7" r="5.2"/><path d="M4.8 7h4.4"/>',
};

class Mark extends GutterMarker {
  constructor(readonly mark: TestMark) {
    super();
  }
  eq(other: Mark) {
    const [a, b] = [this.mark, other.mark];
    return (
      a.name === b.name && a.state === b.state && a.stale === b.stale && a.label === b.label && a.message === b.message
    );
  }
  toDOM(view: EditorView) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `cm-test-mark cm-test-${this.mark.state}${this.mark.stale ? ' cm-test-stale' : ''}`;
    // The column is hidden from screen readers and from the Tab key; the name is for the pointer
    // that rests on it, and for whoever looks the button up.
    button.tabIndex = -1;
    button.setAttribute('aria-label', this.mark.label);
    button.title = this.mark.message ? `${this.mark.label}\n${this.mark.message}` : this.mark.label;
    button.dataset.test = this.mark.name;
    button.dataset.state = this.mark.state;
    button.innerHTML = `<svg viewBox="0 0 14 14" aria-hidden="true">${SHAPES[this.mark.state]}</svg>`;
    // The press must not move the caret or take the keyboard from the code.
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.preventDefault();
      view.state.facet(onTestMark)(view, this.mark);
    });
    return button;
  }
}

type Held = {
  marks: TestMark[];
  /** The marks at the starts of their lines; they move with the text until the tests are found anew. */
  set: RangeSet<Mark>;
  lines: DecorationSet;
};

/** What a line with a test says to a screen reader, which does not get to the column of marks. */
function said(mark: TestMark): string {
  const words = {
    none: 'not run yet',
    running: 'running',
    passed: mark.stale ? 'passed before the last change' : 'passed',
    failed: mark.stale ? 'failed before the last change' : 'failed',
    skipped: 'skipped',
  }[mark.state];
  return `${mark.group ? 'group of tests' : 'test'}, ${words}`;
}

function held(state: EditorState, marks: TestMark[]): Held {
  const doc = state.doc;
  const sorted = marks.filter((mark) => mark.line >= 1 && mark.line <= doc.lines).sort((a, b) => a.line - b.line);
  const set = new RangeSetBuilder<Mark>();
  const lines = new RangeSetBuilder<Decoration>();
  let last = 0;
  for (const mark of sorted) {
    // One line has room for one mark: the first test that starts on it.
    if (mark.line === last) continue;
    last = mark.line;
    const from = doc.line(mark.line).from;
    set.add(from, from, new Mark(mark));
    lines.add(from, from, Decoration.line({ attributes: { 'aria-description': said(mark) } }));
  }
  return { marks: sorted, set: set.finish(), lines: lines.finish() };
}

const testField = StateField.define<Held>({
  create: () => ({ marks: [], set: RangeSet.empty, lines: Decoration.none }),
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setTestMarks)) return held(tr.state, effect.value);
    if (!tr.docChanged) return value;
    return { marks: value.marks, set: value.set.map(tr.changes), lines: value.lines.map(tr.changes) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.lines),
});

/** The marks of a file as they stand now, each on the line the text has moved it to. Exported for tests. */
export function testMarksOf(state: EditorState): TestMark[] {
  const value = state.field(testField, false);
  if (!value) return [];
  const marks: TestMark[] = [];
  const cursor = value.set.iter();
  while (cursor.value) {
    const line = state.doc.lineAt(cursor.from).number;
    const mark = cursor.value.mark;
    marks.push({ ...mark, line, endLine: Math.min(state.doc.lines, line + (mark.endLine - mark.line)) });
    cursor.next();
  }
  return marks;
}

/** The test the caret is in: the innermost one that starts at or above its line and reaches it. */
export function testAtCaret(state: EditorState): TestMark | null {
  const line = state.doc.lineAt(state.selection.main.head).number;
  let inner: TestMark | null = null;
  for (const mark of testMarksOf(state)) {
    if (mark.line <= line && line <= mark.endLine && (!inner || mark.line >= inner.line)) inner = mark;
  }
  return inner;
}

/** What every file's editor holds: where its tests are. It shows nothing by itself. */
export const testsBase: Extension = testField;

/** The column of marks. Only a file that holds tests has it, so no other file gives up the room. */
export const testsColumn: Extension = gutter({
  class: 'cm-tests',
  markers: (view) => view.state.field(testField).set,
});
