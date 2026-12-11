import { describe, expect, it } from 'vitest';
import { isOffside, leading, stepsBetween } from './guides';

describe('leading', () => {
  it('counts the columns of spaces and of tabs as they are shown', () => {
    expect(leading('    return x;', 4)).toEqual({ columns: 4, blank: false });
    expect(leading('\t\treturn x;', 4)).toEqual({ columns: 8, blank: false });
    expect(leading('  \treturn x;', 4)).toEqual({ columns: 4, blank: false });
    expect(leading('\treturn x;', 2)).toEqual({ columns: 2, blank: false });
    expect(leading('return x;', 4)).toEqual({ columns: 0, blank: false });
  });

  it('says of a line of white space alone that it is empty', () => {
    expect(leading('', 4)).toEqual({ columns: 0, blank: true });
    expect(leading('    ', 4)).toEqual({ columns: 4, blank: true });
    expect(leading('\t', 4)).toEqual({ columns: 4, blank: true });
  });
});

describe('stepsBetween', () => {
  it('puts an empty line under the line that opens a block inside the block', () => {
    expect(stepsBetween(0, 1, false)).toBe(1);
    expect(stepsBetween(1, 3, false)).toBe(2);
  });

  it('keeps an empty line between lines of one depth at that depth', () => {
    expect(stepsBetween(2, 2, false)).toBe(2);
    expect(stepsBetween(0, 0, false)).toBe(0);
  });

  it('keeps an empty line above a closing bracket inside the block the bracket ends', () => {
    expect(stepsBetween(2, 0, false)).toBe(1);
    expect(stepsBetween(3, 1, false)).toBe(2);
  });

  it('ends the block with its last line of text where indentation alone makes it', () => {
    expect(stepsBetween(1, 0, true)).toBe(0);
    expect(stepsBetween(3, 1, true)).toBe(1);
  });

  it('gives no lines at the very top and the very bottom of a file', () => {
    expect(stepsBetween(null, 2, false)).toBe(0);
    expect(stepsBetween(2, null, false)).toBe(0);
  });
});

describe('isOffside', () => {
  it('knows the languages where indentation alone ends a block by the ending of the file', () => {
    expect(isOffside('app/main.py')).toBe(true);
    expect(isOffside('compose.YAML')).toBe(true);
    expect(isOffside('src/a.ts')).toBe(false);
    expect(isOffside('Makefile')).toBe(false);
    expect(isOffside('.yml')).toBe(false);
  });
});
