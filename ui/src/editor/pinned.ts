import { foldNodeProp, language, matchBrackets, StreamLanguage, syntaxTree } from '@codemirror/language';
import type { EditorState, Extension, SelectionRange } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { colouredIn } from './coloured';
import { depthOf, foldByIndent } from './folding';

/**
 * The first lines of the blocks the top of the screen is inside, held above
 * the code: the class, the function, the `if` or `for` in it. Scrolling down
 * a long function carries its first line away; pinned, the name and the
 * arguments stay in sight without scrolling back.
 *
 * The blocks are the stretches that fold, from the same source as folding:
 * the language of the file where it has a grammar, the indentation of the
 * lines where the editor only colours the file. No language server is asked.
 *
 * The pinned lines are a picture of the code, not code: they are drawn over
 * the top of the editor, read by no screen reader a second time, and a press
 * on one goes to the line itself.
 */

/** A block: the line it is pinned by, and its last line. Lines are counted from 1. */
export type Block = { header: number; last: number };

/** How far up a file the lines are looked through for the start of a block, where blocks go by indentation. */
const UP_MOST = 20_000;
/** How far down an empty line looks for a line with text, to know how deep it is. */
const DOWN_MOST = 300;
/** How much of a long first line is drawn. The rest would be cut off by the edge of the editor anyway. */
const SHOWN_MOST = 400;

/**
 * The line a block is pinned by, for a block whose fold starts at `foldFrom`. That is the line of
 * the fold, unless the line begins by closing a bracket that was opened further up: a signature
 * or a condition written over several lines is known by its first line, not by `) {`.
 */
function headerOf(state: EditorState, foldFrom: number): number {
  const line = state.doc.lineAt(foldFrom);
  const before = line.text.slice(0, foldFrom - line.from);
  let open = 0;
  for (let at = 0; at < before.length; at++) {
    const letter = before[at]!;
    if (letter === '(' || letter === '[' || letter === '{') {
      open++;
    } else if (letter === ')' || letter === ']' || letter === '}') {
      if (open > 0) {
        open--;
        continue;
      }
      // A brace that closes what came before (`} else {`) starts a part of its own.
      if (letter === '}') continue;
      const match = matchBrackets(state, line.from + at + 1, -1);
      const opener = match?.matched ? match.end : null;
      return opener ? state.doc.lineAt(opener.from).number : line.number;
    }
  }
  return line.number;
}

/** The blocks around a line as the grammar of the language tells them, innermost first. */
function byGrammar(state: EditorState, number: number): Block[] {
  const line = state.doc.line(number);
  const blocks: Block[] = [];
  // From the end of the line, so a block that starts on this very line is among them.
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(line.to, -1); node; node = node.parent) {
    const fold = node.type.prop(foldNodeProp);
    // A comment and a text over several lines fold, and are no blocks of code.
    if (!fold || /Comment|String/.test(node.name)) continue;
    const range = fold(node, state);
    if (!range) continue;
    blocks.push({ header: headerOf(state, range.from), last: state.doc.lineAt(range.to).number });
  }
  return blocks;
}

/** The blocks around a line as the indentation of the lines tells them, innermost first. */
function byIndent(state: EditorState, number: number): Block[] {
  const doc = state.doc;
  const lastOf = (header: number): number => {
    const line = doc.line(header);
    const range = foldByIndent(state, line.from, line.to);
    return range ? doc.lineAt(range.to).number : header;
  };
  const blocks: Block[] = [{ header: number, last: lastOf(number) }];
  // An empty line is as deep as the next line with text: inside a block it belongs to the block.
  let depth: number | null = null;
  for (let at = number; at <= doc.lines && at < number + DOWN_MOST && depth === null; at++) {
    depth = depthOf(doc.line(at).text, state.tabSize);
  }
  for (let at = number - 1; at >= 1 && depth !== null && depth > 0 && number - at < UP_MOST; at--) {
    const above = depthOf(doc.line(at).text, state.tabSize);
    if (above === null || above >= depth) continue;
    blocks.push({ header: at, last: lastOf(at) });
    depth = above;
  }
  return blocks;
}

/**
 * The blocks a line is inside of, outermost first. A block that starts on the line itself is the
 * last of them. Exported for tests.
 */
