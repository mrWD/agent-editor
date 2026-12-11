import { core } from './client';
import type { GitState } from './store';

/** One line offered for a new `.gitignore`, with why it should stay out of git. */
export type IgnoreOffer = { line: string; why: string };

/** What starting git in a task's folder would do, said before it is done. */
export type BeforeStart = {
  folder: string;
  /** The branch the first commit will be on. */
  branch: string;
  /** Why git cannot be started here and what to do about it. */
  refusal: string | null;
  /** The folder of the repository this folder is inside already. */
  holder: string | null;
  /** The folder has a `.gitignore` of its own, which is left as it is. */
  hasIgnore: boolean;
  ignore: IgnoreOffer[];
};

/** Where a task's repository is connected to, and what can be offered for connecting it. */
export type RemoteInfo = {
  /** The address of `origin`, without a name or password. `null` when there is none. */
  address: string | null;
  /** The editor can reach GitHub already, so a repository can be made there from here. */
  github: boolean;
  /** A name for a new repository, made from the folder's name. */
  suggestedName: string;
};

/** What was found at an address. */
export type RemoteFound = {
  found: 'empty' | 'commits' | 'unreachable' | 'signIn';
  says: string;
  branches: string[];
};

export function gitBeforeStart(taskId: string) {
  return core.request<BeforeStart>('git.beforeStart', { taskId });
}

/** Starts git in the task's folder, with a `.gitignore` of the given lines. No commit is made. */
export function gitStart(taskId: string, ignore: string[]) {
  return core.request<GitState>('git.start', { taskId, ignore });
}

export function remoteInfo(taskId: string) {
  return core.request<RemoteInfo>('remote.get', { taskId });
}

/** Checks an address: its shape, then whether it answers. Nothing is changed. */
export function checkRemote(taskId: string, address: string) {
  return core.request<RemoteFound>('remote.check', { taskId, address });
}

/** Makes an address the `origin` of the task's repository. Nothing is pushed. */
export function connectRemote(taskId: string, address: string, replace: boolean) {
  return core.request<GitState>('remote.connect', { taskId, address, replace });
}

/** Makes a new repository on GitHub and connects it. Nothing is pushed. */
export function createOnGithub(taskId: string, name: string, isPrivate: boolean) {
  return core.request<GitState>('remote.createOnGithub', { taskId, name, private: isPrivate });
}

/** The last part of a path: the name of a folder. */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** What a press of "Start git here" does, in one line. */
export function startLine(before: BeforeStart): string {
  return `Runs git init in ${folderName(before.folder)}, on the branch ${before.branch}. No commit is made: every file shows as not committed, and the first commit is yours.`;
}

/** What happens to `.gitignore`, in one line. Nothing is said when there is nothing to say. */
export function ignoreLine(before: BeforeStart, ticked: number): string {
  if (before.hasIgnore) return 'The .gitignore of this folder is kept as it is.';
  if (before.ignore.length === 0) return '';
  if (ticked === 0) return 'No .gitignore is written: all of this would go into the first commit.';
  return `Written as .gitignore, ${ticked === 1 ? 'one line' : `${ticked} lines`}. You can edit the file before the first commit.`;
}

/** The lines that are ticked, in the order they were offered. */
export function tickedLines(before: BeforeStart, off: ReadonlySet<string>): string[] {
  return before.ignore.map((offer) => offer.line).filter((line) => !off.has(line));
}

/** What the button that connects an address says after the address was checked. */
export function connectLabel(found: RemoteFound['found'], changing: boolean): string {
  const anyway = found === 'unreachable' || found === 'signIn';
  if (changing) return anyway ? 'Change to it anyway' : 'Change to this address';
  return anyway ? 'Connect it anyway' : 'Connect it';
}

/** Whether what was found is good news, a warning, or a reason to look again. */
export function foundTone(found: RemoteFound['found']): 'good' | 'warn' {
  return found === 'empty' ? 'good' : 'warn';
}

/** True when a name can be the name of a repository on GitHub. */
export function fitsGithub(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(name.trim());
}
