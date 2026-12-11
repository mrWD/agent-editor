import { KINDS as PICTURE_KINDS } from './pictures';
import type { Problem } from './problems';

/**
 * What goes with a message besides pictures, worked out before anything is
 * sent: a file or a folder of the project, a file from the computer, long
 * text that was pasted, what the editor knows (the problems, what a terminal
 * printed, the changes so far) and a commit. The core checks all of it again.
 * No drawing here, so it can be tested as it is.
 */

/** What the core takes: how many things in one message, how large a file, how large all files together. */
export const MAX_ATTACHED = 20;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_ALL_BYTES = 10 * 1024 * 1024;

/** A paste longer than this, in letters or in lines, becomes a thing of its own instead of filling the box. */
export const PASTE_LETTERS = 2000;
export const PASTE_LINES = 40;
/** How many of a terminal's last lines go with a message. */
export const TERMINAL_LINES = 200;
/** How many problems are written out. The rest is counted. */
export const MAX_PROBLEMS = 200;

/** Where a text came from. */
export type TextWhat = 'pasted' | 'problems' | 'terminal' | 'changes';

/** One thing waiting to go with a message. */
export type Waiting =
  | { kind: 'path'; path: string; folder: boolean }
  | { kind: 'file'; name: string; mimeType: string; data: string; size: number }
  | { kind: 'text'; what: TextWhat; name: string; text: string; about: string }
  | { kind: 'commit'; hash: string; short: string; subject: string };

/** The same thing as the core is sent it. */
export type AttachedToSend =
  | { kind: 'path'; path: string }
  | { kind: 'file'; name: string; mimeType: string; data: string }
  | { kind: 'text'; what: TextWhat; name: string; text: string }
  | { kind: 'commit'; hash: string };

/** A thing of a message that was sent, as the conversation names it. No bytes are in it. */
export type AttachedName =
  | { kind: 'path'; path: string; folder: boolean }
  | {
      kind: 'file' | 'text';
      id: string;
      name: string;
      mimeType: string;
      size: number;
      sent: 'audio' | 'embedded' | 'inline' | 'link';
      what?: TextWhat;
      lines?: number;
    }
  | { kind: 'commit'; hash: string; short: string; subject: string };

export function toSend(thing: Waiting): AttachedToSend {
  switch (thing.kind) {
    case 'path':
      return { kind: 'path', path: thing.path };
    case 'file':
      return { kind: 'file', name: thing.name, mimeType: thing.mimeType, data: thing.data };
    case 'text':
      return { kind: 'text', what: thing.what, name: thing.name, text: thing.text };
    case 'commit':
      return { kind: 'commit', hash: thing.hash };
  }
}

/** Reads the list of an event of the conversation, leaving out what is not a thing this interface knows. */
export function namesFrom(list: unknown): AttachedName[] {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (one): one is AttachedName =>
      typeof one === 'object' &&
      one !== null &&
      ['path', 'file', 'text', 'commit'].includes(String((one as { kind?: unknown }).kind)),
  );
}

export const lineCount = (text: string): number => (text === '' ? 0 : text.replace(/\n$/, '').split('\n').length);

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

const sizeWords = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

/** How a waiting thing is named above the message box: what it is, and how much of it there is. */
export function chipWords(thing: Waiting): { name: string; more: string } {
  switch (thing.kind) {
    case 'path':
      return { name: thing.path, more: thing.folder ? 'folder' : '' };
    case 'file':
      return { name: thing.name, more: sizeWords(thing.size) };
    case 'text':
      return { name: thing.name, more: thing.about };
    case 'commit':
      return { name: `Commit ${thing.short}`, more: thing.subject };
  }
}

/** How a thing that was sent is named in the conversation. */
export function sentWords(thing: AttachedName): { name: string; more: string } {
  switch (thing.kind) {
    case 'path':
      return { name: thing.path, more: thing.folder ? 'folder' : '' };
    case 'commit':
      return { name: `Commit ${thing.short}`, more: thing.subject };
    case 'text':
      return { name: thing.name, more: thing.lines === undefined ? '' : plural(thing.lines, 'line') };
    case 'file':
      return { name: thing.name, more: sizeWords(thing.size) };
  }
}

