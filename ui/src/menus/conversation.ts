import { copyText } from '../core/clipboard';
import type { MenuItem } from '../core/menu';
import { fullPath } from './files';

/**
 * What a right click offers in the conversation: on what the user said, on an
 * answer, on a step of the agent's work, and on a file named in any of them.
 * The selected text, a link out of the app and a block of code get their
 * items wherever they are (see `general`); the box the message is typed in
 * keeps the system's menu, with its spelling and its paste.
 */

type Copy = (text: string) => unknown;

/** What is said in one entry of the conversation, copied as it was written: an answer keeps its Markdown. */
export function saidItems(what: 'message' | 'answer' | 'note', text: string, copy: Copy = copyText): MenuItem[] {
  if (text.trim() === '') return [];
  return [{ group: 'clipboard', label: `Copy the ${what}`, run: () => copy(text) }];
}

/** True for a path inside the task's folder, which is what the editor can open. */
export const inFolder = (path: string): boolean => path !== '' && !/^([a-zA-Z]:)?[\\/]/.test(path);

/**
 * A file named in the conversation: opened in the editor when it is a file of the task, and its
 * path copied. One that is `gone` (deleted, or known by another name now) is not there to open.
 */
export function fileItems(
  file: { path: string; line?: number },
  cwd: string,
  does: { open: (path: string, line?: number) => void; copy?: Copy },
  gone = false,
): MenuItem[] {
  const copy = does.copy ?? copyText;
  if (!inFolder(file.path)) {
    return [{ group: 'clipboard', label: 'Copy the path', run: () => copy(file.path) }];
  }
  return [
    ...(gone
      ? []
      : [{ group: 'open', label: 'Open the file', run: () => does.open(file.path, file.line) } satisfies MenuItem]),
    { group: 'clipboard', label: 'Copy the path', run: () => copy(fullPath(cwd, file.path)) },
    { group: 'clipboard', label: 'Copy the path from the project', run: () => copy(file.path) },
  ];
}

/** A step of the agent's work: the file it was about, or the command it ran. */
export function stepItems(
  step: { path: string | null; title: string; toolKind: string },
  cwd: string,
  does: { open: (path: string, line?: number) => void; copy?: Copy },
): MenuItem[] {
  const copy = does.copy ?? copyText;
  if (step.path) return fileItems({ path: step.path }, cwd, does);
  const what = step.toolKind === 'execute' ? 'command' : 'line';
  return step.title.trim() === ''
    ? []
    : [{ group: 'clipboard', label: `Copy the ${what}`, run: () => copy(step.title) }];
}

/** A file and, if named, a line of it. */
export type FileRef = { path: string; line?: number };

/** The file a link in an answer leads to, when the click was on such a link. `read` tells a file from other text. */
export function fileLinkAt(target: EventTarget | null, read: (text: string) => FileRef | null): FileRef | null {
  const link = target instanceof Element ? target.closest('a.file-link') : null;
  const href = link?.getAttribute('href');
  if (!href) return null;
  try {
    return read(decodeURI(href));
  } catch {
    return read(href);
  }
}
