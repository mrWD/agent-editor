import { readSnippetFile, type FileProblem, type WrittenSnippet } from '../editor/snippetFiles';
import { core } from './client';

/**
 * The snippets a project brings with it, so a team shares them: the files
 * `*.code-snippets` in `.vscode` (where VS Code keeps them) and in
 * `.agent-editor` (this editor's own, in the same form), at the top of the
 * task's folder. The core finds the files; they are read here.
 */

/** The snippets of a project, and what is wrong in its files of snippets. */
export type ProjectSnippets = { snippets: WrittenSnippet[]; problems: FileProblem[] };

/** A file of snippets as the core hands it over: with its text, or with why it was not read. */
type Handed = { path: string; text?: string; problem?: string };

/** Whether a path is a file of snippets of a project, or one of the folders such files are in. */
export function isSnippetPath(path: string): boolean {
  return /^\.(?:vscode|agent-editor)(?:\/[^/]+\.code-snippets)?$/i.test(path);
}

/** Whether what happened in a task's folder can have changed the snippets of its project. */
export function touchesSnippets(batch: { paths?: string[]; folders?: string[]; all?: boolean }): boolean {
  return batch.all === true || [...(batch.paths ?? []), ...(batch.folders ?? [])].some(isSnippetPath);
}

/** The files the core handed over, read: the snippets of all of them, and the problems of each. Exported for tests. */
export function readHanded(files: Handed[]): ProjectSnippets {
  const all: ProjectSnippets = { snippets: [], problems: [] };
  for (const file of files) {
    if (file.text === undefined) {
      all.problems.push({ path: file.path, line: null, text: file.problem ?? 'This file could not be read.' });
      continue;
    }
    const read = readSnippetFile(file.path, file.text);
    all.snippets.push(...read.snippets);
    all.problems.push(...read.problems);
  }
  return all;
}

/** The snippets of the project a task works in. A core that knows nothing of them answers with none. */
export async function readProjectSnippets(taskId: string): Promise<ProjectSnippets> {
  try {
    const { files } = await core.request<{ files: Handed[] }>('snippets.project', { taskId });
    return readHanded(files);
  } catch {
    // An older core, or a task whose folder is gone: the editor's own abbreviations are all there are.
    return { snippets: [], problems: [] };
  }
}
