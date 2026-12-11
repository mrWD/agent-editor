import { describe, expect, it } from 'vitest';
import { linesOf, offerTerminal, terminalsOf, type BufferLike } from './termText';

/** A buffer of rows; a row that begins with ">" goes on from the row above, as in a narrow terminal. */
const buffer = (rows: string[]): BufferLike => ({
  length: rows.length,
  getLine: (index) => {
    const row = rows[index];
    if (row === undefined) return undefined;
    const wrapped = row.startsWith('>');
    return { isWrapped: wrapped, translateToString: () => (wrapped ? row.slice(1) : row) };
  },
});

describe('what a terminal printed, as text', () => {
  it('is its lines as they were printed, without the empty rows under the last', () => {
    expect(
      linesOf(buffer(['$ npm test', 'a long line that the termi', '>nal had to break', 'ok', '', '']), 200),
    ).toEqual(['$ npm test', 'a long line that the terminal had to break', 'ok']);
    expect(linesOf(buffer(['', '']), 200)).toEqual([]);
    expect(linesOf(buffer([]), 200)).toEqual([]);
  });

  it('is only the last lines of a long session', () => {
    const rows = Array.from({ length: 50 }, (_, n) => `line ${n}`);
    expect(linesOf(buffer(rows), 3)).toEqual(['line 47', 'line 48', 'line 49']);
  });

  it('offers the terminals of a task that are drawn, the one looked at last first', () => {
    const first = offerTerminal(
      'task-a',
      () => 'Terminal',
      () => ['one'],
    );
    const second = offerTerminal(
      'task-a',
      () => 'Terminal 2',
      () => ['two'],
    );
    const other = offerTerminal(
      'task-b',
      () => 'Terminal',
      () => ['elsewhere'],
    );
    expect(terminalsOf('task-a').map((one) => one.name)).toEqual(['Terminal 2', 'Terminal']);
    first.looked();
    expect(terminalsOf('task-a').map((one) => one.name)).toEqual(['Terminal', 'Terminal 2']);
    expect(terminalsOf('task-a')[0]!.read()).toEqual(['one']);
    first.gone();
    expect(terminalsOf('task-a').map((one) => one.name)).toEqual(['Terminal 2']);
    // One that has no name right now is not offered: the terminal of an agent, or of a task worked on by hand.
    let named: string | null = null;
    const quiet = offerTerminal(
      'task-a',
      () => named,
      () => ['three'],
    );
    expect(terminalsOf('task-a').map((one) => one.name)).toEqual(['Terminal 2']);
    named = 'Terminal 3';
    expect(terminalsOf('task-a').map((one) => one.name)).toEqual(['Terminal 3', 'Terminal 2']);
    quiet.gone();
    second.gone();
    other.gone();
    expect(terminalsOf('task-a')).toEqual([]);
  });
});