/** True when two waiting things are the same file, folder or commit: it goes along once. */
export function sameThing(a: Waiting, b: Waiting): boolean {
  if (a.kind === 'path' && b.kind === 'path') return a.path === b.path;
  if (a.kind === 'commit' && b.kind === 'commit') return a.hash === b.hash;
  return false;
}

/** Why nothing more can be added to a message, or nothing when it can. */
export function refusalOfMore(already: Waiting[]): string | null {
  return already.length >= MAX_ATTACHED
    ? `A message takes ${MAX_ATTACHED} files and other things at most, pictures aside. Leave some out.`
    : null;
}

/** True for a file that goes the way pictures go. */
export const isPicture = (file: { type: string }): boolean => PICTURE_KINDS.includes(file.type);

/** Why a file from the computer cannot go into a message, or nothing when it can. */
export function refusalOfFile(
  file: { name: string; type: string; size: number },
  already: Waiting[],
  agent: { name: string; audio: boolean },
): string | null {
  const full = refusalOfMore(already);
  if (full) return full;
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > MAX_FILE_BYTES) return `${file.name} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`;
  if (file.type.startsWith('audio/') && !agent.audio) {
    return `${agent.name} does not take sound. Say it in words, or hand the task to an agent that does.`;
  }
  const carried = already.reduce((sum, one) => sum + (one.kind === 'file' ? one.size : 0), 0);
  if (carried + file.size > MAX_ALL_BYTES) {
    return `The files of this message would be larger than ${MAX_ALL_BYTES / 1024 / 1024} MB together. Leave one out to make room for ${file.name}.`;
  }
  return null;
}

/** True for a paste that would flood the box: it is kept as a thing of its own, which can still be put into the box. */
export function isLongPaste(text: string): boolean {
  return text.length > PASTE_LETTERS || lineCount(text) > PASTE_LINES;
}

/** Text that was pasted, as a thing that goes with the message. */
export function pastedText(text: string): Waiting {
  return { kind: 'text', what: 'pasted', name: 'Pasted text', text, about: plural(lineCount(text), 'line') };
}

/** What a terminal printed last, as a thing that goes with the message. `null` when it printed nothing. */
export function terminalOutput(name: string, lines: string[]): Waiting | null {
  const last = lines.slice(-TERMINAL_LINES);
  if (last.every((line) => line.trim() === '')) return null;
  const about = lines.length > last.length ? `the last ${plural(last.length, 'line')}` : plural(last.length, 'line');
  return { kind: 'text', what: 'terminal', name: `Output of ${name}`, text: last.join('\n'), about };
}

/** The problems the editor shows, as a thing that goes with the message. `null` when there are none. */
export function problemsOfFiles(problems: Problem[], only: string | null): Waiting | null {
  const mine = only === null ? problems : problems.filter((problem) => problem.path === only);
  if (mine.length === 0) return null;
  const shown = mine.slice(0, MAX_PROBLEMS);
  const lines = shown.map((problem) => {
    const place = problem.column
      ? `${problem.path}:${problem.line}:${problem.column}`
      : `${problem.path}:${problem.line}`;
    return `${place} ${problem.severity}: ${problem.message.replace(/\s*\n\s*/g, ' ')} (${problem.from})`;
  });
  if (mine.length > shown.length) lines.push(`(${mine.length - shown.length} more are left out)`);
  const name = only === null ? 'Problems' : `Problems of ${only.split('/').pop() ?? only}`;
  return { kind: 'text', what: 'problems', name, text: lines.join('\n'), about: plural(mine.length, 'problem') };
}

/** The changes of a task so far, as the core gathered them, as a thing that goes with the message. */
export function changesSoFar(patch: { text: string; files: number; cut: boolean }): Waiting {
  const about = `${plural(patch.files, 'file')}${patch.cut ? ', cut to fit' : ''}`;
  return { kind: 'text', what: 'changes', name: 'Changes so far', text: patch.text, about };
}

// ----- "@" and "/" in the message box -----

/** A word that begins with "@" and ends at the caret: what is being looked for. */
export type Mention = { from: number; to: number; query: string };

