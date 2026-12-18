/**
 * The Infra view of the Preview: what the core says a task changes in the
 * infrastructure of a project, and the words made of it. Nothing here asks the core.
 */

import type { JobRun } from './jobs';

export type InfraTool = 'terraform' | 'kubernetes' | 'helm' | 'docker' | 'compose' | 'ci';

/** One thing a change to a file does. */
export type InfraStep = {
  text: string;
  /** The field that matters it is about; the text reads on from that word. */
  field: 'image' | 'replicas' | 'resources' | 'env' | 'ports' | null;
  /** Why it deserves a second look. */
  danger: string | null;
};

export type InfraFile = {
  path: string;
  tool: InfraTool;
  change: 'added' | 'modified' | 'deleted';
  steps: InfraStep[];
};

/** A file of the project as it stands, with what it holds. `change` says whether the task touched it. */
export type InfraWhole = {
  path: string;
  tool: InfraTool;
  change: 'added' | 'modified' | null;
  steps: InfraStep[];
};

/** Every infrastructure file of a project, and how many more there are than were read. */
export type InfraAll = { files: InfraWhole[]; more: number };

/** A check of a tool that is started by hand: `terraform validate`, `terraform plan`, `helm template`. */
export type InfraCheck = {
  /** What it is and where, such as `terraform-plan:infra/prod`. */
  id: string;
  tool: InfraTool;
  name: string;
  /** The folder it runs in, within the task's folder. Empty for the task's folder itself. */
  folder: string;
  command: string;
  /** Whether its tool is on this computer. */
  ready: boolean;
  note: string | null;
  /** Whether the task touched a file of its folder. */
  changed: boolean;
};

export type InfraState = {
  /** The tools the project has files of, with how many. */
  tools: { kind: InfraTool; files: number }[];
  /** The infrastructure files the task touched, grouped by tool. */
  files: InfraFile[];
  note: string | null;
  checks: InfraCheck[];
};

export const toolWord: Record<InfraTool, string> = {
  terraform: 'Terraform',
  kubernetes: 'Kubernetes',
  helm: 'Helm',
  docker: 'Dockerfiles',
  compose: 'Compose',
  ci: 'CI',
};

export const changeWord: Record<InfraFile['change'], string> = {
  added: 'new',
  modified: 'changed',
  deleted: 'removed',
};

/** "Terraform, 3 files · Kubernetes, 1 file": what the project has. */
export function hasWords(tools: InfraState['tools']): string {
  return tools.map((one) => `${toolWord[one.kind]}, ${one.files} ${one.files === 1 ? 'file' : 'files'}`).join(' · ');
}

/** How many infrastructure files the project has. */
export function fileCount(tools: InfraState['tools']): number {
  return tools.reduce((sum, one) => sum + one.files, 0);
}

/**
 * Which files are on show: the ones the task touched, or all of the project. Until the user says,
 * it is what the task touched whenever it touched something.
 */
export function infraScope(chosen: 'touched' | 'all' | null, touched: number): 'touched' | 'all' {
  return chosen ?? (touched > 0 ? 'touched' : 'all');
}

/** The files of each tool together, in the order the core gave them. */
export function byTool<File extends { tool: InfraTool }>(files: File[]): { tool: InfraTool; files: File[] }[] {
  const groups: { tool: InfraTool; files: File[] }[] = [];
  for (const file of files) {
    const last = groups[groups.length - 1];
    if (last && last.tool === file.tool) last.files.push(file);
    else groups.push({ tool: file.tool, files: [file] });
  }
  return groups;
}

/** "2 changed, 1 new": the infrastructure files of a task, counted. */
export function changeWords(files: InfraFile[]): string {
  const count = (change: InfraFile['change']) => files.filter((one) => one.change === change).length;
  const said = (['modified', 'added', 'deleted'] as const)
    .filter((change) => count(change) > 0)
    .map((change) => `${count(change)} ${changeWord[change]}`)
    .join(', ');
  return said || 'This task has touched none of it';
}

/** The tools in the order the core shows them. */
export const TOOLS: InfraTool[] = ['terraform', 'kubernetes', 'helm', 'docker', 'compose', 'ci'];

const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

/**
 * "3 files changed", "1 new file", "3 files: 2 changed, 1 new": the files a task touched, as the head
 * of the view says them. `null` for none.
 */
export function touchedWords(touched: InfraFile[]): string | null {
  if (touched.length === 0) return null;
  const count = (change: InfraFile['change']) => touched.filter((one) => one.change === change).length;
  const [changed, added, removed] = [count('modified'), count('added'), count('deleted')];
  if (changed === touched.length) return `${files(changed)} changed`;
  if (added === touched.length) return added === 1 ? '1 new file' : `${added} new files`;
  if (removed === touched.length) return `${files(removed)} removed`;
  return `${files(touched.length)}: ${changeWords(touched)}`;
}

/** The tools the project has no file of, in words: "No Helm or CI files in this project". `null` when it has all. */
export function absentWords(tools: InfraState['tools']): string | null {
  const absent = TOOLS.filter((tool) => !tools.some((one) => one.kind === tool)).map((tool) =>
    tool === 'docker' ? 'Docker' : toolWord[tool],
  );
  if (absent.length === 0) return null;
  const listed = absent.length === 1 ? absent[0] : `${absent.slice(0, -1).join(', ')} or ${absent[absent.length - 1]}`;
  return `No ${listed} files in this project`;
}

