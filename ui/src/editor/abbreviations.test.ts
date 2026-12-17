import { CompletionContext } from '@codemirror/autocomplete';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { ensureSyntaxTree, StreamLanguage } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import * as emmet from 'emmet';
import { describe, expect, it } from 'vitest';
import {
  abbreviationKindOf,
  abbreviations,
  abbreviationSource,
  asWritten,
  emmetOffer,
  inShort,
  inTemplateMark,
  placeAt,
  statementOffer,
  type AbbreviationKind,
  type Place,
} from './abbreviations';

/**
 * A file with the caret where `|` stands in the text, read to its end. A new file is read for a
 * moment only; what is read after that reaches the file with its next change, which here changes nothing.
 */
function fileAt(text: string, extensions: Extension): { state: EditorState; pos: number } {
  const pos = text.indexOf('|');
  const state = EditorState.create({ doc: text.replace('|', ''), extensions });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return { state: state.update({}).state, pos };
}

const placeIn = (text: string, extensions: Extension, kind: AbbreviationKind): Place | null => {
  const { state, pos } = fileAt(text, extensions);
  return placeAt(state, pos, kind);
};

const MARKUP: Place = { what: 'markup', syntax: 'html' };
const STYLES: Place = { what: 'stylesheet', syntax: 'css' };
const SCRIPT: Place = { what: 'code', language: 'script' };

describe('abbreviationKindOf', () => {
  it('knows the files abbreviations are offered in, by their endings', () => {
    expect(abbreviationKindOf('site/index.html')).toBe('html');
    expect(abbreviationKindOf('src/App.vue')).toBe('html');
    expect(abbreviationKindOf('src/App.tsx')).toBe('jsx');
    expect(abbreviationKindOf('src/app.ts')).toBe('script');
    expect(abbreviationKindOf('styles/site.CSS')).toBe('css');
    expect(abbreviationKindOf('styles/site.scss')).toBe('scss');
    expect(abbreviationKindOf('shop/models.py')).toBe('python');
  });

  it('takes a template of a page for markup, and a template of anything else for no place of tags', () => {
    for (const path of [
      'page.jinja',
      'page.jinja2',
      'page.j2',
      'base.djhtml',
      'show.erb',
      'show.html.erb',
      'a.html.j2',
    ]) {
      expect(abbreviationKindOf(`templates/${path}`), path).toBe('template');
    }
    for (const path of ['site.yml.j2', 'nginx.conf.j2', 'mail.text.erb', 'app.js.erb']) {
      expect(abbreviationKindOf(`templates/${path}`), path).toBeNull();
    }
  });

  it('offers none in Markdown, in plain text, or in a file of a language it has none for', () => {
    for (const path of ['README.md', 'notes.txt', 'Dockerfile', 'main.go', 'data.json']) {
      expect(abbreviationKindOf(path)).toBeNull();
    }
  });
});

