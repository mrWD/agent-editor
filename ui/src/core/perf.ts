/**
 * The size of a build and the speed of a benchmark, on the task and on the
 * commit its branch left the base at: the types the core answers in, and the
 * words for what is said about them.
 */

/** What a build weighs. */
export type Weight = {
  /** When its newest file was written, in milliseconds. */
  builtAt: number;
  files: number;
  /** As the files lie on the disk. */
  raw: number;
  /** As a server sends them: packed. */
  gzip: number;
  kinds: { kind: string; files: number; raw: number; gzip: number }[];
  /** What its source maps weigh. No part of the rest. */
  maps: number;
  /** Whether it has more files than were weighed. */
  cut: boolean;
};

/** Files of one name that differ between the two builds, as they weigh packed. */
export type SizeChange = { name: string; kind: string; base: number | null; task: number | null };

export type PerfBuild = {
  id: string;
  folder: string;
  command: string;
  /** The folder the build writes. `null` when none of the usual ones is there. */
  out: string | null;
  /** The folder the project named itself, or "". */
  named: string;
  task: Weight | null;
  base: Weight | null;
  changes: SizeChange[];
  more: number;
};

export type BenchRow = {
  name: string;
  /** "ns": nanoseconds a run takes. "ops": runs in a second. */
  unit: 'ns' | 'ops';
  base: number | null;
  task: number | null;
  /** By how many percent the time of a run changed: above zero, the task takes longer. */
  change: number | null;
  verdict: 'faster' | 'slower' | 'same' | null;
};

export type PerfBench = {
  id: string;
  folder: string;
  command: string;
  taskAt: number | null;
  baseAt: number | null;
  rows: BenchRow[];
};

export type PerfState = {
  base: { commit: string | null; copied: string | null; note: string | null };
  builds: PerfBuild[];
  benches: PerfBench[];
  /** The benchmark command the project names itself, or "". */
  own: string;
};

export type Side = 'task' | 'base';

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const maybe = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const list = (value: unknown): Record<string, unknown>[] =>
  (Array.isArray(value) ? value : []).filter(
    (one): one is Record<string, unknown> => one !== null && typeof one === 'object',
  );

