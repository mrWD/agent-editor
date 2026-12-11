import { language } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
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

/** The pieces of `code` that have a colour, in order, as the classes of the editor's own colours. */
export function colourRuns(code: string, state: EditorState): { from: number; to: number; classes: string }[] {
  const spoken = state.facet(language);
  if (!spoken) return [];
  const tree = spoken.parser.parse(code);
  const runs: { from: number; to: number; classes: string }[] = [];
  highlightTree(tree, syntax, (from, to, classes) => runs.push({ from, to, classes }));
  if (spoken.name === 'python') {
    for (const name of pythonNames(tree, 0, code.length)) {
      runs.push({ from: name.from, to: name.to, classes: name.kind === 'type' ? 'cm-name-type' : 'cm-name-given' });
    }
  }
  runs.sort((a, b) => a.from - b.from || b.to - a.to);
  // One colour for one piece: a piece that starts inside the one before it is left out.
  let end = 0;
  return runs.filter((run) => {
    if (run.from < end) return false;
    end = run.to;
    return true;
  });
}

/** `code` as text and coloured pieces, ready to be put into an element. */
export function coloured(code: string, state: EditorState): DocumentFragment {
  const pieces = document.createDocumentFragment();
  let at = 0;
  for (const run of colourRuns(code, state)) {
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
