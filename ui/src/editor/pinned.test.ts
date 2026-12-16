import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { yaml } from '@codemirror/lang-yaml';
import { ensureSyntaxTree, StreamLanguage } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { colourRunsIn } from './coloured';
import { enclosing, pinsAt, rowsAbove, type Block, type Shape } from './pinned';

/**
 * A file of a language, read to its end. A new file is read for a moment only; what is read after
 * that reaches the file with its next change, which here changes nothing.
 */
function fileOf(text: string, extensions: Extension): EditorState {
  const state = EditorState.create({ doc: text, extensions });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({}).state;
}

/** The first lines of the blocks around a line, outermost first, as they are written. */
const headers = (state: EditorState, number: number) =>
  enclosing(state, number).map((block) => state.doc.line(block.header).text.trim());

describe('enclosing, by the grammar of a language', () => {
  const code = [
    'export class Orders {', // 1
    '  private orders = [];', // 2
    '', // 3
    '  add(total: number) {', // 4
    '    for (const order of this.orders) {', // 5
    '      if (order.total === total) {', // 6
    '        return order;', // 7
    '      } else {', // 8
    '        continue;', // 9
    '      }', // 10
    '    }', // 11
    '    return null;', // 12
    '  }', // 13
    '}', // 14
    '', // 15
    'const after = 1;', // 16
  ].join('\n');
  const state = fileOf(code, javascript({ typescript: true }));

  it('names the class, the method and the blocks inside it, outermost first', () => {
    expect(headers(state, 7)).toEqual([
      'export class Orders {',
      'add(total: number) {',
      'for (const order of this.orders) {',
      'if (order.total === total) {',
    ]);
    expect(headers(state, 12)).toEqual(['export class Orders {', 'add(total: number) {']);
    expect(headers(state, 2)).toEqual(['export class Orders {']);
    expect(headers(state, 3)).toEqual(['export class Orders {']);
  });

  it('counts a block that starts on the line itself as the last of them, and the line that closes a block as inside it', () => {
    expect(enclosing(state, 4)).toEqual([
      { header: 1, last: 14 },
      { header: 4, last: 13 },
    ]);
    expect(headers(state, 13)).toEqual(['export class Orders {', 'add(total: number) {']);
    expect(enclosing(state, 14)).toEqual([{ header: 1, last: 14 }]);
  });

  it('pins the other part of a condition by its own line', () => {
    expect(headers(state, 9).at(-1)).toBe('} else {');
  });

  it('finds nothing around a line outside every block, or a line that is not there', () => {
    expect(enclosing(state, 16)).toEqual([]);
    expect(enclosing(state, 15)).toEqual([]);
    expect(enclosing(state, 0)).toEqual([]);
    expect(enclosing(state, 99)).toEqual([]);
  });

  it('knows a signature written over several lines by its first line', () => {
    const long = [
      'export function placeOrder(', // 1
      '  db: Database,', // 2
      '  user: User,', // 3
      '): Order {', // 4
      '  const items = [', // 5
      '    1,', // 6
      '  ];', // 7
      '  return db.add(user, items);', // 8
      '}', // 9
      'function plain({', // 10
      '  a,', // 11
      '}) {', // 12
      '  return a;', // 13
      '}', // 14
    ].join('\n');
    const written = fileOf(long, javascript({ typescript: true }));
    expect(enclosing(written, 8)).toEqual([{ header: 1, last: 9 }]);
    expect(headers(written, 6)).toEqual(['export function placeOrder(', 'const items = [']);
    expect(headers(written, 13)).toEqual(['function plain({']);
  });

  it('pins two blocks that begin on one line by that line once', () => {
    const nested = fileOf('const all = [{\n  a: 1,\n  b: 2,\n}];\n', javascript());
    expect(enclosing(nested, 2)).toEqual([{ header: 1, last: 4 }]);
  });

  it('leaves out a comment and a text over several lines: they fold, and are no blocks', () => {
    const noted = fileOf('/*\n * A note\n * over lines.\n */\nfunction a() {\n  return 1;\n}\n', javascript());
    expect(enclosing(noted, 2)).toEqual([]);
    expect(headers(noted, 6)).toEqual(['function a() {']);
  });

  it('reads Python, where a block has no brackets', () => {
    const shop = [
      'class Orders:', // 1
      '    def place_order(', // 2
      '        self, db, user,', // 3
      '    ) -> None:', // 4
      '        with db.begin():', // 5
      '            try:', // 6
      '                db.add(user)', // 7
      '            except Exception:', // 8
      '                raise', // 9
      '', // 10
      'x = 1', // 11
    ].join('\n');
    const written = fileOf(shop, python());
    expect(headers(written, 7)).toEqual(['class Orders:', 'def place_order(', 'with db.begin():', 'try:']);
    expect(headers(written, 9).at(-1)).toBe('except Exception:');
    expect(enclosing(written, 11)).toEqual([]);
  });

  it('reads YAML by its keys', () => {
    const written = fileOf('services:\n  web:\n    image: nginx\n    ports:\n      - 80\ndb: 1\n', yaml());
    expect(headers(written, 5)).toEqual(['services:', 'web:', 'ports:']);
    expect(headers(written, 6)).toEqual([]);
  });
});