describe('placeAt', () => {
  it('takes the text of a page for the place of tags', () => {
    expect(placeIn('!|', html(), 'html')).toEqual(MARKUP);
    expect(placeIn('<body>\n  ul>li*3|\n</body>', html(), 'html')).toEqual(MARKUP);
    expect(placeIn('<p>Some words div.card|</p>', html(), 'html')).toEqual(MARKUP);
  });

  it('offers nothing inside a tag, in the value of an attribute, or in a comment of a page', () => {
    expect(placeIn('<div cl|></div>', html(), 'html')).toBeNull();
    expect(placeIn('<a href="ul>li|"></a>', html(), 'html')).toBeNull();
    expect(placeIn('<!-- ul>li*3| -->', html(), 'html')).toBeNull();
  });

  it('takes the text of a template for the place of tags, and not what is inside a mark of its language', () => {
    const TEMPLATE: Place = { what: 'markup', syntax: 'html', template: true };
    expect(placeIn('{% block body %}\n  ul>li*3|\n{% endblock %}', html(), 'template')).toEqual(TEMPLATE);
    expect(placeIn('<ul>\n{% for item in items %}li|{% endfor %}\n</ul>', html(), 'template')).toEqual(TEMPLATE);
    expect(placeIn('<p>{{ user.name }} div|</p>', html(), 'template')).toEqual(TEMPLATE);
    expect(placeIn('<% if admin %>\n  div.card|\n<% end %>', html(), 'template')).toEqual(TEMPLATE);
    expect(placeIn('{% for li|', html(), 'template')).toBeNull();
    expect(placeIn('<p>{{ user.div| }}</p>', html(), 'template')).toBeNull();
    expect(placeIn('{# ul>li*3| #}', html(), 'template')).toBeNull();
    expect(placeIn('<%= link|', html(), 'template')).toBeNull();
    expect(placeIn('<div cl|></div>', html(), 'template')).toBeNull();
    // A page that is no template has no such marks: braces there are text.
    expect(placeIn('{{ div|', html(), 'html')).toEqual(MARKUP);
  });

  it('tells whether the last mark of a template that was opened is still open', () => {
    expect(inTemplateMark('{% if a %} text ')).toBe(false);
    expect(inTemplateMark('{% if a %} {{ b')).toBe(true);
    expect(inTemplateMark('<p>{{ a }}</p> <% c')).toBe(true);
    expect(inTemplateMark('<p>{{ a }}</p> <% c %>')).toBe(false);
    expect(inTemplateMark('plain text')).toBe(false);
  });

  it('reads the style and the script of a page as the languages they are', () => {
    expect(placeIn('<style>\n  a {\n    m10|\n  }\n</style>', html(), 'html')).toEqual(STYLES);
    expect(placeIn('<style>\n  m10|\n</style>', html(), 'html')).toBeNull();
    expect(placeIn('<script>\n  clg|\n</script>', html(), 'html')).toEqual(SCRIPT);
    expect(placeIn('<script>\n  const a = "clg|";\n</script>', html(), 'html')).toBeNull();
  });

  it('takes a block of a style sheet for the place of properties, and nothing outside one', () => {
    expect(placeIn('a {\n  m10|\n}', css(), 'css')).toEqual(STYLES);
    expect(placeIn('m10|', css(), 'css')).toBeNull();
    expect(placeIn('a {\n  content: "m10|";\n}', css(), 'css')).toBeNull();
    expect(placeIn('a {\n  /* m10| */\n}', css(), 'css')).toBeNull();
  });

  it('counts braces in a style sheet the editor only colours', async () => {
    const { sCSS } = await import('@codemirror/legacy-modes/mode/css');
    const scss = StreamLanguage.define(sCSS);
    expect(placeIn('.card {\n  .title {\n    df|\n  }\n}', scss, 'scss')).toEqual({
      what: 'stylesheet',
      syntax: 'scss',
    });
    expect(placeIn('.card {\n  color: red;\n}\ndf|', scss, 'scss')).toBeNull();
    expect(placeIn('.card {\n  // df|\n}', scss, 'scss')).toBeNull();
  });

  it('takes the text between the tags of JSX for the place of tags, and the rest of the file for JavaScript', () => {
    const tsx = javascript({ jsx: true, typescript: true });
    expect(placeIn('const a = (\n  <main>\n    div.card|\n  </main>\n);', tsx, 'jsx')).toEqual({
      what: 'markup',
      syntax: 'jsx',
    });
    expect(placeIn('clg|\nconst a = <main />;', tsx, 'jsx')).toEqual(SCRIPT);
    expect(placeIn('const a = <main cl|></main>;', tsx, 'jsx')).toBeNull();
    expect(placeIn('const a = <main title="div.card|"></main>;', tsx, 'jsx')).toBeNull();
  });

  it('offers statements in code, and nothing in a text in quotes or in a comment', () => {
    expect(placeIn('def|', python(), 'python')).toEqual({ what: 'code', language: 'python' });
    expect(placeIn('x = "def|"', python(), 'python')).toBeNull();
    expect(placeIn('"""\ndef|\n"""', python(), 'python')).toBeNull();
    expect(placeIn('# def|', python(), 'python')).toBeNull();
    expect(placeIn('fn|', javascript(), 'script')).toEqual(SCRIPT);
    expect(placeIn("const a = 'fn|';", javascript(), 'script')).toBeNull();
    expect(placeIn('const a = `\nfn|\n`;', javascript(), 'script')).toBeNull();
    expect(placeIn('// fn|', javascript(), 'script')).toBeNull();
    expect(placeIn('/*\nfn|\n*/', javascript(), 'script')).toBeNull();
  });

  it('offers nothing until the language of a file is there', () => {
    expect(placeIn('def|', [], 'python')).toBeNull();
    expect(placeIn('!|', [], 'html')).toBeNull();
  });
});

