import { describe, expect, it } from 'vitest';
import {
  findingsOf,
  kindsOf,
  missingSummary,
  placeOf,
  SECTIONS,
  siteSummary,
  toFixLabel,
  type HealthProject,
  type Row,
} from './health';
import type { Finding, HealthSeen, SiteSet } from './store';

const SEEN: HealthSeen = {
  code: true,
  test: { command: 'npm run test', from: 'package.json' },
  lint: null,
  host: 'group/frontend',
  pipeline: [{ file: '.gitlab-ci.yml', jobs: 3, includes: true }],
  runsLint: null,
  runsTests: { job: 'unit' },
  git: true,
  secrets: [],
  gitignore: true,
  lock: null,
  wantsLock: false,
  auditable: false,
};

const SET: SiteSet = {
  routes: ['/', '/login', '/settings'],
  seo: false,
  nojs: false,
  indexing: false,
  geo: false,
  vitals: true,
  share: null,
  percent: 10,
  cls: 0.1,
  lcp: 2500,
  profiles: ['mobile'],
  crawlers: [],
  everyTask: false,
  frontend: [],
};

const project = (more: Partial<HealthProject> = {}): HealthProject => ({
  projectId: 'p1',
  checks: [],
  site: SET,
  seen: SEEN,
  audit: { state: 'notAsked' },
  ignored: [],
  ...more,
});

const finding = (kind: string, more: Partial<Finding> = {}): Finding => ({
  id: `p1:${kind}`,
  kind,
  projectId: 'p1',
  category: 'Tests',
  title: 'There is no lint command',
  detail: 'Mistakes a linter would catch are left for the review.',
  fix: 'Set up the linter.',
  ...more,
});

const row = (id: string): Row => SECTIONS.flatMap((section) => section.rows).find((one) => one.id === id)!;

describe('a place of Health: one project against one thing the editor looks for', () => {
  it('names what is in place by the name it has in the files', () => {
    expect(placeOf(row('tests'), project(), [])).toEqual({
      mark: 'ok',
      words: [{ code: 'npm run test' }],
      note: 'from package.json',
    });
    expect(placeOf(row('pipeline'), project(), [])).toEqual({
      mark: 'ok',
      words: [{ code: '.gitlab-ci.yml' }],
      note: '3 jobs, and the ones it includes',
    });
    expect(placeOf(row('pipeline-tests'), project(), [])).toMatchObject({
      mark: 'ok',
      words: ['job', { code: 'unit' }],
    });
  });

  it('says what is missing with the finding to fix, and serious when it is about security', () => {
    const lint = finding('no-lint');
    expect(placeOf(row('lint'), project(), [lint])).toEqual({
      mark: 'missing',
      words: ['None in its files'],
      note: 'mistakes a linter would catch are left for the review',
      finding: lint,
    });
    const secrets = finding('secrets', { category: 'Security' });
    const leaking = project({ seen: { ...SEEN, secrets: ['.env', 'id_rsa'] } });
    expect(placeOf(row('secrets'), leaking, [secrets])).toMatchObject({
      mark: 'serious',
      words: ['In git:', { code: '.env, id_rsa' }],
      note: 'they may hold secrets',
    });
    // A finding of another project is not this one's.
    expect(placeOf(row('lint'), project(), [{ ...lint, projectId: 'p2' }]).mark).toBe('none');
  });

  it('says what waits for something else, and what the user ignores', () => {
    expect(placeOf(row('pipeline-lint'), project(), [])).toEqual({
      mark: 'none',
      words: ['After there is a lint command'],
      note: undefined,
    });
    expect(placeOf(row('lint'), project({ ignored: ['no-lint'] }), [])).toEqual({
      mark: 'ignored',
      words: ['Ignored'],
      again: 'p1:no-lint',
    });
    expect(placeOf(row('tests'), project({ seen: { ...SEEN, test: null, code: false } }), []).words).toEqual([
      'Not looked for',
    ]);
    // What an older core read has nothing to say of the files.
    expect(placeOf(row('tests'), project({ seen: undefined }), []).words).toEqual(['Not read yet']);
  });

  it('tells the audit apart: not asked, nothing to audit, no answer, none known, found', () => {
    const audit = row('audit');
    expect(placeOf(audit, project({ seen: { ...SEEN, auditable: true } }), []).words).toEqual(['Not asked yet']);
    expect(placeOf(audit, project(), []).words).toEqual(['No package-lock.json to audit']);
    const asked = project({ seen: { ...SEEN, auditable: true }, audit: { state: 'noAnswer' } });
    expect(placeOf(audit, asked, []).words).toEqual(['npm gave no answer']);
    const read = project({ audit: { state: 'read', total: 0, high: 0, critical: 0 } });
    expect(placeOf(audit, read, [])).toMatchObject({ mark: 'ok', words: ['None known'] });
    const found = project({ audit: { state: 'read', total: 4, high: 2, critical: 1 } });
    expect(placeOf(audit, found, [finding('audit', { category: 'Security' })])).toMatchObject({
      mark: 'serious',
      words: ['In 4 dependencies'],
      note: '1 critical and 2 high',
    });
  });

  it("gives a finding with no words of the row's own its title and detail", () => {
    const gate = finding('sonar-gate', { category: 'Quality', title: 'The quality gate of SonarQube fails' });
    expect(placeOf(row('sonar'), project(), [gate])).toMatchObject({
      mark: 'missing',
      words: ['The quality gate of SonarQube fails'],
      note: gate.detail,
    });
  });
});

