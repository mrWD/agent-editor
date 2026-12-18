/**
 * A package in the Preview, a library or a command-line tool: the types the
 * core answers in, and the words for what is said about what the task changed
 * in what the code hands out and about the examples of the README.
 */

/** One difference in what a file hands out to the code that uses it. */
export type SurfaceChange = {
  path: string;
  name: string;
  /** "function", "const", "class", "type", "re-export" and the like. */
  kind: string;
  change: 'removed' | 'changed' | 'moved' | 'added';
  /** What it does to those who use it. */
  level: 'breaking' | 'careful' | 'safe';
  before: string | null;
  after: string | null;
  /** For what moved: the file it is in now. */
  to: string | null;
  /** The line it is on, from 1: where it is now, in `to` for what moved, where it was for what was taken away. */
  line: number | null;
};

/** One block of commands of the README. */
export type Example = {
  id: string;
  /** The heading it stands under. */
  heading: string;
  script: string;
  /** Why it has to be asked for twice, when it does. */
  danger: string | null;
  /** Whether the task wrote or changed it. */
  new: boolean;
  /** The line of the README its block starts on, from 1. */
  line: number | null;
};

/** What the project says it is published as, in the manifest at its top. */
export type Manifest = {
  ecosystem: 'npm' | 'cargo' | 'python' | 'go';
  path: string;
  name: string | null;
  version: string | null;
  /** The line its version is written on. */
  versionLine: number | null;
  /** It says it is not to be published. */
  private: boolean;
};

/** The changelog at the top of the project, with its newest entry. */
export type Changelog = {
  path: string;
  /** The heading of its newest entry, without its `#`. */
  heading: string | null;
  /** The line of that heading; the first line when it has none. */
  line: number;
  /** Whether the task wrote in it. */
  touched: boolean;
};

/** A command that shows what the users of the package get. "pack": what goes into it; "try": it used in a project of its own. */
export type PackageCommand = { id: 'pack' | 'try'; command: string; note: string | null };

export type PackageState = {
  readme: string | null;
  examples: Example[];
  changes: SurfaceChange[];
  /** How many of the files the task touched were read. */
  files: number;
  note: string | null;
  manifest: Manifest | null;
  changelog: Changelog | null;
  commands: PackageCommand[];
};

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const line = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null);
const list = (value: unknown): Record<string, unknown>[] =>
  (Array.isArray(value) ? value : []).filter(
    (one): one is Record<string, unknown> => one !== null && typeof one === 'object',
  );

export function readPackage(raw: unknown): PackageState {
  const data = (raw ?? {}) as Record<string, unknown>;
  const changes = list(data.changes).flatMap((one) => {
    const change = one.change;
    if (!text(one.name) || (change !== 'removed' && change !== 'changed' && change !== 'moved' && change !== 'added')) {
      return [];
    }
    const level = one.level === 'breaking' || one.level === 'careful' ? one.level : 'safe';
    return [
      {
        path: text(one.path),
        name: text(one.name),
        kind: text(one.kind),
        change,
        level,
        before: text(one.before) || null,
        after: text(one.after) || null,
        to: text(one.to) || null,
        line: line(one.line),
      } satisfies SurfaceChange,
    ];
  });
  const examples = list(data.examples).flatMap((one) =>
    text(one.id) && text(one.script)
      ? [
          {
            id: text(one.id),
            heading: text(one.heading),
            script: text(one.script),
            danger: text(one.danger) || null,
            new: one.new === true,
            line: line(one.line),
          } satisfies Example,
        ]
      : [],
  );
  const shown = (data.manifest ?? null) as Record<string, unknown> | null;
  const ecosystem = shown?.ecosystem;
  const manifest: Manifest | null =
    shown && (ecosystem === 'npm' || ecosystem === 'cargo' || ecosystem === 'python' || ecosystem === 'go')
      ? {
          ecosystem,
          path: text(shown.path),
          name: text(shown.name) || null,
          version: text(shown.version) || null,
          versionLine: line(shown.versionLine),
          private: shown.private === true,
        }
      : null;
  const log = (data.changelog ?? null) as Record<string, unknown> | null;
  const changelog: Changelog | null =
    log && text(log.path)
      ? {
          path: text(log.path),
          heading: text(log.heading) || null,
          line: line(log.line) ?? 1,
          touched: log.touched === true,
        }
      : null;
  const commands = list(data.commands).flatMap((one): PackageCommand[] =>
    (one.id === 'pack' || one.id === 'try') && text(one.command)
      ? [{ id: one.id, command: text(one.command), note: text(one.note) || null }]
      : [],
  );
  return {
    readme: text(data.readme) || null,
    examples,
    changes,
    files: typeof data.files === 'number' && data.files > 0 ? Math.floor(data.files) : 0,
    note: text(data.note) || null,
    manifest,
    changelog,
    commands,
  };
}