export function enclosing(state: EditorState, number: number): Block[] {
  if (number < 1 || number > state.doc.lines) return [];
  const spoken = state.facet(language);
  const found = spoken && !(spoken instanceof StreamLanguage) ? byGrammar(state, number) : byIndent(state, number);
  const blocks: Block[] = [];
  for (const block of found.reverse()) {
    if (block.header > number || block.last < number || block.last <= block.header) continue;
    // Two blocks that begin on one line (`const all = [{`) are pinned by that line once: the outer one stays.
    if (blocks.some((known) => known.header === block.header)) continue;
    blocks.push(block);
  }
  return blocks.sort((a, b) => a.header - b.header);
}

/** A block as it lies on the page: where its first line starts and where its last line ends, in pixels from the top of the text. */
export type Shape = { header: number; top: number; bottom: number };

/** A pinned line: the number of the line, and how far below the top of the editor it is drawn. */
export type Pin = { line: number; top: number };

/**
 * Which lines are pinned when the text is scrolled by `scrollTop`, each row being `row` pixels
 * high, `most` rows at most. `chainAt` gives the blocks around a height of the text, outermost
 * first: those whose first line begins above it and whose last line ends below it.
 *
 * Every row has a place under the one before it, and a block is pinned in a row once its own
 * first line has begun to scroll under that place. When more blocks are open than rows are
 * allowed, the innermost stay: what is nearest to the code on screen says most about it. A block
 * that ends under its row is pushed up and out by its own last line instead of vanishing.
 * Exported for tests.
 */
export function pinsAt(scrollTop: number, row: number, most: number, chainAt: (height: number) => Shape[]): Pin[] {
  const pinned: Shape[] = [];
  if (most < 1 || row <= 0) return [];
  // Each round adds one block or stops; the number of rounds is bounded for a text that answers oddly.
  for (let round = 0; round < 64; round++) {
    // When all rows are taken, the next block can only come in at the last of them.
    const place = Math.min(pinned.length, most - 1);
    const chain = chainAt(scrollTop + place * row);
    const inner = pinned.at(-1);
    const at = inner ? chain.findIndex((block) => block.header === inner.header) : -1;
    // The innermost pinned block has ended above this place: nothing can be inside it here.
    if (inner && at < 0) break;
    const next = chain[at + 1];
    if (!next) break;
    if (pinned.length === most) pinned.shift();
    pinned.push(next);
  }
  return pinned.map((block, place) => ({
    line: block.header,
    top: Math.min(place * row, block.bottom - scrollTop - row),
  }));
}

/** How many rows are pinned above a line that is brought to the top of the screen: one for each block around it. */
export function rowsAbove(state: EditorState, number: number, most: number): number {
  return Math.min(most, enclosing(state, number).filter((block) => block.header < number).length);
}

/** What is measured of the editor to draw the pinned lines. */
type Measured = {
  pins: Pin[];
  row: number;
  /** How wide the editor is, without its scroll bar. */
  width: number;
  /** How wide the columns left of the code are, and where in them the numbers of the lines stand. */
  gutters: number;
  numbersLeft: number;
  numbersWidth: number;
};

class Pinned {
  /** Stays at the top of the scrolled text and takes no room in it. */
  private frame: HTMLElement;
  /** Holds the rows, and cuts off a row that is pushed out over the top. */
  private rows: HTMLElement;
  /** What is drawn, to draw nothing twice. */
  private drawn = '';
  /** How high the pinned rows stand over the code right now, in pixels. */
  height = 0;
  /**
   * How far under the top of its line a letter begins: a line is higher than its letters. The
   * editor scrolls a place into view by its letters, and the rows are counted in whole lines.
   */
  private lead = 0;
  /** How much room the next scroll to a place leaves at the top, once: set when the scroll is asked for. */
  private nextMargin: number | null = null;
  /** The next scroll to a line puts the line at the very top, as the place of a file is kept: see `scrollUnpinned`. */
  exactOnce = false;
  private blocks = new Map<number, Block[]>();
  private blocksOf: EditorState | null = null;
  private measure;
  private onScroll: () => void;