describe('enclosing, by indentation', () => {
  const script = [
    'if true; then', // 1
    '  for f in *; do', // 2
    '    echo "$f"', // 3
    '', // 4
    '    echo more', // 5
    '  done', // 6
    'fi', // 7
    '', // 8
    'echo after', // 9
  ].join('\n');

  it('names the lines that stand less far in above a line, in a file of no language', () => {
    const state = EditorState.create({ doc: script });
    expect(headers(state, 3)).toEqual(['if true; then', 'for f in *; do']);
    expect(headers(state, 6)).toEqual(['if true; then']);
    expect(enclosing(state, 2)).toEqual([
      { header: 1, last: 6 },
      { header: 2, last: 5 },
    ]);
  });

  it('takes an empty line for as deep as the next line with text', () => {
    const state = EditorState.create({ doc: script });
    expect(headers(state, 4)).toEqual(['if true; then', 'for f in *; do']);
    expect(headers(state, 8)).toEqual([]);
    expect(headers(state, 7)).toEqual([]);
    expect(headers(state, 9)).toEqual([]);
  });

  it('does the same in a language the editor only colours', async () => {
    const { shell } = await import('@codemirror/legacy-modes/mode/shell');
    const state = fileOf(script, StreamLanguage.define(shell));
    expect(headers(state, 5)).toEqual(['if true; then', 'for f in *; do']);
  });
});

describe('rowsAbove', () => {
  const state = fileOf('function a() {\n  if (b) {\n    for (;;) {\n      c();\n    }\n  }\n}\n', javascript());

  it('counts a row for each block around a line, and never more than are allowed', () => {
    expect(rowsAbove(state, 4, 5)).toBe(3);
    expect(rowsAbove(state, 4, 2)).toBe(2);
    expect(rowsAbove(state, 2, 5)).toBe(1);
    // The first line of a block is not pinned over itself.
    expect(rowsAbove(state, 1, 5)).toBe(0);
  });
});

describe('pinsAt', () => {
  /** A page where every line is 10 pixels high, with these blocks on it. */
  const page = (blocks: Block[]) => (height: number) =>
    blocks
      .map((block): Shape => ({ header: block.header, top: (block.header - 1) * 10, bottom: block.last * 10 }))
      .filter((shape) => shape.top < height && shape.bottom > height)
      .sort((a, b) => a.header - b.header);

  // A class over lines 1 to 40, a method over 3 to 30 with a loop over 5 to 20 in it, and a second method.
  const blocks: Block[] = [
    { header: 1, last: 40 },
    { header: 3, last: 30 },
    { header: 5, last: 20 },
    { header: 32, last: 39 },
  ];
  const pins = (scrollTop: number, most = 5) => pinsAt(scrollTop, 10, most, page(blocks));

  it('pins nothing while the first line of every block is in sight', () => {
    expect(pins(0)).toEqual([]);
    expect(pinsAt(-10, 10, 5, page(blocks))).toEqual([]);
  });

  it('pins a block once its first line begins to scroll away', () => {
    expect(pins(1)).toEqual([{ line: 1, top: 0 }]);
    // The method starts on the third line: it is in sight under the pinned class until it reaches the row under it.
    expect(pins(10)).toEqual([{ line: 1, top: 0 }]);
    expect(pins(11)).toEqual([
      { line: 1, top: 0 },
      { line: 3, top: 10 },
    ]);
  });

  it('pins the blocks inside one another under each other, outermost first', () => {
    expect(pins(100)).toEqual([
      { line: 1, top: 0 },
      { line: 3, top: 10 },
      { line: 5, top: 20 },
    ]);
  });

  it('lets the last line of a block push its pinned line out, and does not make it vanish', () => {
    // The loop ends at 200 pixels. Its row lies from 20 to 30 under the top.
    expect(pins(170).at(-1)).toEqual({ line: 5, top: 20 });
    expect(pins(174).at(-1)).toEqual({ line: 5, top: 16 });
    expect(pins(179).at(-1)).toEqual({ line: 5, top: 11 });
    expect(pins(180)).toEqual([
      { line: 1, top: 0 },
      { line: 3, top: 10 },
    ]);
  });

  it('pins the next block when the one before it has gone', () => {
    // Between the two methods only the class is pinned; then the second method comes under it.
    expect(pins(295)).toEqual([{ line: 1, top: 0 }]);
    expect(pins(310)).toEqual([
      { line: 1, top: 0 },
      { line: 32, top: 10 },
    ]);
    expect(pins(395)).toEqual([{ line: 1, top: -5 }]);
    expect(pins(400)).toEqual([]);
  });

  it('keeps the innermost blocks when more are open than rows are allowed', () => {
    expect(pins(100, 2)).toEqual([
      { line: 3, top: 0 },
      { line: 5, top: 10 },
    ]);
    expect(pins(100, 1)).toEqual([{ line: 5, top: 0 }]);
    // Before the loop has reached the last row, the two around it are pinned.
    expect(pins(25, 2)).toEqual([
      { line: 1, top: 0 },
      { line: 3, top: 10 },
    ]);
    expect(pins(100, 0)).toEqual([]);
  });
});

describe('colourRunsIn', () => {
  it('colours a line as it reads in its place in the file', () => {
    const state = fileOf('class Orders:\n    def add(self, total: int):\n        pass\n', python());
    const line = state.doc.line(2);
    const pieces = colourRunsIn(state, line.from, line.to).map((run) => line.text.slice(run.from, run.to));
    expect(pieces).toContain('def');
    expect(pieces).toContain('add');
    // The type of an argument is told from the grammar of the whole file, counted from the start of the line.
    expect(colourRunsIn(state, line.from, line.to).find((run) => run.classes === 'cm-name-type')).toEqual({
      from: 25,
      to: 28,
      classes: 'cm-name-type',
    });
  });
});
