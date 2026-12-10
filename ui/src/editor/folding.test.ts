import { foldable, StreamLanguage } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { foldByIndent, folding } from './folding';

/** The text a fold from line `number` hides, or `null` when that line does not fold. */
function hidden(state: EditorState, number: number, by = foldByIndent): string | null {
  const line = state.doc.line(number);
  const range = by(state, line.from, line.to);
  return range ? state.doc.sliceString(range.from, range.to) : null;
}

describe('foldByIndent', () => {
  const text = [
    'servers:',
    '  web:',
    '    port: 80',
    '',
    '    host: a',
    '  db:',
    '    port: 5432',
    '',
    'last: 1',
    '',
  ].join('\n');
  const state = EditorState.create({ doc: text });

  it('folds the lines that stand further in, up to the last of them', () => {
    expect(hidden(state, 1)).toBe('\n  web:\n    port: 80\n\n    host: a\n  db:\n    port: 5432');
    expect(hidden(state, 2)).toBe('\n    port: 80\n\n    host: a');
    expect(hidden(state, 6)).toBe('\n    port: 5432');
  });

  it('does not fold a line with nothing further in under it', () => {
    expect(hidden(state, 3)).toBeNull();
    expect(hidden(state, 5)).toBeNull();
    expect(hidden(state, 9)).toBeNull();
  });

  it('does not fold an empty line', () => {
    expect(hidden(state, 4)).toBeNull();
    expect(hidden(state, 10)).toBeNull();
  });

  it('counts a tab as wide as the file shows it', () => {
    const tabbed = EditorState.create({ doc: 'a:\n\tb: 1\n    c: 2\nd: 3\n', extensions: EditorState.tabSize.of(4) });
    expect(hidden(tabbed, 1)).toBe('\n\tb: 1\n    c: 2');
    expect(hidden(tabbed, 2)).toBeNull();
  });
});

describe('folding', () => {
  const shell = 'if true; then\n  echo one\n  echo two\nfi\n';

  it('folds a file of no language by its indentation', () => {
    const state = EditorState.create({ doc: shell, extensions: folding() });
    expect(hidden(state, 1, foldable)).toBe('\n  echo one\n  echo two');
    expect(hidden(state, 2, foldable)).toBeNull();
  });

  it('folds a language that is only coloured by its indentation', async () => {
    const { shell: mode } = await import('@codemirror/legacy-modes/mode/shell');
    const state = EditorState.create({ doc: shell, extensions: [folding(), StreamLanguage.define(mode)] });
    expect(hidden(state, 1, foldable)).toBe('\n  echo one\n  echo two');
  });

  it('leaves a language with a grammar to say what folds', async () => {
    const { javascript } = await import('@codemirror/lang-javascript');
    const code = 'function a() {\n  return [\n    1,\n  ];\n}\nconst b = call(\n  1,\n);\n';
    const state = EditorState.create({ doc: code, extensions: [folding(), javascript()] });
    // The braces stay on screen: the grammar folds what is between them, not the lines by their depth.
    expect(hidden(state, 1, foldable)).toBe('\n  return [\n    1,\n  ];\n');
    // By indentation this line would fold; the grammar has nothing to fold in a call.
    expect(hidden(state, 6, foldable)).toBeNull();
  });
});
