import { describe, expect, it } from 'vitest';
import {
  byLevel,
  callName,
  changelogWords,
  changeWords,
  exampleCounts,
  exampleForAgent,
  examplePrompt,
  levelCounts,
  manifestWords,
  nextVersion,
  readPackage,
  readWords,
  releasePrompt,
  surfaceForAgent,
  whereNow,
  type SurfaceChange,
} from './package';

const answer = {
  readme: 'README.md',
  examples: [
    { id: 'a1', heading: 'Install', script: 'npm install -g shop-cli', danger: 'It installs something.', new: false },
    { id: 'b2', heading: 'Use', script: 'shop orders --count\nshop --version', danger: null, new: true, line: 12 },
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
      line: 5,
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
      line: 1,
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
  manifest: {
    ecosystem: 'npm',
    path: 'package.json',
    name: 'shop-client',
    version: '1.4.2',
    versionLine: 3,
    private: false,
  },
  changelog: { path: 'CHANGELOG.md', heading: '1.4.2', line: 3, touched: false },
  commands: [
    { id: 'pack', command: 'npm pack --dry-run', note: null },
    { id: 'try', command: 'set -e', note: 'Its dependencies are fetched.' },
    { id: 'publish', command: 'npm publish' },
  ],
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
      line: 12,
    });
    expect(state.changes.map((one) => one.name)).toEqual(['legacy', 'limit', 'total', 'count']);
    expect(state.changes.map((one) => one.line)).toEqual([5, 1, null, null]);
    expect(state.manifest?.versionLine).toBe(3);
    expect(state.changelog).toEqual({ path: 'CHANGELOG.md', heading: '1.4.2', line: 3, touched: false });
    expect(state.commands.map((one) => one.id)).toEqual(['pack', 'try']);
    expect(readPackage(null)).toEqual({
      readme: null,
      examples: [],
      changes: [],
      files: 0,
      note: null,
      manifest: null,
      changelog: null,
      commands: [],
    });
    expect(readPackage({ manifest: { ecosystem: 'maven', path: 'pom.xml' } }).manifest).toBeNull();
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
      line: null,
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

describe('what users of the package get, and before it goes out', () => {
  const state = readPackage(answer);

  it('says what the package is, and where each name is now', () => {
    expect(manifestWords(state.manifest!)).toBe('1.4.2 · npm package');
    expect(manifestWords({ ...state.manifest!, ecosystem: 'cargo', version: null, private: true })).toBe(
      'Rust crate · not to be published',
    );
    expect(state.changes.map(callName)).toEqual(['legacy()', 'limit', 'total()', 'count()']);
    expect(state.changes.map(whereNow)).toEqual([
      null,
      { path: 'src/limits.ts', line: 1 },
      { path: 'src/index.ts', line: 1 },
      { path: 'src/index.ts', line: 1 },
    ]);
    expect(levelCounts(state.changes).map((one) => one.text)).toEqual(['1 breaks users', '2 worth a look', '1 new']);
    expect(levelCounts([state.changes[0]!, state.changes[0]!])[0]!.text).toBe('2 break users');
  });

  it('counts how the examples ran', () => {
    expect(exampleCounts(state.examples, {}).map((one) => one.text)).toEqual(['2 not run']);
    expect(
      exampleCounts(state.examples, { a1: { running: false, exit: 2 }, b2: { running: false, exit: 0 } }).map((one) => [
        one.tone,
        one.text,
      ]),
    ).toEqual([
      ['bad', '1 failed'],
      ['good', '1 ended well'],
    ]);
    expect(exampleCounts(state.examples, { a1: { running: true, exit: null } }).map((one) => one.text)).toEqual([
      '1 running',
      '1 not run',
    ]);
  });

  it('tells the next version by what the task does to the users', () => {
    const [legacy, limit, , count] = state.changes;
    expect(nextVersion('1.4.2', state.changes)).toEqual({
      next: '2.0.0',
      fix: '1.4.3',
      words: 'It takes something away from its users, so the next version is 2.0.0, not 1.4.3.',
    });
    expect(nextVersion('0.3.1', [legacy!])?.next).toBe('0.4.0');
    expect(nextVersion('1.4.2', [count!])?.words).toBe(
      'It adds to what its users get, so the next version is 1.5.0, not 1.4.3.',
    );
    expect(nextVersion('v1.4.2', [limit!, count!])?.words).toBe(
      'It changes what its users get, so the next version is 1.5.0 at least, not 1.4.3; if one worth a look breaks them, more.',
    );
    expect(nextVersion('1.4.2', [])?.words).toBe('Nothing its users get has changed, so the next version is 1.4.3.');
    expect(nextVersion(null, state.changes)).toBeNull();
    expect(nextVersion('next', state.changes)).toBeNull();
  });

  it('says what the changelog has of the task, and asks the agent for the version and the entry', () => {
    expect(changelogWords(state.changelog)).toBe('CHANGELOG.md has nothing from this task yet.');
    expect(changelogWords({ ...state.changelog!, touched: true, heading: 'Unreleased' })).toBe(
      'This task wrote in CHANGELOG.md: its newest entry is "Unreleased".',
    );
    expect(changelogWords(null)).toBe('The project has no changelog at its top.');
    const asked = releasePrompt(state, '2.0.0');
    expect(asked).toMatch(
      /^Raise the version of shop-client in package\.json from 1\.4\.2 to 2\.0\.0, and write the entry of this change in CHANGELOG\.md, at its top, written for those who use shop-client/,
    );
    expect(asked).toContain('- src/index.ts: function legacy was taken away');
    expect(releasePrompt({ ...state, changelog: null, manifest: null }, null)).toMatch(
      /^Start a CHANGELOG\.md at the top of the project with the entry of this change, written for those who use the package/,
    );
  });

  it('asks the agent to make a failed example work again', () => {
    const asked = examplePrompt(state.examples[1]!, 'README.md', { exit: 2, output: 'Error: No such option' });
    expect(asked).toContain('An example of README.md, under "Use", run at the top of the project (line 12)');
    expect(asked).toContain('It ended with code 2.');
    expect(asked).toMatch(/Make the example work again: fix the README where it is wrong/);
  });
});
