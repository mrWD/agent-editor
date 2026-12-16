import {
  codeFolding,
  foldedRanges,
  foldGutter,
  foldKeymap,
  foldService,
  language,
  StreamLanguage,
  unfoldEffect,
} from '@codemirror/language';
import { forEachDiagnostic } from '@codemirror/lint';
import {
  countColumn,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateField,
  type Extension,
  type StateEffect,
  type Transaction,
} from '@codemirror/state';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';

/**
 * Folding: a function, a block or any other stretch of code is collapsed into
 * one line and opened again, from a column next to the code or from the
 * keyboard. Which stretches fold comes from the language of the file. A
 * language that is only coloured, word by word, knows no such stretches: its
 * files, and files of no language at all, fold by how deep their lines are
 * indented.
 *
 * What is folded is part of the file's state in the editor, so every open
 * file keeps its own folds for as long as it is open.
 *
 * Folded lines are out of sight, not out of the file. A fold opens by itself
 * when the caret is put inside it (a search, a jump to a definition), and when
 * a suggestion or a fix writes inside it, as a name that brings its import
 * does. A problem a language server found in folded lines shows on the line
 * they are folded into.
 */

/** How far in a line stands, in columns; `null` for a line with nothing on it. */
export function depthOf(text: string, tabSize: number): number | null {
  const lead = /^[ \t]*/.exec(text)![0];
  return lead.length === text.length ? null : countColumn(lead, tabSize);
}

/**
 * The stretch that folds from a line when folding goes by indentation: the
 * lines under it that stand further in, up to the last of them. Empty lines
 * in between belong to it; empty lines after it do not. Exported for tests.
 */
export function foldByIndent(
  state: EditorState,
  lineStart: number,
  lineEnd: number,
): { from: number; to: number } | null {
  const doc = state.doc;
  const first = doc.lineAt(lineStart);
  const depth = depthOf(first.text, state.tabSize);
  if (depth === null) return null;
  let last: number | null = null;
  for (let number = first.number + 1; number <= doc.lines; number++) {
    const line = doc.line(number);
    const inner = depthOf(line.text, state.tabSize);
    if (inner === null) continue;
    if (inner <= depth) break;
    last = line.to;
  }
  return last === null ? null : { from: lineEnd, to: last };
}

/** Folding by indentation, for a file whose language names no stretches that fold. */
const byIndent = foldService.of((state, lineStart, lineEnd) => {
  const spoken = state.facet(language);
  // A language with a full grammar says what folds, and says it better.
  if (spoken && !(spoken instanceof StreamLanguage)) return null;
  return foldByIndent(state, lineStart, lineEnd);
});

/** How many lines a folded stretch hides. The line it starts on stays on screen. */
function hiddenLines(state: EditorState, range: { from: number; to: number }): number {
  return state.doc.lineAt(range.to).number - state.doc.lineAt(range.from).number;
}

type Range = { from: number; to: number };

/**
 * The folds a change opens: those it writes inside of. What is written at the very start or end
 * of a fold lands next to it, in sight, and opens nothing. The answer is where each of those folds
 * is once the change is made. Exported for tests.
 */
export function foldsWrittenInto(tr: Transaction): Range[] {
  const opened: Range[] = [];
  foldedRanges(tr.startState).between(0, tr.startState.doc.length, (from, to) => {
    let inside = false;
    tr.changes.iterChangedRanges((fromA, toA) => {
      const atAnEdge = fromA === toA && (fromA === from || fromA === to);
      if (fromA >= from && toA <= to && !atAnEdge) inside = true;
    });
    if (inside) opened.push({ from: tr.changes.mapPos(from, 1), to: tr.changes.mapPos(to, -1) });
  });
  return opened;
}

/**
 * Opens a fold that a suggestion or a fix writes into. Typing is never inside a fold: the caret
 * cannot be. Tidying a file on save and a change from disk are no one's writing, and open nothing.
 */