  constructor(
    private view: EditorView,
    private most: number,
  ) {
    this.frame = document.createElement('div');
    this.frame.className = 'cm-pinned';
    // A copy for the eyes: the lines themselves are in the text, and are read there.
    this.frame.setAttribute('aria-hidden', 'true');
    this.rows = document.createElement('div');
    this.rows.className = 'cm-pinned-rows';
    this.frame.append(this.rows);
    view.scrollDOM.insertBefore(this.frame, view.scrollDOM.firstChild);
    this.measure = {
      key: this,
      read: (view: EditorView) => this.read(view),
      write: (measured: Measured, view: EditorView) => this.draw(measured, view),
    };
    this.onScroll = () => view.requestMeasure(this.measure);
    view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
    view.requestMeasure(this.measure);
  }

  update(update: ViewUpdate) {
    // The text, its blocks, its folds and the size of the editor all move what is pinned.
    update.view.requestMeasure(this.measure);
  }

  destroy() {
    this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
    this.frame.remove();
  }

  /** The blocks around a line, found once for each text. */
  private around(state: EditorState, number: number): Block[] {
    if (this.blocksOf !== state) {
      this.blocksOf = state;
      this.blocks.clear();
    }
    let blocks = this.blocks.get(number);
    if (!blocks) {
      blocks = enclosing(state, number);
      this.blocks.set(number, blocks);
    }
    return blocks;
  }

  /** The blocks around a height of the text, as they lie on the page. */
  private chainAt(view: EditorView, height: number): Shape[] {
    if (height <= 0 || height >= view.contentHeight) return [];
    const doc = view.state.doc;
    const number = doc.lineAt(view.lineBlockAtHeight(height).from).number;
    const shapes: Shape[] = [];
    for (const block of this.around(view.state, number)) {
      const first = doc.line(block.header);
      const drawn = view.lineBlockAt(first.from);
      // A folded block is one line already: there is nothing of it to scroll away.
      if (drawn.to > first.to && block.header === number) continue;
      const bottom = view.lineBlockAt(doc.line(block.last).from).bottom;
      // By a whole pixel: a line that stands exactly at the top, give or take what a browser rounds, is in sight.
      if (drawn.top < height - 1 && bottom > height) shapes.push({ header: block.header, top: drawn.top, bottom });
    }
    return shapes;
  }

  /** How far the text is scrolled, counted from the top of its first line. */
  private scrolled(view: EditorView): number {
    return view.scrollDOM.scrollTop - view.documentPadding.top;
  }

  private read(view: EditorView): Measured {
    const row = view.defaultLineHeight;
    // An editor that is not drawn has no top to pin anything to.
    const drawn = view.scrollDOM.clientHeight > 0;
    const pins = drawn ? pinsAt(this.scrolled(view), row, this.most, (height) => this.chainAt(view, height)) : [];
    const letter = view.coordsAtPos(view.viewport.from, 1);
    if (letter) {
      const above = letter.top - (view.documentTop + view.lineBlockAt(view.viewport.from).top);
      this.lead = Math.min(Math.max(0, above), row / 2);
    }
    const scroller = view.scrollDOM.getBoundingClientRect();
    const numbers = view.scrollDOM.querySelector('.cm-lineNumbers')?.getBoundingClientRect();
    return {
      pins,
      row,
      width: view.scrollDOM.clientWidth,
      gutters: view.contentDOM.getBoundingClientRect().left - scroller.left,
      numbersLeft: numbers ? numbers.left - scroller.left : 0,
      numbersWidth: numbers ? numbers.width : 0,
    };
  }