describe('statementOffer', () => {
  it('finds a statement of Python by what is typed for it', () => {
    expect(statementOffer('python', 'def')?.text).toBe('def ${1:name}(${2}):\n\t${3:pass}');
    expect(statementOffer('python', 'class')?.text).toBe('class ${1:Name}:\n\t${2:pass}');
    expect(statementOffer('python', 'ifmain')?.text).toBe('if __name__ == "__main__":\n\t${1:main()}');
    expect(statementOffer('python', 'for')?.text).toBe('for ${1:item} in ${2:items}:\n\t${3:pass}');
    expect(statementOffer('python', 'with')?.text).toBe('with ${1:expression} as ${2:name}:\n\t${3:pass}');
    expect(statementOffer('python', 'async def')?.text).toBe('async def ${1:name}(${2}):\n\t${3:pass}');
    expect(statementOffer('python', 'adef')?.text).toBe(statementOffer('python', 'async def')?.text);
  });

  it('finds a statement of JavaScript and TypeScript by what is typed for it', () => {
    expect(statementOffer('script', 'fn')?.text).toBe('function ${1:name}(${2}) {\n\t${3}\n}');
    expect(statementOffer('script', 'afn')?.text).toBe('const ${1:name} = (${2}) => {\n\t${3}\n};');
    expect(statementOffer('script', 'imp')?.text).toBe("import { ${2} } from '${1:module}';");
    expect(statementOffer('script', 'clg')?.text).toBe('console.log(${1});');
    expect(statementOffer('script', 'forof')?.text).toBe('for (const ${1:item} of ${2:items}) {\n\t${3}\n}');
    expect(statementOffer('script', 'for of')?.text).toBe(statementOffer('script', 'forof')?.text);
    expect(statementOffer('script', 'switch')?.text).toContain('switch (${1:value}) {\n\tcase ${2:one}:');
  });

  it('says where in the line the abbreviation stands: after the indentation, up to the caret', () => {
    expect(statementOffer('python', '    def')).toMatchObject({ from: 4, to: 7, typed: 'def' });
    expect(statementOffer('python', '\tasync def')).toMatchObject({ from: 1, to: 10, typed: 'async def' });
  });

  it('finds none where the abbreviation is not all there is on the line, or is not typed whole', () => {
    expect(statementOffer('python', 'x = def')).toBeNull();
    expect(statementOffer('python', 'de')).toBeNull();
    expect(statementOffer('python', 'define')).toBeNull();
    expect(statementOffer('python', 'def ')).toBeNull();
    expect(statementOffer('python', '')).toBeNull();
    expect(statementOffer('script', 'return fn')).toBeNull();
    // Each language has its own.
    expect(statementOffer('script', 'def')).toBeNull();
    expect(statementOffer('python', 'clg')).toBeNull();
  });
});

