import { describe, expect, it } from 'vitest';
import {
  changedWords,
  checkNote,
  foundIn,
  headNote,
  lastRunAt,
  offNote,
  onForProject,
  siteScope,
  standings,
  standingWords,
  type Check,
  type Checks,
  type SiteStanding,
} from './checks';

const check = (change: Partial<Check>): Check => ({
  id: 'site-seo-1',
  title: 'SEO of "/pricing"',
  command: 'seo "/pricing": no new errors',
  kind: 'seo',
  from: "the project's set",
  on: false,
  state: 'none',
  ...change,
});
const site = (change: Partial<SiteStanding>): SiteStanding => ({
  own: false,
  everyTask: false,
  applies: false,
  files: [],
  here: null,
  project: true,
  ...change,
});

describe('a line about the site in the list of checks', () => {
  it('says why it is off: for the task, for want of a change to the frontend, or for the project', () => {
    expect(checkNote(check({ site: site({}) }))).toBe('off: this task changes no file of the frontend');
    expect(offNote(check({ site: site({ here: false, applies: true }) }))).toBe('off for this task');
    expect(offNote(check({ site: site({ applies: true, files: ['src/App.tsx'], project: false }) }))).toBe(
      'off for this project',
    );
    // Off for the project is said before what the task changed: turning it on there is what would bring it back.
    expect(offNote(check({ site: site({ project: false }) }))).toBe('off for this project');
    expect(onForProject(check({ on: false, site: site({}) }))).toBe(true);
    expect(onForProject(check({ on: false, kind: 'lint' }))).toBe(false);
    // A command of the project is the project's to turn off, as it always was.
    expect(checkNote(check({ kind: 'lint', site: undefined }))).toBe('off for this project');
    expect(checkNote(check({ on: true, site: site({ applies: true }) }))).toBe('not run yet');
  });

  it('holds or does not hold, where a command passes or fails with a code', () => {
    const on = { on: true, site: site({ applies: true }) };
    expect(checkNote(check({ ...on, state: 'passed', ms: 1240 }))).toBe('holds, looked in 1.2 s');
    expect(checkNote(check({ ...on, state: 'failed', exitCode: 1 }))).toBe('does not hold');
    expect(checkNote(check({ ...on, state: 'passed', stale: true }))).toBe('held before the last change');
    expect(checkNote(check({ ...on, state: 'failed', stale: true }))).toBe('did not hold before the last change');
    expect(checkNote(check({ ...on, state: 'running' }))).toBe('running');
    expect(checkNote(check({ on: true, kind: 'lint', state: 'failed', exitCode: 2 }))).toBe('failed with code 2');
  });

  it('says who gets it', () => {
    expect(siteScope(check({ kind: 'lint' }))).toBeNull();
    expect(siteScope(check({ site: site({ own: true, everyTask: true, applies: true }) }))).toBe(
      'This task brought the line with it, in its first message. It is checked in this task only.',
    );
    expect(siteScope(check({ site: site({ everyTask: true, applies: true }) }))).toBe(
      'Every task of this project gets this line.',
    );
    expect(siteScope(check({ site: site({}) }))).toBe(
      'A task of this project gets this line when it changes the frontend. This task has changed no file a page is made of.',
    );
    expect(siteScope(check({ site: site({ applies: true, files: ['src/App.tsx', 'public/robots.txt'] }) }))).toBe(
      'A task of this project gets this line when it changes the frontend. This task changed src/App.tsx, public/robots.txt.',
    );
    expect(siteScope(check({ site: site({ applies: true, files: null }) }))).toContain('cannot be told without git');
    // Kept true from a task that changed nothing of the frontend, a line is on there because somebody said so.
    expect(siteScope(check({ on: true, site: site({ here: true }) }))).toBe(
      'A task of this project gets this line when it changes the frontend. This task has changed no file a page is made of. It was turned on for this task.',
    );
  });
});

