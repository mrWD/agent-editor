import { describe, expect, it } from 'vitest';
import { EDITING_DEFAULT, readEndings, readPinnedMost, readRuler, readWidth } from './editing';

describe('readWidth', () => {
  it('reads a whole number from 1 to 8', () => {
    expect(readWidth('4')).toBe(4);
    expect(readWidth(' 2 ')).toBe(2);
    expect(readWidth('1')).toBe(1);
    expect(readWidth('8')).toBe(8);
  });

  it('takes nothing else for a width', () => {
    for (const typed of ['', '0', '9', '12', '2.5', '-2', 'four', '4 spaces']) expect(readWidth(typed)).toBeNull();
  });
});

describe('readRuler', () => {
  it('reads a whole number of characters from 20 to 400', () => {
    expect(readRuler('100')).toBe(100);
    expect(readRuler(' 80 ')).toBe(80);
    expect(readRuler('20')).toBe(20);
    expect(readRuler('400')).toBe(400);
  });

  it('takes an empty field for no line', () => {
    expect(readRuler('')).toBeNull();
    expect(readRuler('   ')).toBeNull();
  });

  it('takes nothing else', () => {
    for (const typed of ['0', '19', '401', '80.5', '-80', 'wide', '80 characters']) {
      expect(readRuler(typed)).toBeUndefined();
    }
  });
});

describe('readPinnedMost', () => {
  it('reads a whole number of lines from 1 to 10', () => {
    expect(readPinnedMost('5')).toBe(5);
    expect(readPinnedMost(' 1 ')).toBe(1);
    expect(readPinnedMost('10')).toBe(10);
  });

  it('takes nothing else for a number of lines', () => {
    for (const typed of ['', '0', '11', '2.5', '-3', 'many', '3 lines']) expect(readPinnedMost(typed)).toBeNull();
  });
});

describe('readEndings', () => {
  it('reads endings parted by commas or spaces, with or without their dots', () => {
    expect(readEndings('js, ts,tsx')).toEqual(['js', 'ts', 'tsx']);
    expect(readEndings('.java  *.kt;Makefile')).toEqual(['java', 'kt', 'Makefile']);
    expect(readEndings('  ')).toEqual([]);
  });

  it('keeps an ending once, whatever its case', () => {
    expect(readEndings('ts, TS, .ts')).toEqual(['ts']);
  });
});

describe('what the editor comes with', () => {
  it('is four spaces, two for the web, tabs for Go and Makefile, and Tab for a suggestion', () => {
    expect(EDITING_DEFAULT.acceptWith).toBe('tab');
    expect(EDITING_DEFAULT.ruler).toBe(100);
    expect([EDITING_DEFAULT.indent.size, EDITING_DEFAULT.indent.tabs]).toEqual([4, false]);
    const [web, tabbed] = EDITING_DEFAULT.indent.rules;
    expect(web).toMatchObject({ size: 2, tabs: false });
    expect(web!.extensions).toEqual(expect.arrayContaining(['js', 'tsx', 'json', 'html', 'css', 'yml', 'md']));
    expect(tabbed).toEqual({ extensions: ['go', 'Makefile'], size: 4, tabs: true });
  });
});