/** What a package is, in a few words after its name: "1.4.2 · npm package", "Rust crate, not published". */
export function manifestWords(manifest: Manifest): string {
  const kind = { npm: 'npm package', cargo: 'Rust crate', python: 'Python package', go: 'Go module' }[
    manifest.ecosystem
  ];
  return [manifest.version, kind, manifest.private ? 'not to be published' : null].filter(Boolean).join(' · ');
}

/** The name a user calls a thing by in its row: a function with its brackets. */
export function callName(change: Pick<SurfaceChange, 'name' | 'kind'>): string {
  return change.kind === 'function' ? `${change.name}()` : change.name;
}

/** Where a thing is, as a jump: the file and line it is in now. `null` for what was taken away. */
export function whereNow(change: SurfaceChange): { path: string; line: number } | null {
  if (change.change === 'removed') return null;
  return { path: change.change === 'moved' && change.to ? change.to : change.path, line: change.line ?? 1 };
}

/** "1 breaks users · 2 worth a look · 1 new": the differences, counted by what they do. */
export function levelCounts(changes: SurfaceChange[]): { level: SurfaceChange['level']; text: string }[] {
  const count = (level: SurfaceChange['level']) => changes.filter((one) => one.level === level).length;
  const words = (level: SurfaceChange['level'], many: boolean) =>
    level === 'breaking' ? (many ? 'break users' : 'breaks users') : level === 'careful' ? 'worth a look' : 'new';
  return LEVELS.filter((level) => count(level) > 0).map((level) => ({
    level,
    text: `${count(level)} ${words(level, count(level) > 1)}`,
  }));
}

/** How the examples of the README stand, counted: "1 failed · 1 ended well · 1 not run". */
export function exampleCounts(
  examples: Example[],
  runs: Record<string, { running: boolean; exit: number | null; stopped?: boolean } | undefined>,
): { tone: 'bad' | 'good' | 'plain'; text: string }[] {
  let [failed, well, running, none] = [0, 0, 0, 0];
  for (const one of examples) {
    const run = runs[one.id];
    if (run?.running) running += 1;
    else if (run && run.exit !== null && run.exit !== 0) failed += 1;
    else if (run && run.exit === 0) well += 1;
    else none += 1;
  }
  return [
    failed > 0 ? { tone: 'bad' as const, text: `${failed} failed` } : null,
    well > 0 ? { tone: 'good' as const, text: `${well} ended well` } : null,
    running > 0 ? { tone: 'plain' as const, text: `${running} running` } : null,
    none > 0 ? { tone: 'plain' as const, text: `${none} not run` } : null,
  ].filter((one) => one !== null);
}

/**
 * The version that says to the package's users what this task does to them, by the rules of
 * semantic versioning: what is taken away raises the first number (the second, before 1.0), what is
 * changed or added the second, and nothing else the third. `null` for a version that is not three numbers.
 */
export function nextVersion(
  version: string | null,
  changes: SurfaceChange[],
): { next: string; fix: string; words: string } | null {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!parts) return null;
  const [major, minor, patch] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const fix = `${major}.${minor}.${patch + 1}`;
  const breaking = changes.some((one) => one.level === 'breaking');
  const careful = changes.some((one) => one.level === 'careful');
  if (breaking) {
    const next = major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
    return { next, fix, words: `It takes something away from its users, so the next version is ${next}, not ${fix}.` };
  }
  if (changes.length > 0) {
    const next = `${major}.${minor + 1}.0`;
    const words = careful
      ? `It changes what its users get, so the next version is ${next} at least, not ${fix}; if one worth a look breaks them, more.`
      : `It adds to what its users get, so the next version is ${next}, not ${fix}.`;
    return { next, fix, words };
  }
  return { next: fix, fix, words: `Nothing its users get has changed, so the next version is ${fix}.` };
}

/** What the changelog says of this task, in a few words. */
export function changelogWords(changelog: Changelog | null): string {
  if (!changelog) return 'The project has no changelog at its top.';
  if (changelog.touched) {
    return changelog.heading
      ? `This task wrote in ${changelog.path}: its newest entry is "${changelog.heading}".`
      : `This task wrote in ${changelog.path}.`;
  }
  return `${changelog.path} has nothing from this task yet.`;
}

