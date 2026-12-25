import type { FeedItem, Issue, MineIssues, ProjectIssues } from './store';
import { OWN_TRACKERS, type OwnTracker, type Tracker } from './trackers';

/**
 * What the search over everything works out beside its list: the words over
 * the list, the next place to look on Tab, the issues it looks through, and
 * the lines of a file around a match for the preview of the picked result.
 */

/** "14 found in 2 projects": how many results there are, and in how many projects. Empty for none. */
export function foundWords(total: number, projects: number): string {
  if (total <= 0) return '';
  if (projects <= 0) return `${total} found`;
  return `${total} found in ${projects} ${projects === 1 ? 'project' : 'projects'}`;
}

/** The place to look after `now`, or before it with `back`, going round. */
export function nextScope<T>(scopes: readonly T[], now: T, back = false): T {
  if (scopes.length === 0) return now;
  const at = scopes.indexOf(now);
  if (at < 0) return scopes[back ? scopes.length - 1 : 0]!;
  return scopes[(at + (back ? -1 : 1) + scopes.length) % scopes.length]!;
}

/** How many lines of a file the preview shows. */
export const LOOK_LINES = 19;
/** How many of them stand above the found line. */
const ABOVE = 8;

/** A stretch of a file: its lines from line `first` on (counted from 1), and how many lines the file has. */
export type Stretch = { first: number; lines: string[]; total: number };

/**
 * The lines of a file the preview shows: `size` of them, with `line` the ninth
 * when there is room above it, or the first lines of the file without one. The
 * stretch never runs past the end of the file when the file is longer than it.
 */
export function linesAround(text: string, line?: number, size = LOOK_LINES): Stretch {
  const all = text.split('\n').map((one) => one.replace(/\r$/, ''));
  // A last line break ends the last line; it does not start one more.
  if (all.length > 1 && all[all.length - 1] === '') all.pop();
  const total = text === '' ? 0 : all.length;
  const first = Math.max(1, Math.min((line ?? 1) - ABOVE, total - size + 1));
  return { first, lines: all.slice(first - 1, Math.min(total, first - 1 + size)), total };
}

/** Every place `needle` stands in `text`, ignoring case, as character positions to mark. */
export function everyPlace(text: string, needle: string): number[] {
  const wanted = Array.from(needle).map((char) => char.toLowerCase());
  if (wanted.length === 0) return [];
  const chars = Array.from(text).map((char) => char.toLowerCase());
  const marks: number[] = [];
  for (let at = 0; at + wanted.length <= chars.length;) {
    if (wanted.every((char, i) => chars[at + i] === char)) {
      for (let i = 0; i < wanted.length; i++) marks.push(at + i);
      at += wanted.length;
    } else at++;
  }
  return marks;
}

/** An open issue as the search knows it: of a project's tracker, or one of the user's own in Linear or Jira. */
export type FoundIssue = Issue & {
  /** The project whose tracker lists it; for an issue of the user's own, where its task would start, if anywhere. */
  projectId: string | null;
  host: Tracker;
  /** The tracker of an issue of the user's own that no project's tracker lists. */
  source?: OwnTracker;
};

/**
 * The open issues of every project, and the user's own in Linear and Jira that no
 * project lists, from what `issues.list` answered. A project without a
 * tracker has none.
 */
export function issuesOf(
  projects: readonly ProjectIssues[],
  mine: Partial<Record<OwnTracker, MineIssues>>,
): FoundIssue[] {
  const found: FoundIssue[] = projects.flatMap((project) => {
    const host = project.source;
    return host === 'none' ? [] : project.issues.map((issue) => ({ ...issue, projectId: project.projectId, host }));
  });
  // Linear and Jira may each have an APP-1, and they are two issues.
  const listed = new Set(found.map((issue) => `${issue.host}:${issue.key}`));
  for (const tracker of OWN_TRACKERS) {
    for (const issue of mine[tracker]?.issues ?? []) {
      if (!listed.has(`${tracker}:${issue.key}`)) found.push({ ...issue, host: tracker, source: tracker });
    }
  }
  return found;
}

/**
 * Whether an issue is found by what was typed, and what to mark in its title:
 * the words in its title, or the start of its key ("APP-61", "12" for #12).
 * `null` when it is not found; nothing is found by nothing.
 */
export function issueMarks(issue: { key: string; title: string }, query: string): number[] | null {
  const text = query.trim();
  if (!text) return null;
  const inTitle = everyPlace(issue.title, text);
  if (inTitle.length > 0) return inTitle;
  const key = issue.key.toLowerCase().replace(/^#/, '');
  const wanted = text.toLowerCase().replace(/^#/, '');
  const number = key.split('-').pop() ?? key;
  return key.startsWith(wanted) || number.startsWith(wanted) ? [] : null;
}

/** What the agent of a task said last, or `null` before it said anything. */
export function lastSaid(feed: readonly FeedItem[]): string | null {
  for (let i = feed.length - 1; i >= 0; i--) {
    const entry = feed[i]!;
    if (entry.kind === 'agent' && entry.text.trim()) return entry.text.trim();
  }
  return null;
}

/**
 * Who changed a file in a task, as lines not looked over yet: "Claude changed 12 lines of it",
 * "You changed 3 lines of it", "Claude and you changed 15 lines of it".
 */
export function changedWords(agent: string, agentLines: number, yourLines: number): string {
  const lines = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'} of it`;
  if (agentLines > 0 && yourLines > 0) return `${agent} and you changed ${lines(agentLines + yourLines)}`;
  if (agentLines > 0) return `${agent} changed ${lines(agentLines)}`;
  if (yourLines > 0) return `You changed ${lines(yourLines)}`;
  return 'It was changed';
}
