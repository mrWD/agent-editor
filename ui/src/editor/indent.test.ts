import { describe, expect, it } from 'vitest';
import { EDITING_DEFAULT, type Editing } from '../core/editing';
import { indentInUse, indentName, indentOf, indentWords, ruleFor } from './indent';

const settings: Editing['indent'] = EDITING_DEFAULT.indent;
const lines = (text: string) => text.split('\n');

describe('ruleFor', () => {
  it('finds the rule that names the ending of a file, whatever its case', () => {
    expect(ruleFor('src/app.ts', settings.rules)?.size).toBe(2);
    expect(ruleFor('src/App.TSX', settings.rules)?.size).toBe(2);
    expect(ruleFor('cmd/main.go', settings.rules)?.tabs).toBe(true);
    expect(ruleFor('main.py', settings.rules)).toBeNull();
    expect(ruleFor('LICENSE', settings.rules)).toBeNull();
  });

  it('finds a rule that names a whole file name', () => {
    expect(ruleFor('Makefile', settings.rules)?.tabs).toBe(true);
    expect(ruleFor('tools/makefile', settings.rules)?.tabs).toBe(true);
    // A folder of that name says nothing about the files in it.
    expect(ruleFor('Makefile/notes.txt', settings.rules)).toBeNull();
  });

  it('looks at the last ending only', () => {
    expect(ruleFor('archive.ts.bak', settings.rules)).toBeNull();
    expect(ruleFor('types.d.ts', settings.rules)?.size).toBe(2);
  });
});

describe('indentOf', () => {
  it('says nothing about a text where nothing is indented', () => {
    expect(indentOf(lines(''))).toBeNull();
    expect(indentOf(lines('one\ntwo\n\nthree\n'))).toBeNull();
  });

  it('sees tabs', () => {
    expect(indentOf(lines('func main() {\n\tprintln("a")\n\tif x {\n\t\treturn\n\t}\n}\n'))).toEqual({ tabs: true });
  });

  it('sees how many spaces a step takes', () => {
    expect(indentOf(lines('def a():\n  if x:\n    return 1\n  return 2\n'))).toEqual({ tabs: false, size: 2 });
    expect(indentOf(lines('def a():\n    if x:\n        return 1\n    return 2\n'))).toEqual({ tabs: false, size: 4 });
    expect(indentOf(lines('a:\n   b:\n      c: 1\n'))).toEqual({ tabs: false, size: 3 });
  });

  it('takes the step most lines take, not a line pushed over to stand under something', () => {
    const text = [
      'function total(list) {',
      '  const sum = list.reduce((all, one) => all + one,',
      '                          0);',
      '  if (sum > 0) {',
      '    return sum;',
      '  }',
      '  return 0;',
      '}',
    ].join('\n');
    expect(indentOf(lines(text))).toEqual({ tabs: false, size: 2 });
  });

  it('does not take the one space of a comment block for an indentation', () => {
    expect(indentOf(lines('/**\n * A comment.\n */\nexport const a = 1;\n'))).toBeNull();
    expect(indentOf(lines('/**\n * A comment.\n */\nfunction a() {\n    return 1;\n}\n'))).toEqual({
      tabs: false,
      size: 4,
    });
  });

  it('goes with what most lines start with when a file has both', () => {
    expect(indentOf(lines('a {\n\tb\n\tc\n\td\n}\ne {\n  f\n}\n'))).toEqual({ tabs: true });
    expect(indentOf(lines('a {\n  b\n  c\n  d\n}\ne {\n\tf\n}\n'))).toEqual({ tabs: false, size: 2 });
  });
});

describe('indentInUse', () => {
  it('gives a new or empty file what Settings say for all files', () => {
    expect(indentInUse('main.py', lines(''), settings)).toEqual({
      size: 4,
      tabs: false,
      from: 'all',
      set: { size: 4, tabs: false },
      ruleFor: null,
    });
  });

  it('gives a new file what the rule for its ending says', () => {
    const web = indentInUse('src/new.ts', lines('export const a = 1;\n'), settings);
    expect([web.size, web.tabs, web.from]).toEqual([2, false, 'rule']);
    expect(web.ruleFor).toContain('ts');
    const go = indentInUse('main.go', lines('package main\n'), settings);
    expect([go.size, go.tabs, go.from]).toEqual([4, true, 'rule']);
  });

  it('lets a file that is indented another way keep its own', () => {
    const python = indentInUse('main.py', lines('def a():\n  return 1\n'), settings);
    expect([python.size, python.tabs, python.from]).toEqual([2, false, 'file']);
    expect(python.set).toEqual({ size: 4, tabs: false });

    const script = indentInUse('src/old.js', lines('function a() {\n\treturn 1;\n}\n'), settings);
    // The tabs are the file's; how wide one is shown is what Settings say a step is.
    expect([script.size, script.tabs, script.from]).toEqual([2, true, 'file']);

    const spaced = indentInUse('main.go', lines('func a() {\n  return\n}\n'), settings);
    expect([spaced.size, spaced.tabs, spaced.from]).toEqual([2, false, 'file']);
  });

  it('says a file comes from Settings when it is written the way they say', () => {
    expect(indentInUse('main.py', lines('def a():\n    return 1\n'), settings).from).toBe('all');
    expect(indentInUse('a.ts', lines('if (a) {\n  b();\n}\n'), settings).from).toBe('rule');
    expect(indentInUse('main.go', lines('func a() {\n\treturn\n}\n'), settings).from).toBe('rule');
  });
});

describe('indentWords', () => {
  it('names an indentation', () => {
    expect(indentName({ size: 4, tabs: false })).toBe('4 spaces');
    expect(indentName({ size: 1, tabs: false })).toBe('1 space');
    expect(indentName({ size: 4, tabs: true })).toBe('tabs');
  });

  it('says which indentation is in use and where it comes from', () => {
    expect(indentWords(indentInUse('main.py', lines(''), settings))).toEqual({
      text: 'Indentation: 4 spaces',
      why: 'From the indentation for all files in Settings. A file that is already indented another way keeps its own.',
    });
    const go = indentWords(indentInUse('main.go', lines(''), settings));
    expect(go.text).toBe('Indentation: tabs');
    expect(go.why).toBe(
      'From the rule for go, Makefile in Settings. A tab is shown 4 columns wide. A file that is already indented another way keeps its own.',
    );
  });

  it('says so when the file keeps an indentation of its own', () => {
    const words = indentWords(indentInUse('main.py', lines('def a():\n  return 1\n'), settings));
    expect(words.text).toBe('Indentation: 2 spaces, as the file is written');
    expect(words.why).toBe(
      'This file is already indented with 2 spaces, and it keeps that, so it is never indented two ways. Settings say 4 spaces for a file like this: that is what a new or empty file gets.',
    );
  });
});
