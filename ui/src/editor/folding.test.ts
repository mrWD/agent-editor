import { foldable, foldedRanges, foldEffect, StreamLanguage } from '@codemirror/language';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { foldByIndent, folding, foldsWithProblems, foldsWrittenInto } from './folding';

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

describe('a fold that is written into', () => {
  const text = 'import a\nimport b\nimport c\n\nx = 1\n';
  /** The three imports with the last two folded into the line of the first. */
  const start = () => {
    const state = EditorState.create({ doc: text, extensions: folding() });
    return state.update({ effects: foldEffect.of({ from: 8, to: 26 }) }).state;
  };
  const foldsOf = (state: EditorState) => {
    const folds: string[] = [];
    foldedRanges(state).between(0, state.doc.length, (from, to) => void folds.push(state.doc.sliceString(from, to)));
    return folds;
  };
  const after = (spec: TransactionSpec) => start().update(spec);

  it('opens for a suggestion or a fix that writes inside it', () => {
    expect(foldsOf(start())).toEqual(['\nimport b\nimport c']);
    // A name that brings its import: the line is written between the folded ones.
    const completed = after({ changes: { from: 18, insert: 'import bb\n' }, userEvent: 'input.complete' });
    expect(foldsWrittenInto(completed)).toEqual([{ from: 8, to: 36 }]);
    expect(foldsOf(completed.state)).toEqual([]);
    expect(foldsOf(after({ changes: { from: 9, to: 17, insert: 'import d' }, userEvent: 'input.fix' }).state)).toEqual(
      [],
    );
  });

  it('stays folded when a file is tidied on save or changed on disk', () => {
    const tidied = after({ changes: { from: 18, insert: 'import bb\n' }, userEvent: 'format' });
    expect(foldsOf(tidied.state)).toEqual(['\nimport b\nimport bb\nimport c']);
    expect(foldsOf(after({ changes: { from: 18, insert: 'import bb\n' } }).state)).toHaveLength(1);
  });

  it('stays folded for what is written next to it or elsewhere', () => {
    // At the end of the folded lines: the new line stands under the fold, in sight.
    const under = after({ changes: { from: 26, insert: '\nimport d' }, userEvent: 'input.complete' });
    expect(foldsWrittenInto(under)).toEqual([]);
    expect(foldsOf(under.state)).toEqual(['\nimport b\nimport c']);
    // On the line the fold starts on, and far below it.
    expect(foldsOf(after({ changes: { from: 8, insert: 'a' }, userEvent: 'input.type' }).state)).toHaveLength(1);
    expect(foldsOf(after({ changes: { from: 33, insert: '2' }, userEvent: 'input.type' }).state)).toHaveLength(1);
  });
});

describe('foldsWithProblems', () => {
  const folds = [
    { from: 8, to: 26 },
    { from: 40, to: 60 },
  ];

  it('names the folds that hide a problem, each with the worst it hides', () => {
    const problems = [
      { from: 12, severity: 'warning' },
      { from: 20, severity: 'error' },
      { from: 45, severity: 'warning' },
    ];
    expect(foldsWithProblems(folds, problems)).toEqual([
      { fold: folds[0], severity: 'error' },
      { fold: folds[1], severity: 'warning' },
    ]);
  });

  it('leaves out a problem that is in sight, and what is only a hint or a note', () => {
    // On the line the fold starts on, and after its end.
    expect(foldsWithProblems(folds, [{ from: 8, severity: 'error' }])).toEqual([]);
    expect(foldsWithProblems(folds, [{ from: 30, severity: 'error' }])).toEqual([]);
    expect(
      foldsWithProblems(folds, [
        { from: 12, severity: 'hint' },
        { from: 45, severity: 'info' },
      ]),
    ).toEqual([]);
  });

  it('marks the line of a fold whose lines hold a problem a language server found', async () => {
    const { setDiagnostics } = await import('@codemirror/lint');
    const { EditorView } = await import('@codemirror/view');
    const doc = 'import a\nimport b\nimport c\n\nx = 1\n';
    let state = EditorState.create({ doc, extensions: folding() });
    state = state.update({ effects: foldEffect.of({ from: 8, to: 26 }) }).state;
    const marked = (now: EditorState) => {
      const classes: string[] = [];
      for (const source of now.facet(EditorView.decorations)) {
        if (typeof source === 'function') continue;
        source.between(0, now.doc.length, (from, _to, mark) => {
          const name = (mark.spec as { class?: string }).class;
          if (name?.includes('cm-fold-problem')) classes.push(`${from}: ${name}`);
        });
      }
      return classes;
    };
    expect(marked(state)).toEqual([]);
    const problem = { from: 16, to: 17, severity: 'error' as const, message: 'No module named b' };
    state = state.update(setDiagnostics(state, [problem])).state;
    expect(marked(state)).toEqual(['0: cm-fold-problem cm-fold-problem-error']);
    state = state.update(setDiagnostics(state, [])).state;
    expect(marked(state)).toEqual([]);
  });
});
