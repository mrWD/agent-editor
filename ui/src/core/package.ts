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
};

export type PackageState = {
  readme: string | null;
  examples: Example[];
  changes: SurfaceChange[];
  /** How many of the files the task touched were read. */
  files: number;
  note: string | null;
};

const text = (value: unknown) => (typeof value === 'string' ? value : '');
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
          } satisfies Example,
        ]
      : [],
  );
  return {
    readme: text(data.readme) || null,
    examples,
    changes,
    files: typeof data.files === 'number' && data.files > 0 ? Math.floor(data.files) : 0,
    note: text(data.note) || null,
  };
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