describe('emmetOffer', () => {
  const offer = (line: string, place: Place = MARKUP, column = line.length) =>
    emmetOffer(line, column, place as Exclude<Place, { what: 'code' }>, emmet);

  it('expands ! to the skeleton of a page, with its title as the first gap and its body as the second', () => {
    const page = offer('!')!;
    expect(page).toMatchObject({ from: 0, to: 1, typed: '!' });
    expect(page.text).toBe(
      [
        '<!DOCTYPE html>',
        '<html lang="en">',
        '<head>',
        '\t<meta charset="UTF-8">',
        '\t<meta name="viewport" content="width=device-width, initial-scale=1.0">',
        '\t<title>${5:Document}</title>',
        '</head>',
        '<body>',
        '\t${6}',
        '</body>',
        '</html>',
      ].join('\n'),
    );
  });

  it('expands tags inside and beside one another, with classes, attributes and numbers', () => {
    expect(offer('div.card>h2+p')?.text).toBe('<div class="card">\n\t<h2>${1}</h2>\n\t<p>${2}</p>\n</div>');
    expect(offer('  ul>li*3')).toMatchObject({
      from: 2,
      to: 9,
      text: '<ul>\n\t<li>${1}</li>\n\t<li>${2}</li>\n\t<li>${3}</li>\n</ul>',
    });
    expect(offer('a[href]')?.text).toBe('<a href="${1}">${2}</a>');
    expect(offer('input:email')?.text).toBe('<input type="email" name="${2}" id="${4}">');
    expect(offer('.card')?.text).toBe('<div class="card">${1}</div>');
    expect(offer('<li>span.name')).toMatchObject({ from: 4, text: '<span class="name">${1}</span>' });
  });

  it('writes filler text for lorem and a number of words', () => {
    const text = offer('lorem10')!.text;
    // Emmet puts commas and full stops where it likes, anew each time: the words are what is counted.
    const words = text.replace(/[^\w\s]/g, '').split(/\s+/);
    expect(words).toHaveLength(10);
    expect(words.slice(0, 2)).toEqual(['Lorem', 'ipsum']);
    expect(text).not.toContain('${');
  });

  it('takes the bracket the editor closed after the caret as part of the abbreviation', () => {
    // Typed `a[href`: the editor wrote the closing bracket already, and the caret stands before it.
    expect(offer('a[href]', MARKUP, 6)).toMatchObject({ from: 0, to: 7, text: '<a href="${1}">${2}</a>' });
  });

  it('writes className in JSX, and takes a name with a capital for a component there', () => {
    const jsx: Place = { what: 'markup', syntax: 'jsx' };
    expect(offer('div.card>p', jsx)?.text).toBe('<div className="card">\n\t<p>${1}</p>\n</div>');
    expect(offer('Card.big', jsx)?.text).toBe('<Card className="big">${1}</Card>');
    expect(offer('Card.big')).toBeNull();
  });

  it('offers nothing for a word that names no tag, however much it looks like an abbreviation', () => {
    expect(offer('hello')).toBeNull();
    expect(offer('index.html')).toBeNull();
    expect(offer('e.g')).toBeNull();
    expect(offer('ul>item*3')).toBeNull();
    expect(offer('x')).toBeNull();
  });

  it('takes a mark of a template for as good a start as a tag, and reads the abbreviation from its end', () => {
    const template: Place = { what: 'markup', syntax: 'html', template: true };
    const after = (line: string, place: Place) => emmetOffer(line, line.length, place as never, emmet)?.typed ?? null;
    expect(after('{% block body %}div.card', template)).toBe('div.card');
    expect(after('{{ title }}p', template)).toBe('p');
    expect(after('<% if admin %>ul>li', template)).toBe('ul>li');
    // A line of a template without a mark is read from its start, as a line of any page.
    expect(after('ul>li*2', template)).toBe('ul>li*2');
    expect(after('  div.card', template)).toBe('div.card');
    expect(after('Some words div.card', template)).toBeNull();
  });

  it('offers nothing in the middle of a sentence, or for an abbreviation that is still being typed', () => {
    expect(offer('The main')).toBeNull();
    expect(offer('See style.css')).toBeNull();
    expect(offer('Stop!')).toBeNull();
    expect(offer('div.')).toBeNull();
    expect(offer('ul>')).toBeNull();
    expect(offer('ul>li*')).toBeNull();
    expect(offer('')).toBeNull();
    expect(offer('  ')).toBeNull();
  });

  it('expands the short names of properties in a style sheet', () => {
    expect(offer('  m10', STYLES)).toMatchObject({ from: 2, to: 5, typed: 'm10', text: 'margin: 10px;' });
    expect(offer('df', STYLES)?.text).toBe('display: flex;');
    expect(offer('p10-20', STYLES)?.text).toBe('padding: 10px 20px;');
    expect(offer('a { df', STYLES)?.text).toBe('display: flex;');
    expect(offer('color: red; df', STYLES)?.text).toBe('display: flex;');
    expect(offer('m10', { what: 'stylesheet', syntax: 'scss' })?.text).toBe('margin: 10px;');
    // The gap Emmet leaves the caret in is walked last.
    expect(offer('bgc', STYLES)?.text).toBe('background-color: ${1:#fff};');
    expect(offer('m', STYLES)?.text).toBe('margin: ${1};');
  });

  it('offers nothing for the name of a property written out, an unknown word, or the value of a property', () => {
    expect(offer('color', STYLES)).toBeNull();
    expect(offer('zzz', STYLES)).toBeNull();
    expect(offer('foo', STYLES)).toBeNull();
    expect(offer('  width: m10', STYLES)).toBeNull();
  });
});

