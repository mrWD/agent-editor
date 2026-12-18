import { describe, expect, it } from 'vitest';
import { byFile, fixFilePrompt, many, placeOf, type Problem } from './problems';

const problem = (path: string, line: number, more: Partial<Problem> = {}): Problem => ({
  path,
  line,
  severity: 'error',
  message: 'Something is wrong',
  from: 'TypeScript',
  ...more,
});

describe('the problems by file', () => {
  it("keeps the order of the list for the files, and puts each file's problems in the order of its lines", () => {
    const list = [
      problem('src/b.ts', 9),
      problem('src/a.ts', 4),
      problem('src/b.ts', 2, { column: 5 }),
      problem('src/b.ts', 2, { column: 1, severity: 'warning' }),
    ];
    expect(byFile(list).map((file) => [file.path, file.problems.map(placeOf)])).toEqual([
      ['src/b.ts', ['2:1', '2:5', '9']],
      ['src/a.ts', ['4']],
    ]);
    expect(byFile([])).toEqual([]);
  });

  it('counts in words', () => {
    expect(many(1, 'problem')).toBe('1 problem');
    expect(many(4, 'error')).toBe('4 errors');
    expect(many(0, 'warning')).toBe('0 warnings');
  });
});

describe('the message that asks the agent to fix a file', () => {
  it('names the file and each problem with its place, kind and source, on one line each', () => {
    const said = fixFilePrompt('src/b.ts', [
      problem('src/b.ts', 49, { column: 56, message: "Property 'onSaved' does not exist\n  on type 'Props'" }),
      problem('src/b.ts', 12, { column: 10, severity: 'warning', message: "'useMemo' is never read" }),
    ]);
    expect(said).toBe(
      [
        'The editor shows these problems in src/b.ts:',
        '',
        "- 49:56 error: Property 'onSaved' does not exist on type 'Props' (TypeScript)",
        "- 12:10 warning: 'useMemo' is never read (TypeScript)",
        '',
        'Fix them, then say what you changed.',
      ].join('\n'),
    );
    expect(fixFilePrompt('a.py', [problem('a.py', 3, { from: 'pytest' })])).toBe(
      'The editor shows this problem in a.py:\n\n- 3 error: Something is wrong (pytest)\n\nFix it, then say what you changed.',
    );
  });
});
