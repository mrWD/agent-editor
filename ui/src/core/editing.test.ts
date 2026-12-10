import { describe, expect, it } from 'vitest';
import { EDITING_DEFAULT, readEndings, readWidth } from './editing';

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
    expect([EDITING_DEFAULT.indent.size, EDITING_DEFAULT.indent.tabs]).toEqual([4, false]);
    const [web, tabbed] = EDITING_DEFAULT.indent.rules;
    expect(web).toMatchObject({ size: 2, tabs: false });
    expect(web!.extensions).toEqual(expect.arrayContaining(['js', 'tsx', 'json', 'html', 'css', 'yml', 'md']));
    expect(tabbed).toEqual({ extensions: ['go', 'Makefile'], size: 4, tabs: true });
  });
});
