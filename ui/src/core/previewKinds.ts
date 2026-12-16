/**
 * The kinds of preview a project is offered only when it has something for them, and what that
 * something is.
 *
 * A project without a Dockerfile has no "Infra" among the kinds, and one without templates of
 * emails no "Emails": a kind with nothing to show would only be in the way. But a kind that is not
 * there cannot say that it exists. So the ones a project has nothing for are listed in a menu at
 * the end of the kinds, and each says there what the project must have for it to come by itself.
 * What is written here is what the core looks for (`infra::has_any`, `emails::is_email`,
 * `perf::find`, `metrics::has_any`, `package.has`): when one of them changes, so must its lines.
 */

/** A kind that comes and goes with what the project has. */
export type OptionalKind = 'metrics' | 'package' | 'perf' | 'infra' | 'emails';

export type KindNotThere = {
  kind: OptionalKind;
  /** The word on its button. */
  name: string;
  /** What it shows once it is there, in a sentence. */
  shows: string;
  /** What the project may have for it to come: any one of these is enough. */
  comesWith: { what: string; such?: string }[];
  /**
   * A command of the project's own that brings the kind without any such file, where the kind
   * takes one: what the box for it is called, what stands in it as an example, and the command of
   * the core that keeps it with the name of its parameter.
   */
  command?: { label: string; example: string; method: string; param: string; says: string };
};

/** In the order the kinds stand in. */
export const OPTIONAL_KINDS: KindNotThere[] = [
  {
    kind: 'metrics',
    name: 'Metrics',
    shows:
      'The numbers a task changed beside those of the base, each with which way it went, and the tables it touched with what their columns hold.',
    comesWith: [
      {
        what: 'A JSON or YAML file whose name or folder says that it holds results: metric, score, eval, result, report, benchmark, summary, stats or accuracy.',
        such: 'metrics.json, results/eval.yaml',
      },
      { what: 'A dvc.yaml that lists files of metrics.' },
      { what: 'A table the task adds or changes.', such: 'a .csv, .tsv, .jsonl or .ndjson file' },
    ],
    command: {
      label: 'The command that writes the numbers',
      example: 'python eval.py',
      method: 'metrics.set',
      param: 'command',
      says: 'With a command named, Metrics is there at once: the command is run on the task and on a copy of the base when you press for it, never by itself.',
    },
  },
  {
    kind: 'package',
    name: 'Package',
    shows:
      'What the task changed in what the code hands out to those who use it, and the examples of the README, each run with one press.',
    comesWith: [
      {
        what: 'A README with a block of commands written for a shell, or a block without a language in which every command stands behind a $.',
        such: '```sh, ```bash, ```console',
      },
      {
        what: 'A task that changes what a file hands out: an export in JavaScript or TypeScript, a pub in Rust, a name without a leading underscore in Python, a name with a capital letter in Go.',
      },
    ],
  },
  {
    kind: 'perf',
    name: 'Perf',
    shows: 'How large the build is and how fast the benchmarks run, on the task and on a copy of the base.',
    comesWith: [
      {
        what: 'A package.json, at the top or in a folder of the project, with a script called build, or one whose name begins with bench.',
        such: '"build": "vite build", "bench": "vitest bench"',
      },
      { what: 'A Cargo.toml with a benches folder beside it or a [[bench]] section in it.' },
      { what: 'A go.mod, and a _test.go file with a func Benchmark… in it.' },
    ],
    command: {
      label: 'A command of your own that measures',
      example: "hyperfine 'node build.js'",
      method: 'perf.set',
      param: 'bench',
      says: 'With a command named, Perf is there at once: the command is run on the task and on a copy of the base when you press for it, never by itself.',
    },
  },
  {
    kind: 'infra',
    name: 'Infra',
    shows:
      'What the task changes in the infrastructure, tool by tool, with the changes that deserve a second look marked, and the checks of each tool.',
    comesWith: [
      { what: 'A Dockerfile or a Containerfile.', such: 'Dockerfile, Dockerfile.dev, api.dockerfile' },
      { what: 'A compose file.', such: 'compose.yaml, docker-compose.yml, compose.dev.yaml' },
      { what: 'Terraform files.', such: 'main.tf, prod.tfvars' },
      { what: 'A Helm chart: a folder with a Chart.yaml.' },
      { what: 'A Kubernetes manifest: a YAML file with apiVersion and kind.' },
      { what: 'A pipeline.', such: '.github/workflows/ci.yml, .gitlab-ci.yml' },
    ],
  },
  {
    kind: 'emails',
    name: 'Emails',
    shows:
      'The templates of the emails the project sends, at the widths mail is read at, in light and in dark, with what mail clients will do to them.',
    comesWith: [
      { what: 'An MJML file, anywhere in the project.', such: 'welcome.mjml' },
      {
        what: 'An HTML file or a template (.html, .hbs, .liquid, .njk, .ejs, .twig, .jinja, .html.erb, .blade.php and the like) with "mail" in its name or in the name of a folder it lies in.',
        such: 'emails/welcome.html, app/views/user_mailer/reset.html.erb',
      },
    ],
  },
];

/** The kinds a project has nothing for, in the order they would stand in. */
export function kindsNotThere(has: Record<OptionalKind, boolean>): KindNotThere[] {
  return OPTIONAL_KINDS.filter((one) => !has[one.kind]);
}

/** What is said of one kind, or nothing for a kind that is always there. */
export function notThere(kind: string): KindNotThere | undefined {
  return OPTIONAL_KINDS.find((one) => one.kind === kind);
}
