import { EditorState } from '@codemirror/state';
import { snippet } from '@codemirror/autocomplete';
import { describe, expect, it } from 'vitest';
import { snippetTemplate, stepsForSpaces, WORDS_FILLED_IN, type Around } from './snippetText';

const AROUND: Around = {
  path: 'shop/orders/order_list.py',
  // A Sunday, early in the year, so that every number needs its leading zero.
  now: new Date(2026, 1, 1, 9, 5, 7),
  lineComment: '#',
};

const read = (text: string, around: Around = AROUND) => snippetTemplate(text, around);

/** The text a template leaves in an empty file once the editor takes it, and where its gaps are. */
function taken(template: string): { text: string; gaps: string[] } {
  let state = EditorState.create({ doc: '' });
  snippet(template)({ state, dispatch: (tr) => (state = tr.state) }, null, 0, 0);
  // The first gap is what is selected once the snippet stands in the file.
  const gaps = state.selection.ranges.map((range) => state.sliceDoc(range.from, range.to));
  return { text: state.doc.toString(), gaps };
}

describe('snippetTemplate', () => {
  it('reads gaps with and without a word in them, and ends where $0 stands', () => {
    expect(read('def ${1:name}($2):\n\t$0')).toBe('def ${1:name}(${2}):\n\t${0}');
    expect(read('// TODO(${1:who}): $0')).toBe('// TODO(${1:who}): ${0}');
    expect(read('${1}, ${2:two}')).toBe('${1}, ${2:two}${0}');
  });

  it('ends after the snippet where no place is given for the caret, and adds nothing to a text without gaps', () => {
    expect(read('console.log($1);')).toBe('console.log(${1});${0}');
    expect(read('Regards')).toBe('Regards');
  });

  it('writes the word of a gap wherever its number comes again', () => {
    expect(read('${1:name} = ${1}; use($1)')).toBe('${1:name} = ${1:name}; use(${1:name})${0}');
    // Said later than it is first used: the word is the same in both places.
    expect(read('$1 and ${1:both}')).toBe('${1:both} and ${1:both}${0}');
  });

  it('fills a gap with the first of its choices', () => {
    expect(read('align: ${1|left,right,center|};')).toBe('align: ${1:left};${0}');
    expect(read('${1|a\\,b,c|}')).toBe('${1:a,b}${0}');
  });

  it('keeps braces, dollars and backslashes of the text as text', () => {
    expect(taken(read('if (${1:ok}) {\n\treturn;\n}')).text).toBe('if (ok) {\n  return;\n}');
    expect(taken(read('price: \\$5 and \\} and \\\\ and $ alone')).text).toBe('price: $5 and } and \\ and $ alone');
    expect(taken(read('const text = `#{x} \\${y}`;')).text).toBe('const text = `#{x} ${y}`;');
    // A backslash takes the meaning from a closing brace, as from a dollar; before an opening one it is a backslash.
    expect(taken(read('/\\{\\d+\\\\}/')).text).toBe('/\\{\\d+\\}/');
    expect(taken(read('${not closed')).text).toBe('${not closed');
  });

  it('puts a gap inside the word of another next to it, and a word with braces before its gap', () => {
    expect(read('${1:function ${2:name}()}')).toBe('${1:function }${2:name}()${0}');
    const object = read('const ${1:options} = ${2:{ deep: true \\}};');
    expect(object).toBe('const ${1:options} = \\{ deep: true \\}${2};${0}');
    expect(taken(object).text).toBe('const options = { deep: true };');
  });

  it('selects the first gap when the editor takes it', () => {
    expect(taken(read('for ${1:item} in ${2:items}:\n\t${0:pass}'))).toEqual({
      text: 'for item in items:\n  pass',
      gaps: ['item'],
    });
  });

  it('fills in the words about the file', () => {
    expect(read('$TM_FILENAME / ${TM_FILENAME_BASE} / $RELATIVE_FILEPATH')).toBe(
      'order_list.py / order_list / shop/orders/order_list.py',
    );
    expect(read('$TM_FILENAME_BASE', { ...AROUND, path: 'Dockerfile' })).toBe('Dockerfile');
  });

  it('fills in the words about the day and the hour', () => {
    expect(read('$CURRENT_YEAR-$CURRENT_MONTH-$CURRENT_DATE $CURRENT_HOUR:$CURRENT_MINUTE:$CURRENT_SECOND')).toBe(
      '2026-02-01 09:05:07',
    );
    expect(read('$CURRENT_YEAR_SHORT $CURRENT_MONTH_NAME $CURRENT_MONTH_NAME_SHORT')).toBe('26 February Feb');
    expect(read('$CURRENT_DAY_NAME $CURRENT_DAY_NAME_SHORT')).toBe('Sunday Sun');
    expect(read('$CURRENT_SECONDS_UNIX')).toBe(String(Math.floor(AROUND.now.getTime() / 1000)));
  });

  it('fills in what a comment starts with in the language of the file, where the language has that', () => {
    expect(read('$LINE_COMMENT TODO')).toBe('# TODO');
    expect(
      read('$BLOCK_COMMENT_START x $BLOCK_COMMENT_END', { ...AROUND, blockComment: { open: '/*', close: '*/' } }),
    ).toBe('/* x */');
    // A language without a block comment: what the snippet gives in its place, or the word as a gap.
    expect(read('${BLOCK_COMMENT_START:<!--}')).toBe('<!--');
    expect(read('$BLOCK_COMMENT_START')).toBe('${1:BLOCK_COMMENT_START}${0}');
  });

  it('writes what the snippet gives in place of a word the editor has nothing for, and makes a gap of a bare one', () => {
    expect(read('${TM_SELECTED_TEXT:nothing selected}')).toBe('nothing selected');
    expect(read('${TM_SELECTED_TEXT:${1:value}}')).toBe('${1:value}${0}');
    expect(read('$CLIPBOARD and ${1:one} and $CLIPBOARD')).toBe('${2:CLIPBOARD} and ${1:one} and ${2:CLIPBOARD}${0}');
  });

  it('rewrites a word the way its snippet asks', () => {
    expect(read('${TM_FILENAME/(.*)\\..+$/$1/}')).toBe('order_list');
    expect(read('${TM_FILENAME_BASE/(.*)/${1:/upcase}/}')).toBe('ORDER_LIST');
    expect(read('${TM_FILENAME_BASE/_(.)/-$1/g}')).toBe('order-list');
    expect(read('${TM_FILENAME_BASE/^(.)/${1:/capitalize}/}')).toBe('Order_list');
    expect(read('${RELATIVE_FILEPATH/\\//./g}')).toBe('shop.orders.order_list.py');
    // A pattern that is none leaves the word as it is; a gap that is rewritten as it is typed is a gap.
    expect(read('${TM_FILENAME/(/x/}')).toBe('order_list.py');
    expect(read('${1:name} ${1/(.*)/${1:/upcase}/}')).toBe('${1:name} ${1:name}${0}');
  });

  it('says which words it fills in', () => {
    expect(WORDS_FILLED_IN).toContain('TM_FILENAME');
    expect(WORDS_FILLED_IN).not.toContain('CLIPBOARD');
  });
});

describe('stepsForSpaces', () => {
  it('writes a tab for each step of a snippet indented with spaces, whatever the width of its step', () => {
    expect(stepsForSpaces('if (a) {\n  b();\n    c();\n}')).toBe('if (a) {\n\tb();\n\t\tc();\n}');
    expect(stepsForSpaces('def f():\n    return 1')).toBe('def f():\n\treturn 1');
  });

  it('leaves a text alone that is not indented, is indented with tabs, or fits no step', () => {
    expect(stepsForSpaces('one\ntwo')).toBe('one\ntwo');
    expect(stepsForSpaces('one\n\ttwo')).toBe('one\n\ttwo');
    expect(stepsForSpaces('a\n  b\n   c')).toBe('a\n  b\n   c');
    // A line of spaces only is no line of code.
    expect(stepsForSpaces('a\n   \n  b')).toBe('a\n   \n\tb');
  });
});
