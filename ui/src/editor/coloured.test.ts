import { python } from '@codemirror/lang-python';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { colourRuns, kindAndCode } from './coloured';

describe('kindAndCode', () => {
  it('parts what a server calls a name from the signature after it', () => {
    expect(kindAndCode('(variable) __tablename__: str')).toEqual({ kind: 'variable', code: '__tablename__: str' });
    expect(kindAndCode('(type alias) Wallets = dict[str, float]')).toEqual({
      kind: 'type alias',
      code: 'Wallets = dict[str, float]',
    });
  });

  it('leaves code that begins with a bracket of its own as it is', () => {
    expect(kindAndCode('def f(a: str) -> bool')).toEqual({ kind: null, code: 'def f(a: str) -> bool' });
    expect(kindAndCode('(a, b) = pair')).toEqual({ kind: null, code: '(a, b) = pair' });
    expect(kindAndCode('(Variable) x')).toEqual({ kind: null, code: '(Variable) x' });
  });
});

describe('colourRuns', () => {
  const state = EditorState.create({ extensions: [python()] });
  /** The pieces of the code that have a colour, as their text and whether it is the colour of a type or a given name. */
  const pieces = (code: string) =>
    colourRuns(code, state).map((run) => [
      code.slice(run.from, run.to),
      run.classes === 'cm-name-type' ? 'type' : run.classes === 'cm-name-given' ? 'given' : 'colour',
    ]);

  it('colours a signature of Python as the editor colours the code: the type too, which the grammar leaves plain', () => {
    expect(pieces('__tablename__: str')).toEqual([['str', 'type']]);
    expect(pieces('def is_wallet_exist(wallet_name: str) -> bool')).toEqual([
      ['def', 'colour'],
      ['is_wallet_exist', 'colour'],
      ['str', 'type'],
      ['bool', 'type'],
    ]);
    expect(pieces("__tablename__ = 'wallet'")).toEqual([["'wallet'", 'colour']]);
    expect(pieces('raise HTTPException(status_code=404)')).toEqual([
      ['raise', 'colour'],
      ['HTTPException', 'colour'],
      ['status_code', 'given'],
      ['404', 'colour'],
    ]);
  });

  it('gives pieces in order and none inside another, and none for a file without a language', () => {
    const runs = colourRuns('x: dict[str, float] = {}', state);
    for (let at = 1; at < runs.length; at++) expect(runs[at]!.from).toBeGreaterThanOrEqual(runs[at - 1]!.to);
    expect(colourRuns('x: str', EditorState.create({}))).toEqual([]);
  });
});
