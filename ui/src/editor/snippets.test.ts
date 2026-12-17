import { CompletionContext } from '@codemirror/autocomplete';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { yaml } from '@codemirror/lang-yaml';
import { ensureSyntaxTree, StreamLanguage } from '@codemirror/language';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { EditorState, type Extension } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { abbreviationKindOf, abbreviations, abbreviationSource, asWritten } from './abbreviations';
import type { WrittenSnippet } from './snippetFiles';
import { languageName, SNIPPET_LANGUAGES, snippetLanguagesOf } from './snippetLanguages';
import {
  skeletonNameOf,
  skeletonOf,
  snippetMayStand,
  snippetOffers,
  snippets,
  snippetsOf,
  snippetSource,
  writtenOf,
  type OwnSnippet,
} from './snippets';

/** A file with the caret where `|` stands in the text, read to its end. */
function fileAt(text: string, extensions: Extension): { state: EditorState; pos: number } {
  const pos = text.indexOf('|');
  const state = EditorState.create({ doc: text.replace('|', ''), extensions });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return { state: state.update({}).state, pos };
}

const one = (typed: string | string[], text: string, languages: string[] | null = null): WrittenSnippet => ({
  typed: [typed].flat(),
  text,
  languages,
});

const OWN: OwnSnippet[] = [
  { typed: 'todo', text: '// TODO(${1:who}): $0', language: 'typescript' },
  { typed: 'todo', text: '# TODO(${1:who}): $0', language: 'python' },
  { typed: 'sig', text: 'Regards, $TM_FILENAME_BASE', language: null },
  { typed: 'def', text: 'def ${1:name}(self):\n    $0', language: 'python' },
  { typed: 'note', text: '> **Note** $0', language: 'markdown' },
];
const PROJECT: WrittenSnippet[] = [
  {
    typed: ['lg', 'log'],
    text: "console.log('$1:', $1);",
    languages: ['javascript', 'typescript'],
    about: 'Log a value',
  },
  { typed: ['todo'], text: '// TODO: $0', languages: ['typescript'], about: 'The todo of the project' },
];

/** What is offered at the caret of a file, with the snippets of Settings and of the project. */
const offered = (path: string, text: string, language: Extension, explicit = false, on = true) => {
  const { state, pos } = fileAt(text, [language, snippets(path, on, OWN, PROJECT, 'tab')]);
  return snippetSource(new CompletionContext(state, pos, explicit));
};

describe('snippetLanguagesOf', () => {
  it('names the language of a file as VS Code does, by the name of the file', () => {
    expect(snippetLanguagesOf('src/app.ts')).toEqual(['typescript']);
    expect(snippetLanguagesOf('shop/models.PY')).toEqual(['python']);
    expect(snippetLanguagesOf('Dockerfile')).toEqual(['dockerfile']);
    expect(snippetLanguagesOf('deploy/Dockerfile.dev')).toEqual(['dockerfile']);
    expect(snippetLanguagesOf('.github/workflows/ci.yml')).toEqual(['yaml']);
    expect(snippetLanguagesOf('templates/page.html.j2')).toEqual(['jinja']);
    expect(snippetLanguagesOf('LICENSE')).toEqual([]);
  });

  it('counts a file of TSX or JSX as TypeScript or JavaScript too', () => {
    expect(snippetLanguagesOf('src/App.tsx')).toEqual(['typescriptreact', 'typescript']);
    expect(snippetLanguagesOf('src/App.jsx')).toEqual(['javascriptreact', 'javascript']);
  });

  it('has a name for each language that can be chosen, and gives back a name it does not know', () => {
    expect(SNIPPET_LANGUAGES.map((language) => language.name)).toContain('TypeScript');
    expect(SNIPPET_LANGUAGES.every((language) => !language.id.endsWith('react'))).toBe(true);
    expect(languageName('shellscript')).toBe('Shell');
    expect(languageName('haskell')).toBe('haskell');
  });
});

describe('snippetsOf', () => {
  const all = [one('a', 'A'), one('b', 'B', ['python']), one('c', 'C', ['markdown']), one('d', 'D', ['typescript'])];
  const typed = (path: string, plain = false) => snippetsOf(path, plain, all).map((snippet) => snippet.typed[0]);

  it('gives a file the snippets of its language and those for every language', () => {
    expect(typed('shop/models.py')).toEqual(['a', 'b']);
    expect(typed('src/App.tsx')).toEqual(['a', 'd']);
    expect(typed('main.go')).toEqual(['a']);
  });

  it('keeps the snippets for every language out of Markdown and plain text, and offers what names them', () => {
    expect(typed('README.md')).toEqual(['c']);
    expect(typed('notes.txt', true)).toEqual([]);
    expect(typed('LICENSE', true)).toEqual([]);
  });
});

