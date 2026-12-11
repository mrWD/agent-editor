import { EditorSelection, EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { setTestMarks, testAtCaret, testMarksOf, testsBase, type TestMark } from './tests';

const TEXT = [
  'import pytest',
  '',
  'def test_demo():',
  '    assert True',
  '',
  'class TestGroup:',
  '    def test_in(self):',
  '        pass',
  '',
].join('\n');

const mark = (name: string, line: number, endLine: number, group = false): TestMark => ({
  line,
  endLine,
  name,
  group,
  state: 'none',
  stale: false,
  label: `Run ${name}`,
  message: '',
});

const MARKS = [mark('test_demo', 3, 4), mark('TestGroup', 6, 8, true), mark('TestGroup::test_in', 7, 8)];

function stateWith(marks: TestMark[]): EditorState {
  const state = EditorState.create({ doc: TEXT, extensions: [testsBase] });
  return state.update({ effects: setTestMarks.of(marks) }).state;
}

const brief = (state: EditorState) => testMarksOf(state).map((one) => `${one.name} ${one.line}-${one.endLine}`);

describe('the marks of the tests of a file', () => {
  it('each test has its mark on the line it starts on', () => {
    expect(brief(stateWith(MARKS))).toEqual(['test_demo 3-4', 'TestGroup 6-8', 'TestGroup::test_in 7-8']);
    expect(testMarksOf(EditorState.create({ doc: TEXT }))).toEqual([]);
  });

  it('a mark moves with its line while the text changes above it', () => {
    const state = stateWith(MARKS);
    const typed = state.update({ changes: { from: 0, insert: '# a note\n# another\n' } }).state;
    expect(brief(typed)).toEqual(['test_demo 5-6', 'TestGroup 8-10', 'TestGroup::test_in 9-10']);
  });

  it('a mark past the end of the text is left out, and one line holds one mark', () => {
    const state = stateWith([mark('gone', 40, 41), mark('first', 3, 4), mark('second', 3, 3)]);
    expect(brief(state)).toEqual(['first 3-4']);
  });

  it('new marks take the place of the old ones', () => {
    const state = stateWith(MARKS).update({ effects: setTestMarks.of([mark('test_other', 1, 1)]) }).state;
    expect(brief(state)).toEqual(['test_other 1-1']);
  });

  it('the test the caret is in is the innermost one that reaches its line', () => {
    const at = (line: number) => {
      const state = stateWith(MARKS);
      return testAtCaret(state.update({ selection: EditorSelection.cursor(state.doc.line(line).from) }).state)?.name;
    };
    expect(at(1)).toBeUndefined();
    expect(at(3)).toBe('test_demo');
    expect(at(4)).toBe('test_demo');
    expect(at(5)).toBeUndefined();
    expect(at(6)).toBe('TestGroup');
    expect(at(8)).toBe('TestGroup::test_in');
  });
});
