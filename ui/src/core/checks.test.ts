import { describe, expect, it } from 'vitest';
import { checkNote, offNote, onForProject, siteScope, type Check, type SiteStanding } from './checks';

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