function readWeight(raw: unknown): Weight | null {
  if (raw === null || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  return {
    builtAt: count(data.builtAt),
    files: count(data.files),
    raw: count(data.raw),
    gzip: count(data.gzip),
    kinds: list(data.kinds).map((one) => ({
      kind: text(one.kind),
      files: count(one.files),
      raw: count(one.raw),
      gzip: count(one.gzip),
    })),
    maps: count(data.maps),
    cut: data.cut === true,
  };
}

export function readPerf(raw: unknown): PerfState {
  const data = (raw ?? {}) as Record<string, unknown>;
  const base = (data.base ?? {}) as Record<string, unknown>;
  const measure = (one: Record<string, unknown>) => ({
    id: text(one.id),
    folder: text(one.folder),
    command: text(one.command),
  });
  return {
    base: { commit: text(base.commit) || null, copied: text(base.copied) || null, note: text(base.note) || null },
    builds: list(data.builds)
      .filter((one) => text(one.id))
      .map((one) => ({
        ...measure(one),
        out: text(one.out) || null,
        named: text(one.named),
        task: readWeight(one.task),
        base: readWeight(one.base),
        changes: list(one.changes).map((change) => ({
          name: text(change.name),
          kind: text(change.kind),
          base: maybe(change.base),
          task: maybe(change.task),
        })),
        more: count(one.more),
      })),
    benches: list(data.benches)
      .filter((one) => text(one.id))
      .map((one) => ({
        ...measure(one),
        taskAt: maybe(one.taskAt),
        baseAt: maybe(one.baseAt),
        rows: list(one.rows).map((row) => ({
          name: text(row.name),
          unit: row.unit === 'ops' ? 'ops' : 'ns',
          base: maybe(row.base),
          task: maybe(row.task),
          change: maybe(row.change),
          verdict: row.verdict === 'faster' || row.verdict === 'slower' || row.verdict === 'same' ? row.verdict : null,
        })),
      })),
    own: text(data.own),
  };
}

/** What the kinds of files of a build are called. */
export const kindWord: Record<string, string> = {
  js: 'Scripts',
  css: 'Styles',
  html: 'Pages',
  images: 'Pictures',
  fonts: 'Fonts',
  other: 'Other files',
};

/** "340 B", "12.3 KB", "2.31 MB": a weight in the unit it is said in. */
export function bytesWords(bytes: number): string {
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 100) return `${kb.toFixed(1)} KB`;
  if (kb < 1000) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

/** How a weight changed, and whether that is growth: "+12.3 KB (+31%)", "the same", "new", "gone". */
export function sizeChange(
  base: number | null,
  task: number | null,
): { text: string; tone: 'grew' | 'shrank' | 'plain' } {
  if (base === null && task === null) return { text: '', tone: 'plain' };
  if (base === null) return { text: 'new', tone: 'grew' };
  if (task === null) return { text: 'gone', tone: 'shrank' };
  const by = task - base;
  if (by === 0) return { text: 'the same', tone: 'plain' };
  const part =
    base > 0
      ? ` (${by > 0 ? '+' : '−'}${Math.abs((by / base) * 100).toFixed(Math.abs(by / base) < 0.1 ? 1 : 0)}%)`
      : '';
  return { text: `${by > 0 ? '+' : '−'}${bytesWords(Math.abs(by))}${part}`, tone: by > 0 ? 'grew' : 'shrank' };
}

/** One line of the table of a build: a kind of file, or all of them, on both sides. */
export type SizeRow = { label: string; base: number | null; task: number | null };

/**
 * The lines of the table of a build, as the files weigh packed: one for each kind either side
 * has, then all of it. A side that was not built has no numbers.
 */
export function sizeRows(build: PerfBuild): SizeRow[] {
  const of = (side: Weight | null, kind: string) =>
    side === null ? null : (side.kinds.find((one) => one.kind === kind)?.gzip ?? 0);
  const kinds = Object.keys(kindWord).filter((kind) =>
    [build.base, build.task].some((side) => side?.kinds.some((one) => one.kind === kind)),
  );
  const rows = kinds.map((kind) => ({
    label: kindWord[kind]!,
    base: of(build.base, kind),
    task: of(build.task, kind),
  }));
  rows.push({ label: 'All of it', base: build.base?.gzip ?? null, task: build.task?.gzip ?? null });
  return rows;
}

/** "1.23 µs", "12.3 ms", "1.20 s" for a time; "1,234 a second" for a rate. */
export function timingWords(value: number, unit: 'ns' | 'ops'): string {
  if (unit === 'ops') {
    const shown = value >= 100 ? Math.round(value) : Number(value.toFixed(2));
    return `${shown.toLocaleString('en-US')} a second`;
  }
  const steps: [number, string][] = [
    [1_000_000_000, 's'],
    [1_000_000, 'ms'],
    [1_000, 'µs'],
  ];
  for (const [each, name] of steps) {
    if (value >= each) return `${(value / each).toPrecision(3)} ${name}`;
  }
  return `${Number(value.toPrecision(3))} ns`;
}

/** What is said of one benchmark on both sides: "30% faster", "25% slower", "about the same", "new", "gone". */
export function benchChange(row: BenchRow): { text: string; tone: 'good' | 'bad' | 'plain' } {
  if (row.task === null) return { text: 'gone', tone: 'plain' };
  if (row.change === null || row.verdict === null) return { text: row.base === null ? 'new' : '', tone: 'plain' };
  const by = Math.abs(row.change);
  const part = `${by >= 10 ? Math.round(by) : by}%`;
  if (row.verdict === 'faster') return { text: `${part} less time`, tone: 'good' };
  if (row.verdict === 'slower') return { text: `${part} more time`, tone: 'bad' };
  return { text: by === 0 ? 'the same' : `about the same (${row.change > 0 ? '+' : '−'}${part})`, tone: 'plain' };
}

/** Where something runs, as a person would say it: "at the top of the project", "in ui". */
export function whereWords(folder: string): string {
  return folder === '' ? 'at the top of the project' : `in ${folder}`;
}

/** "the build" or "the build of ui": what a build is called among several. */
export function buildName(build: PerfBuild): string {
  return build.folder === '' ? 'the build' : `the build of ${build.folder}`;
}

/** The size of a build on both sides as text for the agent. */
export function sizeForAgent(build: PerfBuild, commit: string | null): { title: string; text: string } {
  const against = commit ? `the commit this branch left its base at (${commit})` : 'the base';
  const lines = [
    `The size of ${buildName(build)} (\`${build.command}\`, which writes ${build.out ?? 'a folder that was not found'}), as its files weigh packed with gzip.`,
  ];
  if (build.task === null) lines.push('', 'The task was not built yet, so there is nothing to weigh.');
  else if (build.base === null) lines.push('', `Only the task was built. It weighs ${bytesWords(build.task.gzip)}.`);
  else lines.push('', `The task against ${against}:`);
  if (build.task !== null) {
    for (const row of sizeRows(build)) {
      const change = sizeChange(row.base, row.task).text;
      const base = row.base === null ? '' : `${bytesWords(row.base)} before, `;
      lines.push(
        `- ${row.label}: ${base}${bytesWords(row.task ?? 0)} now${change && row.base !== null ? ` (${change})` : ''}`,
      );
    }
  }
  if (build.changes.length > 0) {
    lines.push('', 'What differs most (a * stands for the mark a build puts into a name):');
    for (const change of build.changes) {
      const was = change.base === null ? 'not there' : bytesWords(change.base);
      const now = change.task === null ? 'not there' : bytesWords(change.task);
      lines.push(`- ${change.name}: ${was} before, ${now} now`);
    }
    if (build.more > 0) lines.push(`- and ${build.more} more`);
  }
  return { title: `the size of ${buildName(build)}`, text: lines.join('\n') };
}

/** The results of a benchmark on both sides as text for the agent. */
export function benchForAgent(bench: PerfBench, commit: string | null): { title: string; text: string } {
  const against = commit ? `the commit this branch left its base at (${commit})` : 'the base';
  const both = bench.rows.some((row) => row.base !== null) && bench.rows.some((row) => row.task !== null);
  const lines = [
    `The benchmark \`${bench.command}\`, run ${whereWords(bench.folder)}${both ? `: the task against ${against}` : ''}.`,
    'One run of each; a difference of less than a tenth is not called one.',
    '',
  ];
  for (const row of bench.rows) {
    const was = row.base === null ? null : timingWords(row.base, row.unit);
    const now = row.task === null ? null : timingWords(row.task, row.unit);
    const change = benchChange(row).text;
    const sides = [was && `${was} before`, now && `${now} now`].filter(Boolean).join(', ');
    lines.push(`- ${row.name}: ${sides}${change ? ` (${change})` : ''}`);
  }
  if (bench.rows.length === 0) lines.push('No numbers were read from what it printed.');
  return { title: `the benchmark ${bench.command}`, text: lines.join('\n') };
}
