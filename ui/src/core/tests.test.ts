import { describe, expect, it } from 'vitest';
import {
  failingIn,
  failingWords,
  fixTestsPrompt,
  markLabel,
  mayHoldTests,
  problemOf,
  runNote,
  separatorOf,
  standing,
  tally,
  testsDetails,
  testsHeadline,
  type FoundTest,
  type TestRun,
  type Tests,
  type Verdict,
} from './tests';

const FILE = 'tests/test_demo.py';

const verdict = (name: string, state: Verdict['state'], more: Partial<Verdict> = {}): Verdict => ({
  path: FILE,
  name,
  title: name.slice(name.lastIndexOf('::') + 1).replace(/^:/, ''),
  runner: 'pytest',
  state,
  stale: false,
  message: '',
  detail: '',
  line: 1,
  failedAt: null,
  testLine: 1,
  ms: 1,
  at: 1,
  ...more,
});

const found = (name: string, group = false): FoundTest => ({
  name,
  title: name.slice(name.lastIndexOf('::') + 1).replace(/^:/, ''),
  line: 1,
  endLine: 2,
  group,
  depth: 0,
});

const run = (more: Partial<TestRun>): TestRun => ({
  state: 'running',
  at: 1,
  all: false,
  wanted: [],
  commands: [],
  exitCode: null,
  ms: null,
  problem: null,
  tail: '',
  ...more,
});

const tests = (list: Verdict[], last: TestRun | null = null): Tests => ({
  tests: list,
  failed: list.filter((one) => one.state === 'failed').length,
  run: last,
  runners: ['pytest'],
});

describe('how a test of a file stands', () => {
  it('a test that was never run offers to be run', () => {
    const stands = standing(tests([]), FILE, found('test_demo'), '::');
    expect(stands).toEqual({ state: 'none', stale: false, message: '' });
    expect(markLabel('test_demo', stands)).toBe('Run test_demo');
    expect(standing(undefined, FILE, found('test_demo'), '::').state).toBe('none');
  });

  it('a test stands as it last went, with what went wrong', () => {
    const known = tests([
      verdict('test_demo', 'passed'),
      verdict('test_fails', 'failed', { message: 'assert 3 == 4' }),
      verdict('test_later', 'skipped'),
      verdict('test_demo', 'failed', { path: 'tests/test_other.py' }),
    ]);
    expect(standing(known, FILE, found('test_demo'), '::').state).toBe('passed');
    const failed = standing(known, FILE, found('test_fails'), '::');
    expect(failed).toEqual({ state: 'failed', stale: false, message: 'assert 3 == 4' });
    expect(markLabel('test_fails', failed)).toBe('test_fails failed: run it again');
    expect(markLabel('test_demo', standing(known, FILE, found('test_demo'), '::'))).toBe(
      'test_demo passed: run it again',
    );
    expect(markLabel('test_later', standing(known, FILE, found('test_later'), '::'))).toBe(
      'test_later was skipped: run it again',
    );
  });

  it('a verdict from before the last change says so', () => {
    const known = tests([verdict('test_fails', 'failed', { stale: true })]);
    const stands = standing(known, FILE, found('test_fails'), '::');
    expect(stands.stale).toBe(true);
    expect(markLabel('test_fails', stands)).toBe('test_fails failed before the last change: run it again');
  });

  it('a group stands as the worst of what is in it, and only of that', () => {
    const known = tests([
      verdict('TestGroup::test_a', 'passed'),
      verdict('TestGroup::TestInner::test_b', 'failed', { message: 'no' }),
      verdict('TestGroupOther::test_c', 'skipped'),
    ]);
    expect(standing(known, FILE, found('TestGroup', true), '::')).toEqual({
      state: 'failed',
      stale: false,
      message: '',
    });
    expect(standing(known, FILE, found('TestGroupOther', true), '::').state).toBe('skipped');
    expect(standing(known, FILE, found('TestNone', true), '::').state).toBe('none');
  });

  it('what the run under way asked for is running: a test, its group, the file, or everything', () => {
    const one = tests(
      [verdict('TestGroup::test_a', 'failed')],
      run({ wanted: [{ path: FILE, name: 'TestGroup::test_a', group: false }] }),
    );
    expect(standing(one, FILE, found('TestGroup::test_a'), '::').state).toBe('running');
    expect(standing(one, FILE, found('TestGroup', true), '::').state).toBe('running');
    expect(standing(one, FILE, found('TestGroup::test_b'), '::').state).toBe('none');
    expect(markLabel('test_a', standing(one, FILE, found('TestGroup::test_a'), '::'))).toBe('test_a is running');

    const group = tests([], run({ wanted: [{ path: FILE, name: 'TestGroup', group: true }] }));
    expect(standing(group, FILE, found('TestGroup::test_b'), '::').state).toBe('running');
    expect(standing(group, FILE, found('test_demo'), '::').state).toBe('none');

    const file = tests([], run({ wanted: [{ path: FILE, name: null, group: false }] }));
    expect(standing(file, FILE, found('test_demo'), '::').state).toBe('running');
    expect(standing(file, 'tests/test_other.py', found('test_demo'), '::').state).toBe('none');

    expect(standing(tests([], run({ all: true })), 'any/test_x.py', found('test_x'), '::').state).toBe('running');
    // A run that ended leaves the tests as they went.
    const ended = tests([verdict('test_demo', 'passed')], run({ state: 'ended', all: true }));
    expect(standing(ended, FILE, found('test_demo'), '::').state).toBe('passed');
  });
});