/** What the agent is asked to do before the package goes out: the version raised, the changelog written. */
export function releasePrompt(state: PackageState, next: string | null): string {
  const name = state.manifest?.name ?? 'the package';
  const where = state.manifest ? ` in ${state.manifest.path}` : '';
  const log = state.changelog
    ? `write the entry of this change in ${state.changelog.path}, at its top`
    : 'start a CHANGELOG.md at the top of the project with the entry of this change';
  const raise =
    next && state.manifest?.version
      ? `Raise the version of ${name}${where} from ${state.manifest.version} to ${next}, and `
      : '';
  const first = raise ? `${raise}${log}` : `${log.charAt(0).toUpperCase()}${log.slice(1)}`;
  return [
    `${first}, written for those who use ${name}: what they gain, and what they have to change in their own code.`,
    '',
    surfaceForAgent(state).text,
  ].join('\n');
}

/** What the agent is asked when an example of the README fails: to make it work again. */
export function examplePrompt(
  example: Example,
  readme: string | null,
  run: { exit: number | null; output: string | null },
): string {
  const at = example.line ? ` (line ${example.line})` : '';
  return [
    exampleForAgent(example, readme, run).text.replace(
      'run at the top of the project',
      `run at the top of the project${at}`,
    ),
    '',
    'Make the example work again: fix the README where it is wrong, or the code where the README is right.',
  ].join('\n');
}

/** The three ways a difference bears on those who use the code, in the order they are shown. */
export const LEVELS = ['breaking', 'careful', 'safe'] as const;

export const levelWord: Record<SurfaceChange['level'], string> = {
  breaking: 'Breaks the code that uses it',
  careful: 'Worth a look',
  safe: 'New',
};

/** The differences of each level, for the levels that have any. */
export function byLevel(changes: SurfaceChange[]): { level: SurfaceChange['level']; changes: SurfaceChange[] }[] {
  return LEVELS.map((level) => ({ level, changes: changes.filter((one) => one.level === level) })).filter(
    (group) => group.changes.length > 0,
  );
}

/** What happened to one thing, in a sentence that stands after its name. */
export function changeWords(change: SurfaceChange): string {
  if (change.change === 'removed') {
    return change.kind === 're-export' ? 'is no longer handed on' : 'was taken away';
  }
  if (change.change === 'moved') return `moved to ${change.to ?? 'another file'}`;
  if (change.change === 'changed')
    return change.kind === 'function' ? 'takes or gives something else' : 'is not what it was';
  return change.kind === 're-export' ? 'is handed on now' : 'is new';
}

/** "3 files were read", "1 file was read": how much stands behind the list. */
export function readWords(files: number): string {
  return files === 1 ? '1 file the task touched was read' : `${files} files the task touched were read`;
}

/** What the task changed in what the code hands out, as text for the agent. */
export function surfaceForAgent(state: PackageState): { title: string; text: string } {
  const lines = [
    'What this task changes in what the code hands out to the code that uses it, read from the files before and after. Nothing was compiled.',
  ];
  for (const group of byLevel(state.changes)) {
    lines.push('', `${levelWord[group.level]}:`);
    for (const change of group.changes) {
      lines.push(`- ${change.path}: ${change.kind} ${change.name} ${changeWords(change)}`);
      if (change.change === 'changed') {
        lines.push(`  before: ${change.before ?? ''}`, `  now:    ${change.after ?? ''}`);
      } else if (change.kind !== 're-export' && (change.before ?? change.after)) {
        lines.push(`  ${change.before ?? change.after}`);
      }
    }
  }
  if (state.changes.length === 0) lines.push('', 'Nothing that is handed out differs.');
  const breaking = state.changes.filter((one) => one.level === 'breaking').length;
  if (breaking > 0) {
    lines.push(
      '',
      `${breaking} of these ${breaking === 1 ? 'breaks' : 'break'} the code that uses ${breaking === 1 ? 'it' : 'them'}.`,
    );
  }
  return { title: 'what this task changes in what the code hands out', text: lines.join('\n') };
}

/** How an example ended, with what it printed, as text for the agent. */
export function exampleForAgent(
  example: Example,
  readme: string | null,
  run: { exit: number | null; output: string | null; stopped?: boolean },
): { title: string; text: string } {
  const under = example.heading ? `, under "${example.heading}"` : '';
  const how = run.stopped
    ? 'It was stopped.'
    : run.exit === 0
      ? 'It ended well.'
      : `It ended with code ${run.exit ?? '?'}.`;
  const lines = [
    `An example of ${readme ?? 'the README'}${under}, run at the top of the project as a reader would run it:`,
    '',
    ...example.script.split('\n').map((line) => `$ ${line}`),
    '',
    how,
    run.output ? `It printed:\n${run.output}` : 'It printed nothing.',
  ];
  return { title: `the example ${example.script.split('\n')[0]}`, text: lines.join('\n') };
}
