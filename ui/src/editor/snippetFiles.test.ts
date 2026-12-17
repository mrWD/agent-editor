import { describe, expect, it } from 'vitest';
import { readLooseJson, readSnippetFile } from './snippetFiles';

const PATH = '.vscode/team.code-snippets';

describe('readLooseJson', () => {
  it('reads JSON as it is written by hand: with comments, and with a comma after the last entry', () => {
    const text = `// The snippets of the team.
{
  /* One
     entry. */
  "a": [1, 2.5, -3e2, true, false, null,], // a list
  "b": { "c": "x // not a comment", },
}
`;
    expect(readLooseJson(text)).toEqual({ a: [1, 2.5, -300, true, false, null], b: { c: 'x // not a comment' } });
  });

  it('reads the escapes of a text in quotes, and a tab typed inside one', () => {
    expect(readLooseJson('"a\\tb\\n\\"c\\" \\u0041 \\\\"')).toBe('a\tb\n"c" A \\');
    expect(readLooseJson('"a\tb"')).toBe('a\tb');
  });

  it('says what is wrong, and where', () => {
    const where = (text: string) => {
      try {
        readLooseJson(text);
      } catch (error) {
        return `${(error as { what: string }).what} @${(error as { at: number }).at}`;
      }
      return 'read';
    };
    expect(where('{ "a": 1 "b": 2 }')).toBe('A comma or } was expected here @9');
    expect(where('{ a: 1 }')).toBe('A name in quotes, or }, was expected here @2');
    expect(where('{ "a" 1 }')).toBe('A colon was expected after "a" @6');
    expect(where('[1 2]')).toBe('A comma or ] was expected here @3');
    expect(where('{ "a": "one\ntwo" }')).toBe('A text in quotes is not closed on its line @7');
    expect(where('{ "a": "one')).toBe('A text in quotes is not closed @7');
    expect(where('{ "a": ')).toBe('The file ends where a value was expected @7');
    expect(where('{ "a": yes }')).toMatch(/^A value was expected here/);
    expect(where('{} {}')).toBe('The file goes on after its end @3');
    expect(where('/* open')).toBe('A comment that starts with /* is not closed @0');
    expect(where('"a\\qb"')).toBe('This text in quotes has a backslash before a letter that takes none @0');
  });
});

describe('readSnippetFile', () => {
  it('reads the snippets of a file written for VS Code', () => {
    const text = `{
  // What the team logs with.
  "Log a value": {
    "scope": "javascript,typescript",
    "prefix": "lg",
    "body": ["console.log('$1:', $1);", "$0"],
    "description": "Log a value with its name",
  },
  "Header": {
    "prefix": ["hdr", "header"],
    "body": "// $TM_FILENAME",
  },
}`;
    const { snippets, problems } = readSnippetFile(PATH, text);
    expect(problems).toEqual([]);
    expect(snippets).toEqual([
      {
        typed: ['lg'],
        text: "console.log('$1:', $1);\n$0",
        languages: ['javascript', 'typescript'],
        about: 'Log a value with its name',
      },
      // No scope: every language. No description: called by its name.
      { typed: ['hdr', 'header'], text: '// $TM_FILENAME', languages: null, about: 'Header' },
    ]);
  });

  it('reads the names of languages without regard to case and spaces', () => {
    const { snippets } = readSnippetFile(PATH, '{ "A": { "scope": " Python , ", "prefix": "a", "body": "x" } }');
    expect(snippets[0]!.languages).toEqual(['python']);
  });

  it('leaves out an entry that is no snippet, says which and where, and reads the entries around it', () => {
    const text = `{
  "First": { "prefix": "one", "body": "1" },
  "No letters": { "body": "x" },
  "No text": { "prefix": "nt", "body": [] },
  "Not an entry": "text",
  "Numbers": { "prefix": 5, "body": "x" },
  "Last": { "prefix": "two", "body": "2" }
}`;
    const { snippets, problems } = readSnippetFile(PATH, text);
    expect(snippets.map((snippet) => snippet.typed[0])).toEqual(['one', 'two']);
    expect(problems).toEqual([
      { path: PATH, line: 3, text: '"No letters" has no "prefix": that is what is typed for it.' },
      { path: PATH, line: 4, text: '"No text" has no "body": that is its text, one piece or a list of lines.' },
      {
        path: PATH,
        line: 5,
        text: '"Not an entry" is not a snippet: an entry in braces with "prefix" and "body" was expected.',
      },
      { path: PATH, line: 6, text: '"Numbers" has no "prefix": that is what is typed for it.' },
    ]);
  });

  it('gives nothing of a file that is not JSON, and says the line and the column', () => {
    const text = '{\n  "A": { "prefix": "a", "body": "x" }\n  "B": { "prefix": "b", "body": "y" }\n}';
    expect(readSnippetFile(PATH, text)).toEqual({
      snippets: [],
      problems: [{ path: PATH, line: 3, text: 'A comma or } was expected here (line 3, column 3).' }],
    });
  });

  it('says so when the file is something else than named entries', () => {
    expect(readSnippetFile(PATH, '[]').problems[0]!.text).toBe(
      'A file of snippets is a list of named entries in braces.',
    );
    expect(readSnippetFile(PATH, '').problems[0]!.text).toBe(
      'The file ends where a value was expected (line 1, column 1).',
    );
    // An empty list of entries is a file of snippets with none in it.
    expect(readSnippetFile(PATH, '{}')).toEqual({ snippets: [], problems: [] });
  });
});
