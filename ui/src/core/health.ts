import type { Finding, Health, HealthSeen, SiteSet } from './store';

/** One project of Health, as the core reads it. */
export type HealthProject = Health['projects'][number];

/** A piece of what a place says: words, or a name from the project's files, shown as code. */
export type Word = string | { code: string };

/**
 * What one place of the table says: one project's answer to one thing the editor looks for.
 *
 * - `ok`: it is in place, by the name it has in the project's files.
 * - `missing`, `serious`: it is not, and there is a finding to fix; `serious` for one about security.
 * - `none`: there is nothing to say yet, or nothing that applies.
 * - `ignored`: it is missing, and the user ignores that; `again` is the finding to show again.
 */
export type Place =
  | { mark: 'ok' | 'none'; words: Word[]; note?: string }
  | { mark: 'missing' | 'serious'; words: Word[]; note?: string; finding: Finding }
  | { mark: 'ignored'; words: Word[]; note?: string; again: string };

/** What a place says about a project whose files say it, when nothing is missing there. */
type Look = (seen: HealthSeen, project: HealthProject) => { mark: 'ok' | 'none'; words: Word[]; note?: string };

/** One thing the editor looks for: a row of the table. */
export type Row = {
  id: string;
  title: string;
  /** The kinds of finding that say it is missing. */
  kinds: string[];
  /** The words of a place where it is missing; the finding's own words when there are none. */
  missing?: (finding: Finding, project: HealthProject) => { words: Word[]; note?: string };
  /** What a place says where it is not missing. Absent for a row drawn by itself (switches, SonarQube, the site). */
  look?: Look;
};

/** A part of the table: what it is about, and its rows. */
export type Section = { id: string; name: string; note: string; rows: Row[] };

const ok = (words: Word[], note?: string) => ({ mark: 'ok' as const, words, note });
const none = (words: Word[], note?: string) => ({ mark: 'none' as const, words, note });
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

const commandRow = (
  id: string,
  title: string,
  kind: string,
  of: (seen: HealthSeen) => HealthSeen['test'],
  missingNote: string,
): Row => ({
  id,
  title,
  kinds: [kind],
  missing: () => ({ words: ['None in its files'], note: missingNote }),
  look: (seen) => {
    const check = of(seen);
    if (check) return ok([{ code: check.command }], `from ${check.from}`);
    if (!seen.code) return none(['Not looked for'], 'no package.json, Cargo.toml, go.mod, pyproject.toml or Makefile');
    return none(['None']);
  },
});

/** Whether the pipeline runs the lint or the tests: the job that does, by its name. */
const pipelineRow = (
  id: string,
  title: string,
  kind: string,
  runs: (seen: HealthSeen) => HealthSeen['runsLint'],
  command: (seen: HealthSeen) => HealthSeen['test'],
  what: string,
  missing: { words: Word[]; note: string },
  runsWords: string,
): Row => ({
  id,
  title,
  kinds: [kind],
  missing: () => missing,
  look: (seen) => {
    const ran = runs(seen);
    // A job by its name, where the editor reads the jobs; else only that the pipeline runs it.
    if (ran) return ok(ran.job ? ['job', { code: ran.job }] : [runsWords]);
    if (seen.pipeline.length === 0) return none(['No pipeline']);
    if (!command(seen)) return none([`After there is a ${what} command`]);
    return none(['None']);
  },
});