/** How many infrastructure files of the project the task left alone. */
export function untouchedCount(tools: InfraState['tools'], touched: InfraFile[]): number {
  return Math.max(0, fileCount(tools) - touched.filter((one) => one.change !== 'deleted').length);
}

/**
 * The mark in front of a step: what deserves a second look, what is added, what is taken away, what
 * changes. Of a file read as it stands (`asItStands`) nothing is added or changed: what is in it is.
 */
export function stepMark(step: InfraStep, asItStands = false): { sign: string; label: string } {
  if (step.danger) return { sign: '!', label: 'Look twice' };
  if (asItStands) return { sign: '·', label: 'In the file' };
  if (/^(Adds|Takes) /.test(step.text)) return { sign: '+', label: 'Added' };
  if (/^(Removes|Moves) /.test(step.text) || /^No longer /.test(step.text)) return { sign: '−', label: 'Taken away' };
  return { sign: '~', label: 'Changed' };
}

/**
 * What a check found, short, read from what it printed: "1 to add · 1 to change · 0 to destroy" of a
 * plan, "No changes", "Valid". `null` when it printed none of that.
 */
export function checkSummary(run: Pick<JobRun, 'output' | 'running' | 'exit'> | null): string | null {
  const output = run?.output ?? '';
  const plan = /Plan: (\d+) to add, (\d+) to change, (\d+) to destroy/.exec(output);
  if (plan) return `${plan[1]} to add · ${plan[2]} to change · ${plan[3]} to destroy`;
  if (run?.running) return null;
  if (/No changes\. (Your infrastructure matches|Infrastructure is up-to-date)/.test(output)) return 'No changes';
  if (run?.exit === 0 && /The configuration is valid/.test(output)) return 'Valid';
  return null;
}

/** How many steps of some files deserve a second look. */
export function dangers(files: { steps: InfraStep[] }[]): number {
  return files.reduce((sum, one) => sum + one.steps.filter((step) => step.danger !== null).length, 0);
}

/** A step in one line, with the field it is about in front. */
export function stepLine(step: InfraStep): string {
  return step.field ? `${step.field} ${step.text}` : step.text;
}

/** Where a check runs, in words. */
export function folderWords(folder: string): string {
  return folder === '' ? 'the folder of the task' : folder;
}

/** What the task changes in the infrastructure as text for the agent, with what deserves a second look said so. */
export function infraForAgent(files: InfraFile[]): { title: string; text: string } {
  const lines = ['What this task changes in the infrastructure, read from the files. Nothing was run.'];
  for (const group of byTool(files)) {
    lines.push('', toolWord[group.tool]);
    for (const file of group.files) {
      lines.push(`${file.path} (${changeWord[file.change]})`);
      for (const step of file.steps) {
        lines.push(`- ${stepLine(step)}`);
        if (step.danger) lines.push(`  Look twice: ${step.danger}`);
      }
      if (file.steps.length === 0 && file.change !== 'deleted')
        lines.push('- Nothing in it could be read as a change.');
    }
  }
  const marked = dangers(files);
  if (marked > 0) lines.push('', `${marked} of these ${marked === 1 ? 'deserves' : 'deserve'} a second look.`);
  return { title: 'what this task changes in the infrastructure', text: lines.join('\n') };
}

/** All the infrastructure of the project as text for the agent: every file with what it holds. */
export function allForAgent(all: InfraAll): { title: string; text: string } {
  const lines = ['The infrastructure of this project, read from the files as they stand. Nothing was run.'];
  for (const group of byTool(all.files)) {
    lines.push('', toolWord[group.tool]);
    for (const file of group.files) {
      lines.push(file.change ? `${file.path} (${changeWord[file.change]} in this task)` : file.path);
      for (const step of file.steps) {
        lines.push(`- ${stepLine(step)}`);
        if (step.danger) lines.push(`  Look twice: ${step.danger}`);
      }
      if (file.steps.length === 0) lines.push('- Nothing in it could be read.');
    }
  }
  if (all.more > 0) lines.push('', `${all.more} more ${all.more === 1 ? 'file was' : 'files were'} not read.`);
  const marked = dangers(all.files);
  if (marked > 0) lines.push('', `${marked} of these ${marked === 1 ? 'deserves' : 'deserve'} a second look.`);
  return { title: 'the infrastructure of this project', text: lines.join('\n') };
}

/** A run of a check as text for the agent: what was started and where, how it ended, what it printed. */
export function checkForAgent(check: InfraCheck, command: string, run: JobRun): { title: string; text: string } {
  const ended = run.running
    ? 'It is still running.'
    : run.stopped
      ? 'It was stopped by hand.'
      : run.exit === null
        ? ''
        : run.exit === 0
          ? 'It ended well.'
          : `It ended with code ${run.exit}.`;
  const how = run.running ? 'is running' : run.stopped ? 'was stopped' : run.exit === 0 ? 'ran' : 'failed';
  return {
    title: `${check.name} in ${folderWords(check.folder)} ${how}`,
    text: [
      `$ ${command}`,
      `(in ${folderWords(check.folder)})`,
      '',
      run.output?.trim() || '(it printed nothing)',
      '',
      ended,
    ]
      .join('\n')
      .trimEnd(),
  };
}
