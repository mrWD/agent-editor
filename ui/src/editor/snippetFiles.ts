/**
 * A file of snippets, as VS Code writes one (`*.code-snippets`), read into
 * the snippets it holds.
 *
 * Such a file is JSON written by hand: it has comments, and a comma after
 * the last entry more often than not. It is read with both. Each entry has
 * a name, what is typed for it (`prefix`, one or several), its text (`body`,
 * one piece or a list of lines), and may say the languages it is for
 * (`scope`, parted by commas; left out, it is for every language) and what
 * it is (`description`).
 *
 * A file that is broken does not take the editor's snippets with it. Where
 * the file cannot be read as JSON, the line and the column are said and the
 * file gives nothing; an entry that is not a snippet is named and left out,
 * and the entries around it are read.
 */

/** A snippet as it is written, before it is fitted to a file: its gaps and words are read when it is offered. */
export type WrittenSnippet = {
  /** What is typed for it. Several spellings name the same snippet. */
  typed: string[];
  /** The text, as VS Code writes one: `$1`, `${1:name}`, `$0`, `$TM_FILENAME`. */
  text: string;
  /** The languages it is offered in, by the names VS Code gives them ("python"). `null`: every language. */
  languages: string[] | null;
  /** What it is, in a few words: shown beside the list. */
  about?: string;
};

/** Something wrong in a file of snippets, said so that it can be found. */
export type FileProblem = { path: string; line: number | null; text: string };

class NotJson extends Error {
  constructor(
    public what: string,
    public at: number,
  ) {
    super(what);
  }
}

/**
 * Reads JSON with comments and with commas after the last entry. Throws `NotJson`, with the place,
 * for anything else. Exported for tests.
 */
export function readLooseJson(text: string): unknown {
  let at = 0;
  const no = (what: string): never => {
    throw new NotJson(what, at);
  };
  /** Goes past spaces and comments. */
  const space = () => {
    for (;;) {
      if (/\s/.test(text[at] ?? '') || text[at] === '﻿') {
        at += 1;
      } else if (text.startsWith('//', at)) {
        const end = text.indexOf('\n', at);
        at = end < 0 ? text.length : end;
      } else if (text.startsWith('/*', at)) {
        const end = text.indexOf('*/', at + 2);
        if (end < 0) no('A comment that starts with /* is not closed');
        at = end + 2;
      } else {
        return;
      }
    }
  };
  const string = (): string => {
    const from = at;
    at += 1;
    while (at < text.length && text[at] !== '"') {
      if (text[at] === '\n') {
        at = from;
        no('A text in quotes is not closed on its line');
      }
      at += text[at] === '\\' ? 2 : 1;
    }
    if (at >= text.length) {
      at = from;
      no('A text in quotes is not closed');
    }
    at += 1;
    try {
      // A tab typed inside the quotes is what its writer meant by it, though JSON asks for \t.
      return JSON.parse(text.slice(from, at).replaceAll('\t', '\\t')) as string;
    } catch {
      at = from;
      return no('This text in quotes has a backslash before a letter that takes none');
    }
  };
  const value = (): unknown => {
    space();
    const letter = text[at];
    if (letter === undefined) return no('The file ends where a value was expected');
    if (letter === '"') return string();
    if (letter === '{') {
      at += 1;
      const object: Record<string, unknown> = {};
      for (;;) {
        space();
        if (text[at] === '}') break;
        if (text[at] !== '"') no('A name in quotes, or }, was expected here');
        const name = string();
        space();
        if (text[at] !== ':') no(`A colon was expected after "${name}"`);
        at += 1;
        object[name] = value();
        space();
        if (text[at] === ',') at += 1;
        else if (text[at] !== '}') no('A comma or } was expected here');
      }
      at += 1;
      return object;
    }
    if (letter === '[') {
      at += 1;
      const list: unknown[] = [];
      for (;;) {
        space();
        if (text[at] === ']') break;
        list.push(value());
        space();
        if (text[at] === ',') at += 1;
        else if (text[at] !== ']') no('A comma or ] was expected here');
      }
      at += 1;
      return list;
    }
    const bare = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(at, at + 40));
    if (!bare) return no('A value was expected here: a text in quotes, a number, a list or an entry in braces');
    at += bare[0].length;
    return JSON.parse(bare[0]) as unknown;
  };
  const read = value();
  space();
  if (at < text.length) no('The file goes on after its end');
  return read;
}

/** The line a place of a text is on, counted from 1, and the column there. */
function placeOf(text: string, at: number): { line: number; column: number } {
  const before = text.slice(0, at);
  const line = before.split('\n').length;
  return { line, column: at - before.lastIndexOf('\n') };
}

/** The line an entry of the file starts on: where its name stands as a name. */
function lineOfEntry(text: string, name: string): number | null {
  const at = text.indexOf(`${JSON.stringify(name)}`);
  return at < 0 ? null : placeOf(text, at).line;
}

const isText = (value: unknown): value is string => typeof value === 'string';

/**
 * The snippets of one file, and what is wrong in it. `path` is the file's, for the problems.
 */
export function readSnippetFile(path: string, text: string): { snippets: WrittenSnippet[]; problems: FileProblem[] } {
  let read: unknown;
  try {
    read = readLooseJson(text);
  } catch (error) {
    if (!(error instanceof NotJson)) throw error;
    const { line, column } = placeOf(text, error.at);
    return { snippets: [], problems: [{ path, line, text: `${error.what} (line ${line}, column ${column}).` }] };
  }
  if (typeof read !== 'object' || read === null || Array.isArray(read)) {
    const text = 'A file of snippets is a list of named entries in braces.';
    return { snippets: [], problems: [{ path, line: 1, text }] };
  }
  const snippets: WrittenSnippet[] = [];
  const problems: FileProblem[] = [];
  for (const [name, entry] of Object.entries(read)) {
    const wrong = (what: string) => problems.push({ path, line: lineOfEntry(text, name), text: `"${name}" ${what}` });
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      wrong('is not a snippet: an entry in braces with "prefix" and "body" was expected.');
      continue;
    }
    const { prefix, body, scope, description } = entry as Record<string, unknown>;
    const typed = (Array.isArray(prefix) ? prefix : [prefix]).filter(isText).filter((one) => one.trim() !== '');
    if (typed.length === 0) {
      wrong('has no "prefix": that is what is typed for it.');
      continue;
    }
    const lines = Array.isArray(body) ? body : [body];
    if (lines.length === 0 || !lines.every(isText) || lines.join('').trim() === '') {
      wrong('has no "body": that is its text, one piece or a list of lines.');
      continue;
    }
    const languages = isText(scope)
      ? scope
          .split(',')
          .map((one) => one.trim().toLowerCase())
          .filter((one) => one !== '')
      : [];
    const about = isText(description) ? description : Array.isArray(description) ? description.join(' ') : name;
    snippets.push({
      typed: typed.map((one) => one.trim()),
      text: lines.join('\n'),
      languages: languages.length > 0 ? languages : null,
      about: about.trim() === '' ? name : about,
    });
  }
  return { snippets, problems };
}
