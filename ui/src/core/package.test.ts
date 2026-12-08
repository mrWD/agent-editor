import { describe, expect, it } from 'vitest';
import {
  byLevel,
  changeWords,
  exampleForAgent,
  readPackage,
  readWords,
  surfaceForAgent,
  type SurfaceChange,
} from './package';

const answer = {
  readme: 'README.md',
  examples: [
    { id: 'a1', heading: 'Install', script: 'npm install -g shop-cli', danger: 'It installs something.', new: false },
    { id: 'b2', heading: 'Use', script: 'shop orders --count\nshop --version', danger: null, new: true },
    { heading: 'No id', script: 'x' },
    { id: 'c3', script: '' },
  ],
  changes: [
    {
      path: 'src/index.ts',
      name: 'legacy',
      kind: 'function',
      change: 'removed',
      level: 'breaking',
      before: 'export function legacy(): void',
      after: null,
      to: null,
    },
    {
      path: 'src/index.ts',
      name: 'limit',
      kind: 'const',
      change: 'moved',
      level: 'careful',
      before: 'export const limit',
      after: 'export const limit',
      to: 'src/limits.ts',
    },
    {
      path: 'src/index.ts',
      name: 'total',
      kind: 'function',
      change: 'changed',
      level: 'careful',
      before: 'export function total(list: number[]): number',
      after: 'export function total(list: number[], tax = 0): number',
      to: null,
    },
    {
      path: 'src/index.ts',
      name: 'count',
      kind: 'function',
      change: 'added',
      level: 'safe',
      before: null,
      after: 'export function count(): number',
      to: null,
    },
    { path: 'src/index.ts', name: 'odd', kind: 'function', change: 'renamed', level: 'safe' },
  ],
  files: 2,
  note: null,
};

describe('a package in the Preview', () => {
  it('reads what the core found, and nothing it did not say', () => {
    const state = readPackage(answer);
    expect(state.examples.map((one) => one.id)).toEqual(['a1', 'b2']);
    expect(state.examples[1]).toEqual({
      id: 'b2',
      heading: 'Use',
      script: 'shop orders --count\nshop --version',
      danger: null,
      new: true,
    });
    expect(state.changes.map((one) => one.name)).toEqual(['legacy', 'limit', 'total', 'count']);
    expect(readPackage(null)).toEqual({ readme: null, examples: [], changes: [], files: 0, note: null });
    expect(readPackage({ changes: [{ name: 'x', change: 'added', level: 'of its own' }] }).changes[0]!.level).toBe(
      'safe',
    );
  });

  it('groups the differences by what they do to those who use the code', () => {
    const state = readPackage(answer);
    expect(byLevel(state.changes).map((group) => [group.level, group.changes.length])).toEqual([
      ['breaking', 1],
      ['careful', 2],
      ['safe', 1],
    ]);
    expect(byLevel(state.changes.slice(3)).map((group) => group.level)).toEqual(['safe']);
    expect(byLevel([])).toEqual([]);
    expect([readWords(1), readWords(3)]).toEqual([
      '1 file the task touched was read',
      '3 files the task touched were read',
    ]);
  });

  it('says what happened to one thing', () => {
    const change = (over: Partial<SurfaceChange>): SurfaceChange => ({
      path: 'a.ts',
      name: 'x',
      kind: 'function',
      change: 'changed',
      level: 'careful',
      before: null,
      after: null,
      to: null,
      ...over,
    });
    expect(changeWords(change({}))).toBe('takes or gives something else');
    expect(changeWords(change({ kind: 'interface' }))).toBe('is not what it was');
    expect(changeWords(change({ change: 'removed' }))).toBe('was taken away');
    expect(changeWords(change({ change: 'removed', kind: 're-export' }))).toBe('is no longer handed on');
    expect(changeWords(change({ change: 'moved', to: 'src/b.ts' }))).toBe('moved to src/b.ts');
    expect(changeWords(change({ change: 'added' }))).toBe('is new');
    expect(changeWords(change({ change: 'added', kind: 're-export' }))).toBe('is handed on now');
  });

  it('says the differences to the agent in words, what breaks first', () => {
    expect(surfaceForAgent(readPackage(answer))).toEqual({
      title: 'what this task changes in what the code hands out',
      text: [
        'What this task changes in what the code hands out to the code that uses it, read from the files before and after. Nothing was compiled.',
        '',
        'Breaks the code that uses it:',
        '- src/index.ts: function legacy was taken away',
        '  export function legacy(): void',
        '',
        'Worth a look:',
        '- src/index.ts: const limit moved to src/limits.ts',
        '  export const limit',
        '- src/index.ts: function total takes or gives something else',
        '  before: export function total(list: number[]): number',
        '  now:    export function total(list: number[], tax = 0): number',
        '',
        'New:',
        '- src/index.ts: function count is new',
        '  export function count(): number',
        '',
        '1 of these breaks the code that uses it.',
      ].join('\n'),
    });
    expect(surfaceForAgent(readPackage(null)).text).toContain('Nothing that is handed out differs.');
  });

  it('says how an example ended, with what it printed', () => {
    const state = readPackage(answer);
    expect(exampleForAgent(state.examples[1]!, state.readme, { exit: 3, output: 'orders: 7' })).toEqual({
      title: 'the example shop orders --count',
      text: [
        'An example of README.md, under "Use", run at the top of the project as a reader would run it:',
        '',
        '$ shop orders --count',
        '$ shop --version',
        '',
        'It ended with code 3.',
        'It printed:\norders: 7',
      ].join('\n'),
    });
    const quiet = exampleForAgent({ ...state.examples[1]!, heading: '' }, null, { exit: 0, output: null });
    expect(quiet.text).toContain('An example of the README, run at the top');
    expect(quiet.text).toContain('It ended well.\nIt printed nothing.');
    expect(exampleForAgent(state.examples[1]!, null, { exit: null, output: 'x', stopped: true }).text).toContain(
      'It was stopped.',
    );
  });
});