describe('the counts of Health', () => {
  const projects = [
    { id: 'p1', name: 'frontend' },
    { id: 'p2', name: 'backend' },
  ];
  const of = (projectId: string, kind = 'no-lint') => finding(kind, { id: `${projectId}:${kind}`, projectId });

  it('says how many things are missing, and where', () => {
    expect(missingSummary([], projects)).toBe('Nothing is missing that the editor can see.');
    expect(missingSummary([of('p1'), of('p1', 'no-tests'), of('p2'), of('p2', 'no-tests')], projects)).toBe(
      'Four things are missing, two in each project.',
    );
    expect(missingSummary([of('p1'), of('p1', 'no-tests'), of('p2')], projects)).toBe(
      'Three things are missing, two in frontend and one in backend.',
    );
    expect(missingSummary([of('p2'), of('p2', 'no-tests')], projects)).toBe('Two things are missing, all in backend.');
    expect(missingSummary([of('p2')], projects)).toBe('One thing is missing, in backend.');
    expect(missingSummary([of('p1')], projects.slice(0, 1))).toBe('One thing is missing.');
  });

  it('counts what there is to fix by part and by project', () => {
    const findings = [of('p1'), of('p2', 'no-pipeline'), of('p2', 'pipeline-no-tests')];
    const pipeline = SECTIONS.find((section) => section.id === 'pipeline')!;
    expect(findingsOf(findings, kindsOf(pipeline))).toHaveLength(2);
    expect(findingsOf(findings, kindsOf(pipeline), 'p1')).toHaveLength(0);
    expect([toFixLabel(0), toFixLabel(2)]).toEqual(['Nothing to fix', '2 to fix']);
  });
});

describe('the set of checks of a site, in a few words', () => {
  it('says its pages and how strictly, and for which tasks', () => {
    expect(siteSummary(SET, 3)).toEqual({
      words: '3 pages · speed · LCP within 2.5 s · CLS at most 0.1',
      note: '3 lines, for a task that changes the frontend',
    });
    expect(siteSummary({ ...SET, vitals: false, seo: true, routes: ['/'], everyTask: true }, 1)).toEqual({
      words: '1 page · SEO',
      note: '1 line, for every task',
    });
    expect(siteSummary(SET, 0)).toBeNull();
  });
});
