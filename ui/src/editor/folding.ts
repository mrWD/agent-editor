import { codeFolding, foldGutter, foldKeymap, foldService, language, StreamLanguage } from '@codemirror/language';
import { countColumn, Prec, type EditorState, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';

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
 */

/** How far in a line stands, in columns; `null` for a line with nothing on it. */
function depthOf(text: string, tabSize: number): number | null {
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
    keymap.of(foldKeymap),
  ];
}
