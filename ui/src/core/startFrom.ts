import { core } from './client';
import type { IssueRequest } from './store';
import type { CodeHost } from './trackers';

/**
 * What a new task starts from: a branch of its own made from what the project has checked out (as
 * ever), an open merge request of the project's repository, or a branch that is there already.
 * From the last two the task works on that very branch, and a request is its own from the start.
 */
export type StartKind = 'new' | 'request' | 'branch';

/** What the core is told a task starts from, beside its text. */
export type StartFrom = { request: number } | { branch: string };

/** An open request of the project's repository, as the new task lists it. */
export type OpenRequest = IssueRequest & {
  /** False for one from a fork: its branch is in another repository. */
  own: boolean;
  /** Who opened it, as the host names people. Empty when the host did not say. */
  author: string;
  /** When it last changed, in milliseconds; zero when the host did not say. */
  updatedAt: number;
  body: string;
  /** The open task that works on its branch already. */
  taskId: string | null;
};

export type Host = { kind: CodeHost; name: string; word: string; slug: string };

export type OpenRequests = {
  /** Where the repository is; `null` for a project on none of the hosts the editor knows. */
  host: Host | null;
  requests: OpenRequest[];
  /** Why the host could not be asked, in words. */
  problem: string | null;
};

/** A branch of the project, here or on its remote, with its last commit. */
export type Branch = {
  name: string;
  /** The project's own repository has it. */
  local: boolean;
  /** The remote has it, as far as the last fetch knows. */
  remote: boolean;
  /** When its last commit was made, in milliseconds. */
  at: number;
  subject: string;
  author: string;
  /** The open task that works on it already. */
  taskId: string | null;
  /** The folder that has it checked out, when no task of the editor does: it cannot be opened a second time. */
  openIn: string | null;
};

export type Branches = {
  /** Whether the project's folder is a git repository with commits. */
  git: boolean;
  /** The remote its branches are fetched from. */
  remote: string | null;
  /** The branch the project's folder is on. */
  current: string | null;
  /** The project's folder. */
  folder?: string;
  branches: Branch[];
  /** Why the remote could not be fetched: the list is then as this computer last knew it. */
  problem: string | null;
};

export function openRequestsOf(projectId: string) {
  return core.request<OpenRequests>('projects.requests', { projectId });
}

export function branchesOf(projectId: string) {
  return core.request<Branches>('projects.branches', { projectId });
}

/** "pull requests" for "pull request": the host's word for several. */
export const plural = (word: string) => `${word}s`;

/** Whether a request is one of what was searched for: by its number, its title, who opened it or its branch. */
export function requestMatches(request: OpenRequest, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const text = [request.name, String(request.number), request.title, request.author, request.branch, request.base]
    .join(' ')
    .toLowerCase();
  return words.every((word) => text.includes(word.replace(/^[#!]/, '')));
}

/** Whether a branch is one of what was searched for: by its name, its last commit or who made it. */
export function branchMatches(branch: Branch, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const text = [branch.name, branch.subject, branch.author].join(' ').toLowerCase();
  return words.every((word) => text.includes(word));
}

/** Where a branch is: "here and on origin", "only on origin", "only here". */
export function whereBranchIs(branch: Branch, remote: string | null): string {
  if (branch.local && branch.remote) return `here and on ${remote ?? 'the remote'}`;
  if (branch.remote) return `only on ${remote ?? 'the remote'}`;
  return 'only here';
}

/**
 * The line under a request in the list: who opened it, from where into where, and when it last
 * changed, as `when` says a moment ("2 days ago").
 */
export function requestLine(request: OpenRequest, when: (at: number) => string): string {
  const parts = [request.author, `${request.branch} into ${request.base}`];
  if (request.updatedAt > 0) parts.push(`changed ${when(request.updatedAt)}`);
  return parts.filter(Boolean).join(' · ');
}

/** The line under a branch in the list: who made its last commit, when, and where the branch is. */
export function branchLine(branch: Branch, remote: string | null, when: (at: number) => string): string {
  return [branch.author, branch.at > 0 ? when(branch.at) : '', whereBranchIs(branch, remote)]
    .filter(Boolean)
    .join(' · ');
}

/** What the core is told, for what was picked. */
export function startFromOf(kind: StartKind, request: OpenRequest | null, branch: Branch | null): StartFrom | null {
  if (kind === 'request' && request) return { request: request.number };
  if (kind === 'branch' && branch) return { branch: branch.name };
  return null;
}

/**
 * Why the picked request or branch cannot be opened for one new task, in words: an open task works
 * on its branch already, or a folder has the branch checked out (`folder` is the project's own).
 * `null` when nothing stands in the way, and always for a race, whose agents each get a branch of
 * their own made from it. `titleOf` names a task by its id.
 */
export function blockedWhy(
  picked: { request: OpenRequest | null; branch: Branch | null },
  racing: boolean,
  folder: string | null,
  titleOf: (taskId: string) => string,
): string | null {
  if (racing) return null;
  const { request, branch } = picked;
  const name = request?.branch ?? branch?.name ?? '';
  const taskId = request?.taskId ?? branch?.taskId ?? null;
  if (taskId) return `“${titleOf(taskId)}” works on ${name} already. Open it to go on there.`;
  if (branch?.openIn) {
    const where = branch.openIn === folder ? "the project's folder" : branch.openIn;
    return `${name} is checked out in ${where}, and one branch cannot be open in two folders at once. Switch that folder to another branch first, or race from it: each agent gets a branch of its own.`;
  }
  return null;
}