describe('where failing tests show', () => {
  it('a file with a failing test is marked, and every folder above it', () => {
    const failing = failingIn([
      verdict('test_a', 'failed', { path: 'app/tests/unit/test_a.py' }),
      verdict('test_b', 'passed', { path: 'app/tests/test_b.py' }),
      verdict('test_c', 'failed', { path: 'test_c.py', stale: true }),
    ]);
    expect([...failing.files]).toEqual([
      ['app/tests/unit/test_a.py', 'failed'],
      ['test_c.py', 'stale'],
    ]);
    expect([...failing.folders]).toEqual([
      ['app', 'failed'],
      ['app/tests', 'failed'],
      ['app/tests/unit', 'failed'],
    ]);
  });

  it('a failure that stands goes before one from before the last change', () => {
    const failing = failingIn([
      verdict('test_a', 'failed', { path: 'tests/test_a.py', stale: true }),
      verdict('test_b', 'failed', { path: 'tests/test_a.py' }),
      verdict('test_c', 'failed', { path: 'tests/test_c.py', stale: true }),
    ]);
    expect(failing.files.get('tests/test_a.py')).toBe('failed');
    expect(failing.folders.get('tests')).toBe('failed');
    expect(failingWords('failed', false)).toBe('A test in this file is failing');
    expect(failingWords('stale', true)).toBe('A test in this folder failed before the last change');
  });

  it('a failed test is a problem at the line it failed at, named after its runner', () => {
    const test = verdict('TestGroup::test_a', 'failed', { message: 'assert 3 == 4', line: 14 });
    expect(problemOf(test)).toEqual({
      path: FILE,
      line: 14,
      severity: 'error',
      message: 'TestGroup::test_a: assert 3 == 4',
      from: 'pytest',
    });
    expect(problemOf({ ...test, name: '', message: '', stale: true }).message).toBe(
      'The file did not load: the test failed (before the last change)',
    );
  });
});

describe('what is said of the tests', () => {
  it('which files may hold tests is told by their names', () => {
    for (const path of ['tests/test_demo.py', 'a_test.py', 'src/sum.test.ts', 'a.spec.jsx', 'src/__tests__/a.js'])
      expect(mayHoldTests(path), path).toBe(true);
    for (const path of ['pkg/sum_test.go', 'src/lib.rs']) expect(mayHoldTests(path), path).toBe(true);
    for (const path of ['app/main.py', 'tests/conftest.py', 'src/sum.ts', 'pkg/sum.go', 'README.md'])
      expect(mayHoldTests(path), path).toBe(false);
  });

  it('each language joins a group and its test in its own way', () => {
    expect(separatorOf('tests/test_demo.py')).toBe('::');
    expect(separatorOf('src/lib.rs')).toBe('::');
    expect(separatorOf('src/sum.test.tsx')).toBe(' > ');
    expect(separatorOf('pkg/sum_test.go')).toBe('/');
  });

  it('the tests are counted by how they went', () => {
    expect(tally([verdict('a', 'passed'), verdict('b', 'failed'), verdict('c', 'passed')])).toBe('1 failed, 2 passed');
    expect(tally([verdict('a', 'skipped')])).toBe('1 skipped');
    expect(tally([])).toBe('');
  });

  it('the run says whether it is under way, ended or was stopped', () => {
    expect(runNote(null)).toBe('');
    expect(runNote(run({}))).toBe('Running');
    expect(runNote(run({ state: 'stopped' }))).toBe('The last run was stopped');
    expect(runNote(run({ state: 'ended', ms: 1240 }))).toBe('The last run took 1.2 s');
  });
});