const opensWhenWrittenInto = EditorState.transactionExtender.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('input')) return null;
  const effects: StateEffect<unknown>[] = foldsWrittenInto(tr).map((range) => unfoldEffect.of(range));
  return effects.length > 0 ? { effects } : null;
});

/** How bad a problem is, in the words of the language servers. */
type Severity = 'error' | 'warning';

/**
 * Which folds hide a problem, and the worst one each hides. A hint or a note is no problem: it
 * shows in open code only. Exported for tests.
 */
export function foldsWithProblems(
  folds: Range[],
  problems: { from: number; severity: string }[],
): { fold: Range; severity: Severity }[] {
  const marked: { fold: Range; severity: Severity }[] = [];
  for (const fold of folds) {
    let worst: Severity | null = null;
    for (const problem of problems) {
      if (problem.from <= fold.from || problem.from > fold.to) continue;
      if (problem.severity === 'error') worst = 'error';
      else if (problem.severity === 'warning') worst ??= 'warning';
    }
    if (worst) marked.push({ fold, severity: worst });
  }
  return marked;
}

const PROBLEM_LINES: Record<Severity, Decoration> = {
  error: Decoration.line({ class: 'cm-fold-problem cm-fold-problem-error' }),
  warning: Decoration.line({ class: 'cm-fold-problem cm-fold-problem-warning' }),
};

function problemLines(state: EditorState): DecorationSet {
  const folds: Range[] = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => void folds.push({ from, to }));
  if (folds.length === 0) return Decoration.none;
  const problems: { from: number; severity: string }[] = [];
  forEachDiagnostic(state, (problem, from) => problems.push({ from, severity: problem.severity }));
  const builder = new RangeSetBuilder<Decoration>();
  for (const { fold, severity } of foldsWithProblems(folds, problems)) {
    const line = state.doc.lineAt(fold.from).from;
    builder.add(line, line, PROBLEM_LINES[severity]);
  }
  return builder.finish();
}

/**
 * Marks the line a fold starts on when the folded lines hold a problem, so a problem is not lost
 * from sight by folding the code around it.
 */
const problemsInFolds = StateField.define<DecorationSet>({
  create: problemLines,
  // Folds and problems both arrive as effects, and both move with the text.
  update: (lines, tr) => (tr.docChanged || tr.effects.length > 0 ? problemLines(tr.state) : lines),
  provide: (field) => EditorView.decorations.from(field),
});

/** The mark of a line that folds: an arrow that points down while it is open, and to the right once it is folded. */
function marker(open: boolean): HTMLElement {
  const mark = document.createElement('span');
  mark.className = open ? 'cm-fold-mark' : 'cm-fold-mark cm-fold-mark-closed';
  mark.title = open ? 'Fold these lines' : 'Unfold these lines';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', open ? 'M2 3.5 5 6.5 8 3.5' : 'M3.5 2 6.5 5 3.5 8');
  svg.append(path);
  mark.append(svg);
  return mark;
}

/** Everything folding adds to the editor of a file. */
export function folding(): Extension {
  return [
    codeFolding({
      preparePlaceholder: hiddenLines,
      placeholderDOM(_view, onclick, lines: number) {
        // In place of the folded lines: how many there are. A press opens them again.
        const words = lines === 1 ? '1 line' : `${lines} lines`;
        const placeholder = document.createElement('span');
        placeholder.className = 'cm-foldPlaceholder';
        placeholder.textContent = `⋯ ${words}`;
        placeholder.title = 'Unfold these lines';
        placeholder.setAttribute('role', 'button');
        placeholder.setAttribute('aria-label', `${words} folded. Press to unfold.`);
        placeholder.onclick = onclick;
        return placeholder;
      },
    }),
    // After every other column, so the arrows stand right next to the code.
    Prec.low(foldGutter({ markerDOM: marker })),
    byIndent,
    opensWhenWrittenInto,
    problemsInFolds,
    keymap.of(foldKeymap),
  ];
}