describe('snippetOffers', () => {
  const written = [
    one('todo', '1'),
    one(['def', 'async def'], '2'),
    one('!', '3'),
    one('@test', '4'),
    one('todo', '5'),
  ];
  const found = (before: string) => {
    const { from, found } = snippetOffers(before, written);
    return found.length === 0 ? null : { from, texts: found.map((snippet) => snippet.text) };
  };

  it('finds the snippets whose letters end the text before the caret, each one of them', () => {
    expect(found('todo')).toEqual({ from: 0, texts: ['1', '5'] });
    expect(found('    x = todo')).toEqual({ from: 8, texts: ['1', '5'] });
    expect(found('call(todo')).toEqual({ from: 5, texts: ['1', '5'] });
  });

  it('takes the most letters where two spellings fit', () => {
    expect(found('async def')).toEqual({ from: 0, texts: ['2'] });
    expect(found('  def')).toEqual({ from: 2, texts: ['2'] });
  });

  it('finds none in the tail of a longer name, after a dot, or before the letters are all there', () => {
    expect(found('mytodo')).toBeNull();
    expect(found('list.todo')).toBeNull();
    expect(found('$todo')).toBeNull();
    expect(found('tod')).toBeNull();
    expect(found('todo ')).toBeNull();
    expect(found('')).toBeNull();
  });

  it('takes a mark for a snippet after a space or where something opens, not at the end of a word', () => {
    expect(found('!')).toEqual({ from: 0, texts: ['3'] });
    expect(found('  @test')).toEqual({ from: 2, texts: ['4'] });
    expect(found('(@test')).toEqual({ from: 1, texts: ['4'] });
    expect(found('Hello!')).toBeNull();
    expect(found('user@test')).toBeNull();
  });
});

describe('snippetMayStand', () => {
  const may = (text: string, language: Extension, plain = false) => {
    const { state, pos } = fileAt(text, language);
    return snippetMayStand(state, pos, plain);
  };

  it('lets a snippet stand in code, and not in a text in quotes, a comment or a tag', () => {
    expect(may('const a = 1;\ntodo|', javascript())).toBe(true);
    expect(may("const a = 'todo|';", javascript())).toBe(false);
    expect(may('const a = `todo|`;', javascript())).toBe(false);
    expect(may('// todo|', javascript())).toBe(false);
    expect(may('# todo|', python())).toBe(false);
    expect(may('<p>todo|</p>', html())).toBe(true);
    expect(may('<p todo|></p>', html())).toBe(false);
    expect(may('<a href="todo|"></a>', html())).toBe(false);
    expect(may('<!-- todo| -->', html())).toBe(false);
    expect(may('name: todo|', yaml())).toBe(true);
    expect(may('# todo|', yaml())).toBe(false);
  });

  it('waits for the language of a file, and asks nothing of a file that has none', () => {
    expect(may('todo|', [])).toBe(false);
    expect(may('todo|', [], true)).toBe(true);
  });
});

describe('snippetSource', () => {
  it('offers the snippets written in Settings before those of the project, each with what it becomes', () => {
    const list = offered('src/app.ts', 'const a = 1;\n  todo|', javascript({ typescript: true }));
    expect(list).toMatchObject({ from: 15, to: 19, filter: false });
    expect(list!.options.map((option) => [option.label, option.detail])).toEqual([
      ['todo', '// TODO(who):'],
      ['todo', '// TODO:'],
    ]);
  });

  it('offers a snippet under any of its spellings, in the languages it names, with what its file says of it', () => {
    const list = offered('src/App.tsx', 'log|', javascript({ typescript: true, jsx: true }));
    expect(list!.options.map((option) => [option.label, option.detail])).toEqual([['log', "console.log(':', );"]]);
    expect(offered('shop/models.py', 'lg|', python())).toBeNull();
  });

  it('fills in the words about the file when the snippet is offered', () => {
    const list = offered('shop/models.py', 'sig|', python());
    expect(list!.options[0]).toMatchObject({ label: 'sig', detail: 'Regards, models' });
  });

  it('offers nothing in a text in quotes or a comment, and a snippet for every language not in Markdown', () => {
    expect(offered('src/app.ts', "const a = 'todo|';", javascript({ typescript: true }))).toBeNull();
    expect(offered('shop/models.py', '# todo|', python())).toBeNull();
    expect(offered('README.md', 'sig|', markdown())).toBeNull();
    // One that names Markdown was asked for there by name.
    expect(offered('README.md', 'note|', markdown())!.options[0]).toMatchObject({
      label: 'note',
      detail: '> **Note**',
    });
  });

  it('offers nothing when abbreviations are turned off in Settings', () => {
    expect(offered('src/app.ts', 'todo|', javascript({ typescript: true }), false, false)).toBeNull();
    expect(offered('Dockerfile', '|', StreamLanguage.define(dockerFile), true, false)).toBeNull();
  });

  it('takes the place of a statement of the editor under the same letters', async () => {
    const { state, pos } = fileAt('class A:\n    def|', [
      python(),
      abbreviations(abbreviationKindOf('shop/models.py'), true),
      snippets('shop/models.py', true, OWN, PROJECT, 'tab'),
    ]);
    const context = new CompletionContext(state, pos, false);
    expect(snippetSource(context)!.options.map((option) => option.detail)).toEqual(['def name(self): …']);
    expect(await abbreviationSource(context)).toBeNull();
    // Without one of the user's own, the editor's stands.
    const alone = fileAt('def|', [python(), abbreviations('python', true), snippets('a.py', true, [], [], 'tab')]);
    expect(await abbreviationSource(new CompletionContext(alone.state, alone.pos, false))).not.toBeNull();
  });

  it('indents a snippet written with spaces in Settings by steps, as the file is indented', () => {
    expect(writtenOf(OWN)[3]).toEqual({ typed: ['def'], text: 'def ${1:name}(self):\n\t$0', languages: ['python'] });
  });
});