/** What the editor looks for, part by part, in the order the table shows it. */
export const SECTIONS: Section[] = [
  {
    id: 'tests',
    name: 'Tests',
    note: 'A task can prove it broke nothing only when the project says how to test it.',
    rows: [
      commandRow(
        'tests',
        'A command runs the tests',
        'no-tests',
        (seen) => seen.test,
        'so no task can prove it broke nothing',
      ),
      commandRow(
        'lint',
        'A command runs lint',
        'no-lint',
        (seen) => seen.lint,
        'mistakes a linter would catch are left for the review',
      ),
      { id: 'checks', title: 'Checked on every task', kinds: [] },
    ],
  },
  {
    id: 'pipeline',
    name: 'Pipeline',
    note: 'What a machine checks on every merge request, before anyone merges.',
    rows: [
      {
        id: 'pipeline',
        title: 'A pipeline checks merge requests',
        kinds: ['no-pipeline'],
        missing: () => ({ words: ['None'], note: 'a merge request is never checked by a machine' }),
        look: (seen) => {
          const [first, ...more] = seen.pipeline;
          if (!first) {
            if (!seen.host) return none(['None'], 'and no remote on GitHub or GitLab to run one');
            return none(['None']);
          }
          const counted = seen.pipeline.every((file) => file.jobs !== null);
          const jobs = seen.pipeline.reduce((sum, file) => sum + (file.jobs ?? 0), 0);
          const includes = seen.pipeline.some((file) => file.includes);
          const jobsSaid = counted
            ? `${plural(jobs, 'job')}${includes ? ', and the ones it includes' : ''}`
            : includes
              ? 'and the jobs it includes'
              : '';
          const notes = [more.length > 0 ? `and ${plural(more.length, 'more file')}` : '', jobsSaid].filter(Boolean);
          return ok([{ code: first.file }], notes.join(' · ') || undefined);
        },
      },
      pipelineRow(
        'pipeline-lint',
        'It runs lint',
        'pipeline-no-lint',
        (seen) => seen.runsLint,
        (seen) => seen.lint,
        'lint',
        { words: ['Never runs it'], note: 'lint mistakes reach the review' },
        'Runs it',
      ),
      pipelineRow(
        'pipeline-tests',
        'It runs the tests',
        'pipeline-no-tests',
        (seen) => seen.runsTests,
        (seen) => seen.test,
        'test',
        { words: ['Never runs them'], note: 'a broken test is found after the merge' },
        'Runs them',
      ),
    ],
  },
  {
    id: 'secrets',
    name: 'Secrets',
    note: 'What is in git can be read by everyone with the repository, for good.',
    rows: [
      {
        id: 'secrets',
        title: 'No secrets in tracked files',
        kinds: ['secrets'],
        missing: (finding, project) => {
          const files = project.seen?.secrets ?? [];
          if (files.length === 0) return { words: [finding.title] };
          return {
            words: ['In git:', { code: files.join(', ') }],
            note: files.length === 1 ? 'it may hold secrets' : 'they may hold secrets',
          };
        },
        look: (seen) =>
          seen.git ? ok(['None found'], 'looked for .env files and keys by name') : none(['Not in git']),
      },
      {
        id: 'gitignore',
        title: 'A .gitignore keeps local files out',
        kinds: ['no-gitignore'],
        missing: () => ({ words: ['None'], note: 'build output and local settings can end up in commits' }),
        look: (seen) => (seen.gitignore ? ok([{ code: '.gitignore' }]) : none(['Not in git'])),
      },
    ],
  },
  {
    id: 'dependencies',
    name: 'Dependencies',
    note: 'The same versions on every machine, and known holes found early.',
    rows: [
      {
        id: 'lock',
        title: 'Dependencies are locked',
        kinds: ['no-lockfile'],
        missing: () => ({ words: ['No lock file'], note: 'two installs can bring other versions' }),
        look: (seen) =>
          seen.lock ? ok([{ code: seen.lock }]) : none(['None'], 'only a package.json with dependencies needs one'),
      },
      {
        id: 'audit',
        title: 'Known vulnerabilities',
        kinds: ['audit'],
        missing: (finding, project) => {
          const audit = project.audit;
          if (audit?.state !== 'read') return { words: [finding.title] };
          const bad = [
            audit.critical > 0 ? `${audit.critical} critical` : '',
            audit.high > 0 ? `${audit.high} high` : '',
          ].filter(Boolean);
          return {
            words: [`In ${plural(audit.total, 'dependency', 'dependencies')}`],
            note: bad.join(' and ') || undefined,
          };
        },
        look: (seen, project) => {
          const audit = project.audit;
          if (audit?.state === 'read') return ok(['None known']);
          if (!seen.auditable) return none(['No package-lock.json to audit']);
          if (audit?.state === 'noAnswer') return none(['npm gave no answer']);
          return none(['Not asked yet']);
        },
      },
    ],
  },
  {
    id: 'quality',
    name: 'Code quality',
    note: 'What SonarQube or SonarCloud finds in the code. Check now reads it, with the audit.',
    rows: [
      {
        id: 'sonar',
        title: 'SonarQube',
        kinds: ['sonar-unread', 'sonar-gate', 'sonar-findings', 'sonar-hotspots'],
      },
    ],
  },
  {
    id: 'site',
    name: 'Site',
    note: "Pages the editor opens on the task's own service and holds to these numbers.",
    rows: [{ id: 'site', title: 'Pages checked on each task', kinds: [] }],
  },
];