/** What may stand right before an "@" that asks for a file. Inside a word or an address it asks for nothing. */
const BEFORE_MENTION = /[\s([{"'`]/;

/**
 * The "@word" the caret stands at the end of, if there is one. The "@" must
 * begin a word: the one in `me@example.com` does not, and neither does one
 * that follows a letter.
 */
export function mentionAt(text: string, caret: number): Mention | null {
  let from = caret;
  while (from > 0 && !/\s/.test(text[from - 1]!)) from--;
  // The word may begin with a bracket or a quote: "(@src".
  while (from < caret && text[from] !== '@' && BEFORE_MENTION.test(text[from]!)) from++;
  if (text[from] !== '@') return null;
  const query = text.slice(from + 1, caret);
  if (query.includes('@') || query.length > 200) return null;
  return { from, to: caret, query };
}

/** The text without the "@word" that was taken, and where the caret stands then. One of two spaces around it goes too. */
export function withoutMention(text: string, mention: Mention): { text: string; caret: number } {
  const before = text.slice(0, mention.from);
  let after = text.slice(mention.to);
  if ((before === '' || /\s$/.test(before)) && after.startsWith(' ')) after = after.slice(1);
  return { text: before + after, caret: before.length };
}

/** A command an agent knows, as it says it. */
export type Command = { name: string; description?: string; input?: { hint?: string } | null };

/**
 * What is typed of a command's name, when the message is nothing but a slash
 * and a word with the caret at its end: "/", "/rev". `null` everywhere else.
 */
export function commandAt(text: string, caret: number): string | null {
  if (caret !== text.length) return null;
  const typed = /^\/(\S*)$/.exec(text);
  return typed ? typed[1]! : null;
}

/** The commands whose name begins with what was typed, then the ones that hold it. */
export function commandsFor(query: string, commands: Command[]): Command[] {
  const wanted = query.toLowerCase();
  const begins = commands.filter((command) => command.name.toLowerCase().startsWith(wanted));
  const holds = commands.filter((command) => !begins.includes(command) && command.name.toLowerCase().includes(wanted));
  return [...begins, ...holds];
}

/** One line of the list that "@" opens. */
export type Entry =
  | { kind: 'file' | 'folder'; path: string }
  | { kind: 'problems' | 'terminal' | 'changes'; label: string; hint: string };

/** What the editor itself can add, by the word that finds it. */
const FIXED: Extract<Entry, { label: string }>[] = [
  { kind: 'problems', label: 'Problems', hint: 'what the editor shows as wrong' },
  { kind: 'terminal', label: 'Terminal', hint: 'what the terminal printed last' },
  { kind: 'changes', label: 'Changes', hint: 'what this task changed so far' },
];

/** The folders on the way to the files found whose own name holds what was typed, shortest first. */
export function foldersOf(paths: string[], query: string): string[] {
  const wanted = query.toLowerCase().replace(/\/+$/, '');
  if (wanted === '') return [];
  const lastWord = wanted.split('/').pop()!;
  const found = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const folder = parts.slice(0, depth).join('/');
      if (parts[depth - 1]!.toLowerCase().includes(lastWord) && folder.toLowerCase().includes(wanted))
        found.add(folder);
    }
  }
  return [...found].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * The list "@" opens for what was typed after it: what the editor can add
 * when its word begins so, the folders, then the files as the search ranks
 * them. With nothing typed yet it is the open files, the one in front first,
 * and everything the editor can add.
 */
export function entriesFor(query: string, found: string[], open: string[]): Entry[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === '') return [...open.map((path): Entry => ({ kind: 'file', path })), ...FIXED];
  const fixed = FIXED.filter((entry) => entry.label.toLowerCase().startsWith(wanted));
  const folders = foldersOf(found, wanted)
    .slice(0, 5)
    .map((path): Entry => ({ kind: 'folder', path }));
  return [...fixed, ...folders, ...found.map((path): Entry => ({ kind: 'file', path }))];
}

/** How far to move in a list with the arrows: round the ends. */
export function stepIn(count: number, from: number, by: 1 | -1): number {
  if (count === 0) return 0;
  return (from + by + count) % count;
}
