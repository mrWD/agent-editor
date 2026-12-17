import { describe, expect, it } from 'vitest';
import { isSnippetPath, readHanded, touchesSnippets } from './projectSnippets';

describe('isSnippetPath', () => {
  it('knows the files of snippets of a project, and the folders they are in', () => {
    for (const path of ['.vscode/team.code-snippets', '.agent-editor/ours.code-snippets', '.vscode', '.agent-editor']) {
      expect(isSnippetPath(path), path).toBe(true);
    }
    for (const path of ['.vscode/settings.json', 'docs/team.code-snippets', '.vscode/more/a.code-snippets', 'src']) {
      expect(isSnippetPath(path), path).toBe(false);
    }
  });
});

describe('touchesSnippets', () => {
  it('says whether what happened in the folder of a task can have changed its snippets', () => {
    expect(touchesSnippets({ paths: ['src/a.ts', '.vscode/team.code-snippets'] })).toBe(true);
    // The whole folder was made, renamed or removed.
    expect(touchesSnippets({ paths: [], folders: ['', '.vscode'] })).toBe(true);
    expect(touchesSnippets({ paths: [], all: true })).toBe(true);
    expect(touchesSnippets({ paths: ['src/a.ts'], folders: ['src'] })).toBe(false);
    expect(touchesSnippets({})).toBe(false);
  });
});

describe('readHanded', () => {
  it('reads the snippets of every file, and keeps what is wrong in one from taking the others along', () => {
    const read = readHanded([
      { path: '.vscode/a.code-snippets', text: '{ "A": { "prefix": "aa", "body": "1" } }' },
      { path: '.vscode/broken.code-snippets', text: '{ "B": { "prefix": "bb" "body": "2" } }' },
      { path: '.vscode/large.code-snippets', problem: 'This file is larger than 512 KB and was not read' },
      { path: '.agent-editor/c.code-snippets', text: '{ "C": { "prefix": "cc", "body": "3" }, "D": {} }' },
    ]);
    expect(read.snippets.map((snippet) => snippet.typed[0])).toEqual(['aa', 'cc']);
    expect(read.problems).toEqual([
      { path: '.vscode/broken.code-snippets', line: 1, text: 'A comma or } was expected here (line 1, column 25).' },
      { path: '.vscode/large.code-snippets', line: null, text: 'This file is larger than 512 KB and was not read' },
      { path: '.agent-editor/c.code-snippets', line: 1, text: '"D" has no "prefix": that is what is typed for it.' },
    ]);
  });
});