describe('the head of the Tests tab', () => {
  it('says how many of the tests failed, or that all passed', () => {
    const failed = tests([verdict('a', 'failed'), verdict('b', 'passed'), verdict('c', 'passed')]);
    expect(testsHeadline(failed)).toEqual({ sign: 'failed', words: '1 of 3 failed' });
    expect(testsHeadline(tests([verdict('a', 'passed'), verdict('b', 'passed')]))).toEqual({
      sign: 'passed',
      words: 'All 2 passed',
    });
    expect(testsHeadline(tests([verdict('a', 'passed')])).words).toBe('1 passed');
    expect(testsHeadline(tests([verdict('a', 'passed'), verdict('b', 'skipped')])).words).toBe('1 passed, 1 skipped');
  });

  it('says a run is under way, or was stopped, and nothing before the first run', () => {
    expect(testsHeadline(tests([verdict('a', 'failed')], run({})))).toEqual({ sign: 'running', words: 'Running' });
    expect(testsHeadline(tests([], run({ state: 'stopped' }))).words).toBe('The last run was stopped');
    expect(testsHeadline(tests([]))).toEqual({ sign: null, words: '' });
    expect(testsHeadline(undefined)).toEqual({ sign: null, words: '' });
  });

  it('names the runners, what did not fail, and when the last run ended and how long it took', () => {
    const known = tests(
      [verdict('a', 'failed'), verdict('b', 'passed'), verdict('c', 'passed', { runner: 'vitest' })],
      run({ state: 'ended', ms: 3_800 }),
    );
    expect(testsDetails(known, '3 min ago')).toBe('pytest and vitest · 2 passed · ran 3 min ago in 3.8 s');
    expect(testsDetails(tests([verdict('b', 'passed')], run({ state: 'ended', ms: 400 })), null)).toBe(
      'pytest · ran just now in 400 ms',
    );
    expect(testsDetails(tests([verdict('b', 'passed')], run({ state: 'stopped' })), null)).toBe(
      'pytest · the last run was stopped',
    );
  });
});

describe('the message that asks the agent to fix the failed tests', () => {
  it('names each test, where it failed and what it said, with the end of what the runner printed', () => {
    const said = fixTestsPrompt([
      verdict('test_fails', 'failed', { line: 10, message: 'assert 3 == 4', detail: 'E   assert 3 == 4\nE   +3\n' }),
      verdict('', 'failed', { path: 'tests/test_other.py', line: 1, stale: true }),
    ]);
    expect(said).toBe(
      [
        'These tests fail:',
        '',
        `- test_fails in ${FILE}:10 (pytest): assert 3 == 4`,
        '- The file did not load in tests/test_other.py:1 (pytest): it failed (before the last change)',
        '',
        'What pytest printed about test_fails:',
        '',
        '```',
        'E   assert 3 == 4',
        'E   +3',
        '```',
        '',
        'Find why and fix it, then run the tests again and say what you changed.',
      ].join('\n'),
    );
  });

  it('counts the ones past the tenth instead of naming them', () => {
    const many = Array.from({ length: 12 }, (_, index) => verdict(`test_${index}`, 'failed'));
    const said = fixTestsPrompt(many);
    expect(said).toContain('- test_9 in');
    expect(said).not.toContain('test_10');
    expect(said).toContain('- and 2 more');
    expect(fixTestsPrompt([verdict('one', 'failed')])).toMatch(/^This test fails:/);
  });
});
