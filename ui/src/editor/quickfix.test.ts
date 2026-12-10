import { setDiagnostics, type Diagnostic } from '@codemirror/lint';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { problemAtCaret } from './quickfix';

const text = 'first line\nbeta FIXME gamma TODO\nlast line\n';

/** A state with the caret at `caret` and these problems in it. */
function stateWith(caret: number, problems: Diagnostic[]): EditorState {
  const state = EditorState.create({ doc: text, selection: { anchor: caret } });
  return state.update(setDiagnostics(state, problems)).state;
}

const fixme: Diagnostic = { from: 16, to: 21, severity: 'warning', message: 'FIXME' };
const todo: Diagnostic = { from: 28, to: 32, severity: 'error', message: 'TODO' };

describe('problemAtCaret', () => {
  it('finds the problem the caret is in, and at either end of it', () => {
    for (const caret of [16, 18, 21]) {
      expect(problemAtCaret(stateWith(caret, [fixme, todo]))).toEqual({ diagnostic: fixme, from: 16, to: 21 });
    }
  });

  it('gives the very problem that was reported, not a copy of it', () => {
    expect(problemAtCaret(stateWith(18, [fixme]))?.diagnostic).toBe(fixme);
  });

  it('takes the worst problem of the line when the caret is in none', () => {
    expect(problemAtCaret(stateWith(11, [fixme, todo]))?.diagnostic).toBe(todo);
    expect(problemAtCaret(stateWith(11, [fixme]))?.diagnostic).toBe(fixme);
  });

  it('takes the worst of two problems at the same place', () => {
    const worse: Diagnostic = { from: 16, to: 21, severity: 'error', message: 'worse' };
    expect(problemAtCaret(stateWith(18, [fixme, worse]))?.diagnostic).toBe(worse);
  });

  it('finds nothing on a line without problems', () => {
    expect(problemAtCaret(stateWith(3, [fixme, todo]))).toBeNull();
    expect(problemAtCaret(stateWith(36, [fixme, todo]))).toBeNull();
    expect(problemAtCaret(stateWith(18, []))).toBeNull();
  });
});
