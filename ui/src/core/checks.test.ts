import { describe, expect, it } from 'vitest';
import {
  checkNote,
  foundIn,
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
