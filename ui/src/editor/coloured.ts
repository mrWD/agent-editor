import { language, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { Tree } from '@lezer/common';
import { highlightTree } from '@lezer/highlight';
import { pythonNames } from './pythonNames';
import { syntax } from './theme';

/**
 * A piece of code in the colours of the editor, for places that show code outside the text of a
 * file: the note over a name, the line a name is defined in. The code is read as the language of
 * the file the note is about, by the parser that file has loaded.
 */

/** A server's word for what a name is, written in front of its signature: "(variable) x: str". */
export function kindAndCode(text: string): { kind: string | null; code: string } {
  const found = /^\(([a-z][a-z ]*)\)\s+/.exec(text);
  return found ? { kind: found[1]!, code: text.slice(found[0].length) } : { kind: null, code: text };
}

type Run = { from: number; to: number; classes: string };

/** One colour for one piece: the pieces in order, and a piece that starts inside the one before it left out. */
function apart(runs: Run[]): Run[] {
  runs.sort((a, b) => a.from - b.from || b.to - a.to);
  let end = 0;
  return runs.filter((run) => {
    if (run.from < end) return false;
    end = run.to;
    return true;
  });
}

/** The pieces of `tree` between two places that have a colour. They are counted from `from`. */
function runsOf(tree: Tree, python: boolean, from: number, to: number): Run[] {
  const runs: Run[] = [];
  highlightTree(
    tree,
    syntax,
    (start, end, classes) => runs.push({ from: start - from, to: end - from, classes }),
    from,
    to,
  );
  if (python) {
    for (const name of pythonNames(tree, from, to)) {
      runs.push({
        from: name.from - from,
        to: name.to - from,
        classes: name.kind === 'type' ? 'cm-name-type' : 'cm-name-given',
      });
    }
  }
  return apart(runs);
}

/** The pieces of `code` that have a colour, in order, as the classes of the editor's own colours. */
export function colourRuns(code: string, state: EditorState): Run[] {
  const spoken = state.facet(language);
  if (!spoken) return [];
  return runsOf(spoken.parser.parse(code), spoken.name === 'python', 0, code.length);
}

/**
 * The coloured pieces of a stretch of the file itself, as the file reads there: taken from what the
 * editor has read of the whole file, so a line is coloured as it is in its place. Counted from `from`.
 */
export function colourRunsIn(state: EditorState, from: number, to: number): Run[] {
  return runsOf(syntaxTree(state), state.facet(language)?.name === 'python', from, to);
}

/** A text with its coloured pieces, ready to be put into an element. */
function pieced(code: string, runs: Run[]): DocumentFragment {
  const pieces = document.createDocumentFragment();
  let at = 0;
  for (const run of runs) {
    if (run.from > at) pieces.append(code.slice(at, run.from));
    const piece = document.createElement('span');
    piece.className = run.classes;
    piece.textContent = code.slice(run.from, run.to);
    pieces.append(piece);
    at = run.to;
  }
  if (at < code.length) pieces.append(code.slice(at));
  return pieces;
}

/** `code` as text and coloured pieces, ready to be put into an element. */
export function coloured(code: string, state: EditorState): DocumentFragment {
  return pieced(code, colourRuns(code, state));
}

/** A stretch of the file itself as text and coloured pieces, for a copy of a line shown outside the text. */
export function colouredIn(state: EditorState, from: number, to: number): DocumentFragment {
  return pieced(state.sliceDoc(from, to), colourRunsIn(state, from, to));
}

/**
 * Colours the blocks of code in a note a server wrote. What a server calls the name ("variable",
 * "function") is no code: it is set in front, quietly, and the signature after it is read as code.
 */
export function colourBlocks(note: HTMLElement, state: EditorState) {
  for (const block of note.querySelectorAll('pre code')) {
    const { kind, code } = kindAndCode(block.textContent ?? '');
    block.textContent = '';
    if (kind) {
      const word = document.createElement('span');
      word.className = 'cm-lsp-kind';
      word.textContent = `${kind} `;
      block.append(word);
    }
    block.append(coloured(code, state));
  }
}