  private draw(measured: Measured, view: EditorView) {
    const { pins, row } = measured;
    const { state } = view;
    this.height = pins.reduce((height, pin) => Math.max(height, pin.top + row), 0);
    const lines = pins.map((pin) => state.doc.line(pin.line));
    const drawn = JSON.stringify([measured, state.tabSize, lines.map((line) => line.text), syntaxTree(state).length]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.frame.style.display = pins.length > 0 ? '' : 'none';
    this.rows.style.width = `${measured.width}px`;
    this.rows.style.height = `${Math.max(0, this.height)}px`;
    this.rows.style.tabSize = String(state.tabSize);
    this.rows.replaceChildren(
      ...pins.map((pin, place) => {
        const line = lines[place]!;
        const element = document.createElement('div');
        element.className = 'cm-pinned-line';
        element.title = `Go to line ${pin.line}`;
        element.dataset.line = String(pin.line);
        element.style.top = `${pin.top}px`;
        element.style.height = `${row}px`;
        // A row that is pushed out slides under the rows above it.
        element.style.zIndex = String(pins.length - place);
        const number = document.createElement('span');
        number.className = 'cm-pinned-number';
        number.style.left = `${measured.numbersLeft}px`;
        number.style.width = `${measured.numbersWidth}px`;
        number.textContent = String(pin.line);
        const code = document.createElement('span');
        code.className = 'cm-pinned-code';
        code.style.marginLeft = `${measured.gutters}px`;
        code.append(colouredIn(state, line.from, Math.min(line.to, line.from + SHOWN_MOST)));
        element.append(number, code);
        element.addEventListener('mousedown', (event) => {
          if (event.button !== 0) return;
          // The press goes to the line; it selects nothing in the picture of it.
          event.preventDefault();
          const at = view.state.doc.line(Math.min(pin.line, view.state.doc.lines)).from;
          view.dispatch({
            selection: { anchor: at },
            // Right under the lines that stay pinned over it, with no gap between.
            effects: EditorView.scrollIntoView(at, { y: 'start', yMargin: 0 }),
            userEvent: 'select.pointer',
          });
          view.focus();
        });
        return element;
      }),
    );
  }

  /**
   * A place is about to be scrolled into view: how much room at the top it must be given. A place
   * that is in sight under the pinned rows needs no more than they take. A place that is brought
   * to the top gets a row for each block around it, which is what will be pinned over it there.
   */
  aim(view: EditorView, target: SelectionRange) {
    if (this.exactOnce) {
      this.exactOnce = false;
      this.nextMargin = 0;
      return;
    }
    const block = view.lineBlockAt(target.head);
    const scrolled = this.scrolled(view);
    const inSight = block.top - scrolled >= this.height && block.bottom - scrolled <= view.scrollDOM.clientHeight;
    const number = view.state.doc.lineAt(target.head).number;
    const rows = inSight ? this.height : rowsAbove(view.state, number, this.most) * view.defaultLineHeight;
    this.nextMargin = rows + this.lead;
  }

  /** The room the pinned rows take at the top: for the scroll that was just aimed, what it was aimed with. */
  margin(): number {
    const margin = this.nextMargin ?? this.height;
    this.nextMargin = null;
    return margin;
  }
}

const plugins = new Map<number, ViewPlugin<Pinned>>();

/** One plugin for each number of rows, so the same number asked for again changes nothing in an editor. */
function pluginFor(most: number): ViewPlugin<Pinned> {
  let plugin = plugins.get(most);
  if (!plugin) {
    plugin = ViewPlugin.define((view) => new Pinned(view, most));
    plugins.set(most, plugin);
  }
  return plugin;
}

/** The pinned rows of an editor, when it has them. */
function pinnedOf(view: EditorView): Pinned | null {
  for (const plugin of plugins.values()) {
    const found = view.plugin(plugin);
    if (found) return found;
  }
  return null;
}

/**
 * The next scroll of this editor to a line puts the line at the very top, under whatever is
 * pinned there. That is how the place of a file is kept and brought back: by its first line on
 * screen, pinned rows or not.
 */
export function scrollUnpinned(view: EditorView) {
  const pinned = pinnedOf(view);
  if (pinned) pinned.exactOnce = true;
}

/** Pins the first lines of the blocks around the top of the screen, `most` of them at most; none for 0. */
export function pinnedLines(most: number): Extension {
  if (most < 1) return [];
  const plugin = pluginFor(most);
  return [
    plugin,
    // What is scrolled into view (a match of a search, a definition, the caret) must not end up under the pinned rows.
    EditorView.scrollHandler.of((view, range) => {
      view.plugin(plugin)?.aim(view, range);
      return false;
    }),
    EditorView.scrollMargins.of((view) => {
      const pinned = view.plugin(plugin);
      return pinned ? { top: pinned.margin() } : null;
    }),
  ];
}