describe('how "Done when" stands, at the top of the Checks view', () => {
  const lint = check({
    id: 'lint',
    title: 'Lint is clean',
    kind: 'lint',
    from: 'package.json',
    on: true,
    site: undefined,
  });
  const known = (checks: Check[], change: Partial<Checks> = {}): Checks => ({
    checks,
    lines: [
      { id: 'a', text: 'An admin sees it saved', done: false, from: 'issue' },
      { id: 'b', text: 'It is in the docs', done: true, from: 'you' },
    ],
    done: 2,
    total: 6,
    failed: 2,
    running: 0,
    ...change,
  });
  const all = known([
    { ...lint, state: 'passed', at: 10 },
    { ...lint, id: 'types', title: 'Types are right', state: 'failed', at: 30 },
    { ...lint, id: 'test', title: 'Unit tests pass', state: 'failed', at: 20 },
    // An old verdict says nothing about the files now; a check that is off does not count.
    { ...lint, id: 'e2e', title: 'End-to-end tests pass', state: 'failed', stale: true },
    { ...lint, id: 'fmt', title: 'The code is formatted', on: false, state: 'none' },
  ]);

  it('says how many lines are done, which failed and what else waits', () => {
    expect(standingWords(all)).toEqual({
      done: '2 of 6 done',
      failed: '2 failed: Types are right, Unit tests pass',
      rest: '1 waits for your OK · 1 from before the last change',
    });
    expect(standingWords(known([{ ...lint, state: 'running' }], { lines: [] }))).toEqual({
      done: '2 of 6 done',
      failed: null,
      rest: '1 running',
    });
  });

  it('draws each line that counts as it stands, the checks first', () => {
    expect(standings(all)).toEqual(['done', 'bad', 'bad', 'open', 'you', 'done']);
  });

  it('knows when the newest run started and where the checks were found', () => {
    expect(lastRunAt(all)).toBe(30);
    expect(lastRunAt(known([lint]))).toBeNull();
    expect(foundIn([lint, { ...lint, from: 'Cargo.toml' }, lint])).toBe('package.json, Cargo.toml');
  });
});

describe('a run of tests, as its runner counted it', () => {
  const tests = (change: Partial<Check>): Check =>
    check({
      id: 'test',
      title: 'Unit tests pass',
      kind: 'test',
      from: 'package.json',
      on: true,
      ms: 38_210,
      ...change,
    });

  it('says how many failed of how many ran, in the list and at the head of its page', () => {
    const failed = tests({ state: 'failed', exitCode: 1, tests: { failed: 2, passed: 146, skipped: 0, errors: 0 } });
    expect(checkNote(failed)).toBe('2 of 148 failed · 38.2 s');
    expect(headNote(failed)).toBe('failed · 2 of 148');
    // What was skipped did not run, and pytest's errors are not tests that failed: both are said apart.
    const apart = tests({ state: 'failed', exitCode: 1, tests: { failed: 2, passed: 140, skipped: 6, errors: 1 } });
    // The row stays short; the head of the page says what else the runner counted.
    expect(checkNote(apart)).toBe('2 of 142 failed · 38.2 s');
    expect(headNote(apart)).toBe('failed · 2 of 142 · 6 skipped · 1 error');
    const passed = tests({ state: 'passed', tests: { failed: 0, passed: 148, skipped: 2, errors: 0 } });
    expect(checkNote(passed)).toBe('148 passed in 38.2 s');
    expect(headNote(passed)).toBe('148 passed in 38.2 s · 2 skipped');
  });

  it('says what the run failed by when no test failed', () => {
    const counts = { failed: 0, passed: 148, skipped: 0, errors: 0 };
    expect(checkNote(tests({ state: 'failed', exitCode: 1, tests: counts }))).toBe('failed with code 1 · 148 passed');
    expect(checkNote(tests({ state: 'failed', exitCode: 5, tests: { ...counts, passed: 0 } }))).toBe(
      'failed with code 5 · no test ran',
    );
  });

  it('counts nothing that the runner did not sum up, and nothing of a run from before the last change', () => {
    expect(checkNote(tests({ state: 'failed', exitCode: 1 }))).toBe('failed with code 1');
    expect(headNote(tests({ state: 'failed', exitCode: 1 }))).toBe('failed with code 1');
    const old = tests({ state: 'failed', stale: true, tests: { failed: 2, passed: 146, skipped: 0, errors: 0 } });
    expect(checkNote(old)).toBe('failed before the last change');
    expect(headNote(old)).toBe('failed before the last change');
  });

  it('says what the task did to a file a test covers: new, or the lines git counts', () => {
    expect(changedWords({ new: true, added: null, removed: null })).toBe('new');
    expect(changedWords({ new: false, added: 9, removed: 1 })).toBe('+9 −1');
    expect(changedWords({ new: false, added: 22, removed: 0 })).toBe('+22');
    expect(changedWords({ new: false, added: 0, removed: 3 })).toBe('−3');
    // Without git the lines are not counted; a file whose mode alone changed has none.
    expect(changedWords({ new: false, added: null, removed: null })).toBe('changed');
    expect(changedWords({ new: false, added: 0, removed: 0 })).toBe('changed');
  });
});
