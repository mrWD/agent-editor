import { getIndentUnit } from '@codemirror/language';
import { RangeSetBuilder, type EditorState, type Extension } from '@codemirror/state';
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';

/**
 * Thin lines down the code, one for every step a line is indented by, so it
 * is seen at a glance where a function, a block or an object of JSON begins
 * and ends.
 *
 * A line gets one for every whole step of its indentation, counted in the
 * steps the file is indented with. An empty line has no indentation of its
 * own and takes it from the lines around it, so a line runs on through the
 * gaps inside a block and stops where the block does.
 */

/** How many columns the white space at the start of a line takes, and whether the line is nothing but white space. */
export function leading(text: string, tabSize: number): { columns: number; blank: boolean } {
  let columns = 0;
  for (let at = 0; at < text.length; at++) {
    const letter = text.charCodeAt(at);
    if (letter === 32) columns++;
    else if (letter === 9) columns += tabSize - (columns % tabSize);
    else return { columns, blank: false };
  }
  return { columns, blank: true };
}

/**
 * How many lines an empty line gets, from the steps of the nearest lines with text above and
 * below it (`null`: there is none).
 *
 * Under a line that opens a block it is inside the block already. Above a line that is less
 * deep it depends on the language: where a block ends with a bracket of its own, the empty line
 * is still inside it; where indentation alone makes the block (`offside`: Python, YAML), the
 * block has ended with its last line of text.
 */
export function stepsBetween(above: number | null, below: number | null, offside: boolean): number {
  if (above === null || below === null) return 0;
  if (above < below) return above + 1;
  if (above === below) return above;
  return offside ? below : below + 1;
}

/** File endings of languages where indentation alone says where a block ends. */
const OFFSIDE = new Set(['py', 'pyi', 'yaml', 'yml', 'coffee', 'pug', 'haml', 'sass', 'nim', 'fs', 'hs']);

/** Whether a file is written in such a language, by its name. */
export function isOffside(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && OFFSIDE.has(name.slice(dot + 1).toLowerCase());
}

/** How far up and down an empty line looks for a line with text. Further than this nobody sees the difference. */
const FAR = 300;

const marks = new Map<string, Decoration>();
/** The mark of a line with so many lines to draw, a step being so many columns wide. */
function mark(steps: number, unit: number): Decoration {
  const key = `${steps}/${unit}`;
  let known = marks.get(key);
  if (!known) {
    known = Decoration.line({ class: 'cm-guided', attributes: { style: `--guides:${steps};--guide-step:${unit}` } });
    marks.set(key, known);
  }
  return known;
}

/** The steps of a line with text, or `null` for an empty one. */
function stepsOf(state: EditorState, number: number, unit: number): number | null {
  const start = leading(state.doc.line(number).text, state.tabSize);
  return start.blank ? null : Math.floor(start.columns / unit);
}

function build(view: EditorView, offside: boolean): DecorationSet {
  const { state } = view;
  const unit = Math.max(1, getIndentUnit(state));
  const lines = state.doc.lines;
  /** The steps of the nearest line with text from `number` on, going by `by`. */
  const nearest = (number: number, by: 1 | -1): number | null => {
    for (let at = number, looked = 0; at >= 1 && at <= lines && looked < FAR; at += by, looked++) {
      const steps = stepsOf(state, at, unit);
      if (steps !== null) return steps;
    }
    return null;
  };
  const builder = new RangeSetBuilder<Decoration>();
  let done = 0;
  for (const { from, to } of view.visibleRanges) {
    const last = state.doc.lineAt(to).number;
    for (let number = Math.max(done + 1, state.doc.lineAt(from).number); number <= last; number++) {
      done = number;
      const steps =
        stepsOf(state, number, unit) ?? stepsBetween(nearest(number - 1, -1), nearest(number + 1, 1), offside);
      if (steps > 0) {
        const at = state.doc.line(number).from;
        builder.add(at, at, mark(steps, unit));
      }
    }
  }
  return builder.finish();
}

/** The lines that show how deep code is. `offside`: the file is in a language where indentation alone ends a block. */
export function guides(offside: boolean): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view, offside);
      }
      update(update: ViewUpdate) {
        const again =
          update.docChanged ||
          update.viewportChanged ||
          getIndentUnit(update.startState) !== getIndentUnit(update.state) ||
          update.startState.tabSize !== update.state.tabSize;
        if (again) this.decorations = build(update.view, offside);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}