/** The part of the table for what agents noticed while they worked, one row for each thing. */
export const NOTICED: Omit<Section, 'rows'> = {
  id: 'noticed',
  name: 'Noticed by agents',
  note: 'What an agent saw while it worked on another task, and reported through the editor.',
};

/** The findings of a project, or of every project, of the given kinds. */
export function findingsOf(findings: Finding[], kinds: string[], projectId?: string): Finding[] {
  return findings.filter((one) => kinds.includes(one.kind) && (projectId === undefined || one.projectId === projectId));
}

/** Every kind of finding a section shows. */
export const kindsOf = (section: Section): string[] => section.rows.flatMap((row) => row.kinds);

/** What a project's place in a row says. */
export function placeOf(row: Row, project: HealthProject, findings: Finding[]): Place {
  const [finding] = findingsOf(findings, row.kinds, project.projectId);
  if (finding) {
    const said = row.missing?.(finding, project) ?? { words: [finding.title], note: finding.detail };
    return { mark: finding.category === 'Security' ? 'serious' : 'missing', ...said, finding };
  }
  const ignored = project.ignored?.find((kind) => row.kinds.includes(kind));
  // The finding's id is the project's and its kind: what "Show again" brings back.
  if (ignored) return { mark: 'ignored', words: ['Ignored'], again: `${project.projectId}:${ignored}` };
  if (!project.seen || !row.look) return none(['Not read yet']);
  return row.look(project.seen, project);
}

const COUNTS = [
  'No',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
];
/** A small number as a word: "Four", or "four" inside a sentence. */
export function countWord(count: number, inside = false): string {
  const word = COUNTS[count] ?? String(count);
  return inside ? word.toLowerCase() : word;
}

/**
 * What the line under the title says: how many things are missing, and in which projects.
 * "Four things are missing, two in each project."
 */
export function missingSummary(findings: Finding[], projects: { id: string; name: string }[]): string {
  const total = findings.length;
  if (total === 0) return 'Nothing is missing that the editor can see.';
  const head = `${countWord(total)} ${total === 1 ? 'thing is' : 'things are'} missing`;
  const counts = projects
    .map((project) => ({ name: project.name, count: findings.filter((one) => one.projectId === project.id).length }))
    .filter((one) => one.count > 0);
  if (projects.length < 2 || counts.length === 0) return `${head}.`;
  if (counts.length === projects.length && counts.every((one) => one.count === counts[0].count)) {
    return `${head}, ${countWord(counts[0].count, true)} in each project.`;
  }
  if (counts.length === 1) return `${head}, ${total === 1 ? '' : 'all '}in ${counts[0].name}.`;
  if (counts.length > 3) return `${head}.`;
  const each = counts.map((one) => `${countWord(one.count, true)} in ${one.name}`);
  return `${head}, ${each.slice(0, -1).join(', ')} and ${each[each.length - 1]}.`;
}

/** "2 to fix", or "Nothing to fix". */
export const toFixLabel = (count: number) => (count === 0 ? 'Nothing to fix' : `${count} to fix`);

/** What the set of checks of a project's site comes to, in a few words: its pages, what it asks, how strictly. */
export function siteSummary(set: SiteSet, lines: number): { words: string; note: string } | null {
  if (lines === 0) return null;
  const kinds = [
    set.seo ? 'SEO' : '',
    set.nojs ? 'without JavaScript' : '',
    set.indexing ? 'indexing' : '',
    set.geo ? 'AI search' : '',
    set.vitals ? 'speed' : '',
  ].filter(Boolean);
  const words = [
    set.routes.length > 0 ? plural(set.routes.length, 'page') : '',
    kinds.join(', '),
    set.vitals && set.lcp !== null ? `LCP within ${set.lcp / 1000} s` : '',
    set.vitals && set.cls !== null ? `CLS at most ${set.cls}` : '',
  ].filter(Boolean);
  return {
    words: words.join(' · '),
    note: `${plural(lines, 'line')}, for ${set.everyTask ? 'every task' : 'a task that changes the frontend'}`,
  };
}