describe('what a suggestion says', () => {
  it('shows a piece of code as it reads once taken', () => {
    expect(asWritten('def ${1:name}(${2}):\n\t${3:pass}')).toBe('def name():\n\tpass');
    expect(asWritten('<a href="${1}">${2}</a>')).toBe('<a href=""></a>');
  });

  it('says in one line what an abbreviation becomes', () => {
    expect(inShort('margin: 10px;')).toBe('margin: 10px;');
    expect(inShort('def ${1:name}(${2}):\n\t${3:pass}')).toBe('def name(): …');
    expect(inShort('<ul>\n\t<li>${1}</li>\n</ul>')).toBe('<ul> …');
  });
});

describe('abbreviationSource', () => {
  /** What is offered at the caret of a file of this kind, with abbreviations on or off. */
  const offered = async (text: string, language: Extension, kind: AbbreviationKind | null, on = true) => {
    const { state, pos } = fileAt(text, [language, abbreviations(kind, on)]);
    return abbreviationSource(new CompletionContext(state, pos, false));
  };

  it('offers the abbreviation as the one row of a list that is shown as it is, before every other', async () => {
    const list = await offered('<body>\n  ul>li*3|\n</body>', html(), 'html');
    expect(list).toMatchObject({ from: 9, to: 16, filter: false });
    expect(list!.options).toHaveLength(1);
    expect(list!.options[0]).toMatchObject({ label: 'ul>li*3', detail: '<ul> …' });
    const page = await offered('!|', html(), 'html');
    expect(page!.options[0]).toMatchObject({ label: '!', detail: '<!DOCTYPE html> …' });
  });

  it('offers a statement on a line of its own, and a property in a block of a style sheet', async () => {
    const statement = await offered('class A:\n    def|', python(), 'python');
    expect(statement).toMatchObject({ from: 13, to: 16, filter: false });
    expect(statement!.options[0]).toMatchObject({ label: 'def', detail: 'def name(): …' });
    const property = await offered('a {\n  m10|\n}', css(), 'css');
    expect(property!.options[0]).toMatchObject({ label: 'm10', detail: 'margin: 10px;' });
  });

  it('offers nothing in Markdown, in a text in quotes, or in a comment', async () => {
    expect(await offered('ul>li*3|', markdown(), abbreviationKindOf('README.md'))).toBeNull();
    expect(await offered('!|', markdown(), abbreviationKindOf('README.md'))).toBeNull();
    expect(await offered("const a = 'ul>li*3|';", javascript(), 'script')).toBeNull();
    expect(await offered("const a = '\\\nfn|';", javascript(), 'script')).toBeNull();
    expect(await offered('# def|', python(), 'python')).toBeNull();
    expect(await offered('<!-- ul>li*3| -->', html(), 'html')).toBeNull();
  });

  it('offers nothing when abbreviations are turned off in Settings', async () => {
    expect(await offered('!|', html(), 'html', false)).toBeNull();
    expect(await offered('def|', python(), 'python', false)).toBeNull();
  });
});