describe('the skeleton of an empty file', () => {
  it('knows a Dockerfile and a workflow by their names and places', () => {
    for (const path of ['Dockerfile', 'api/Dockerfile.dev', 'docker/web.dockerfile', 'DOCKERFILE']) {
      expect(asWritten(skeletonOf(path)!.text), path).toMatch(/^FROM image:tag\n/);
    }
    for (const path of ['.github/workflows/ci.yml', 'site/.github/workflows/deploy.yaml']) {
      expect(asWritten(skeletonOf(path)!.text), path).toMatch(/^name: CI\n\non:\n\tpush:/);
    }
    for (const path of ['docker-compose.yml', '.github/dependabot.yml', '.github/workflows/README.md', 'ci.yml']) {
      expect(skeletonOf(path), path).toBeNull();
    }
  });

  it('says what an empty file can start as, a page among them', () => {
    expect(skeletonNameOf('Dockerfile')).toBe('a Dockerfile');
    expect(skeletonNameOf('.github/workflows/ci.yml')).toBe('a workflow');
    expect(skeletonNameOf('site/index.html')).toBe('a page');
    expect(skeletonNameOf('templates/page.html.j2')).toBe('a page');
    expect(skeletonNameOf('roles/web/site.yml.j2')).toBeNull();
    expect(skeletonNameOf('src/app.ts')).toBeNull();
  });

  it('offers the skeleton in an empty file when suggestions are asked for, and for ! alone', () => {
    const docker = StreamLanguage.define(dockerFile);
    const asked = offered('Dockerfile', '|', docker, true);
    expect(asked).toMatchObject({ from: 0, to: 0, filter: false });
    expect(asked!.options.map((option) => [option.label, option.detail])).toEqual([['!', 'FROM image:tag …']]);
    expect(offered('Dockerfile', '!|', docker)).toMatchObject({ from: 0, to: 1 });
    expect(offered('Dockerfile', '\n  !|\n', docker)).toMatchObject({ from: 3, to: 4 });
    const workflow = offered('.github/workflows/ci.yml', '!|', yaml());
    expect(workflow!.options[0]).toMatchObject({ label: '!', detail: 'name: CI …' });
  });

  it('offers no skeleton by itself, in a file that has text, or in a file of another kind', () => {
    const docker = StreamLanguage.define(dockerFile);
    expect(offered('Dockerfile', '|', docker)).toBeNull();
    expect(offered('Dockerfile', 'FROM alpine\n|', docker, true)).toBeNull();
    expect(offered('Dockerfile', 'FROM alpine\n!|', docker)).toBeNull();
    expect(offered('docker-compose.yml', '!|', yaml())).toBeNull();
  });

  it('writes a workflow that is indented by steps, so it is YAML in a file of any indentation', () => {
    const lines = skeletonOf('.github/workflows/ci.yml')!.text.split('\n');
    expect(lines.every((line) => !line.startsWith(' '))).toBe(true);
    expect(lines).toContain('\t\t\t- uses: actions/checkout@${5:v4}');
  });

  it('offers the skeleton of a page in an empty page when suggestions are asked for', async () => {
    const page = (text: string, explicit: boolean) => {
      const { state, pos } = fileAt(text, [html(), abbreviations('html', true)]);
      return abbreviationSource(new CompletionContext(state, pos, explicit));
    };
    const asked = await page('|', true);
    expect(asked).toMatchObject({ from: 0, to: 0, filter: false });
    expect(asked!.options[0]).toMatchObject({ label: '!', detail: '<!DOCTYPE html> …' });
    expect(await page('|', false)).toBeNull();
    expect(await page('<p></p>\n|', true)).toBeNull();
  });
});
