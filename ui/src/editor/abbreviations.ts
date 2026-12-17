import { snippet, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { language, syntaxTree } from '@codemirror/language';
import { Facet, type EditorState, type Extension } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import type expand from 'emmet';
import type { extract, resolveConfig } from 'emmet';
import { templateOf } from './languages';

/**
 * Abbreviations: a few letters that are taken for a whole piece of code.
 * `!` in an HTML file is the skeleton of a page, `ul>li*3` a list of three,
 * `m10` in a style sheet `margin: 10px;` (these are Emmet's, expanded by the
 * Emmet library), and `def` or `clg` a statement of Python or JavaScript with
 * its gaps.
 *
 * Nothing is expanded by itself. What was typed stays as typed; the
 * abbreviation is offered as the first row of the list of suggestions, with
 * what it becomes, and is taken by the key that takes any suggestion. It is
 * offered only where it can be meant: in the text of a page, in a block of a
 * style sheet, at the start of a statement; never in a text in quotes, in a
 * comment, or in Markdown.
 */

/**
 * What a file is, for abbreviations, judged by its name. A `template` is a page with the marks of
 * a template language in it (Jinja, Django, ERB): markup, except inside those marks.
 */
export type AbbreviationKind = 'html' | 'template' | 'jsx' | 'script' | 'css' | 'scss' | 'less' | 'python';

const KINDS: Record<string, AbbreviationKind> = {
  html: 'html',
  htm: 'html',
  vue: 'html',
  svelte: 'html',
  jsx: 'jsx',
  tsx: 'jsx',
  js: 'script',
  mjs: 'script',
  cjs: 'script',
  ts: 'script',
  mts: 'script',
  cts: 'script',
  css: 'css',
  scss: 'scss',
  less: 'less',
  py: 'python',
  pyi: 'python',
};

/** What a file is, for abbreviations; `null` for a file that has none, as Markdown and plain text. */
export function abbreviationKindOf(path: string): AbbreviationKind | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const template = templateOf(name);
  // A template of something that is no page (`site.yml.j2`) has no tags to abbreviate.
  if (template) return template.markup ? 'template' : null;
  return dot > 0 ? (KINDS[name.slice(dot + 1).toLowerCase()] ?? null) : null;
}

/** What can be meant at a place in a file: tags, properties of a style sheet, or a statement of a language. */
export type Place =
  | { what: 'markup'; syntax: 'html' | 'jsx'; template?: boolean }
  | { what: 'stylesheet'; syntax: 'css' | 'scss' | 'less' }
  | { what: 'code'; language: 'python' | 'script' };

/** How far back a style sheet without a grammar is read to see whether a place is inside a block. */
const BLOCK_BACK_MOST = 50_000;

/** How far back a template is read to see whether a place is inside a mark of the template language. */
const MARK_BACK_MOST = 5_000;

/**
 * Whether a place of a template is inside a mark of its language: `{% … %}`, `{{ … }}`, `{# … #}`
 * of Jinja and Django, `<% … %>` of ERB. What is written there is that language, not markup.
 * Exported for tests.
 */
export function inTemplateMark(before: string): boolean {
  let opened = -1;
  let closed = -1;
  for (const mark of ['{%', '{{', '{#', '<%']) opened = Math.max(opened, before.lastIndexOf(mark));
  for (const mark of ['%}', '}}', '#}', '%>']) closed = Math.max(closed, before.lastIndexOf(mark));
  // The mark that was opened last is still open when nothing was closed after it.
  return opened > closed;
}

/**
 * What an abbreviation at `pos` would be, or `null` where none can be meant: in a text in
 * quotes, in a comment, inside a tag, and in any file the editor has not read the language of.
 * Exported for tests.
 */
export function placeAt(state: EditorState, pos: number, kind: AbbreviationKind): Place | null {
  // Without the language there is no telling a comment from code: nothing is offered until it is there.
  if (!state.facet(language)) return null;
  const node = syntaxTree(state).resolveInner(pos, -1);
  const around: SyntaxNode[] = [];
  for (let at: SyntaxNode | null = node; at; at = at.parent) around.push(at);
  if (around.slice(0, 2).some((one) => /string|comment|regexp/i.test(one.name))) return null;
  const inside = (names: string[]) => around.some((one) => names.includes(one.name));

  if (kind === 'python') return { what: 'code', language: 'python' };
  if (kind === 'script') return { what: 'code', language: 'script' };
  if (kind === 'jsx') {
    // Tags are meant in the text between tags; everywhere else a file of JSX is JavaScript.
    if (node.name === 'JSXText') return { what: 'markup', syntax: 'jsx' };
    return inside(['JSXElement', 'JSXFragment', 'JSXSelfClosingTag']) && !inside(['JSXEscape'])
      ? null
      : { what: 'code', language: 'script' };
  }
  if (kind === 'css') {
    return inside(['Block']) && !inside(['Styles']) ? { what: 'stylesheet', syntax: 'css' } : null;
  }
  if (kind === 'scss' || kind === 'less') {
    // No grammar says where a block is: a place is inside one when more braces were opened before it than closed.
    const before = state.sliceDoc(Math.max(0, pos - BLOCK_BACK_MOST), pos);
    let depth = 0;
    for (const letter of before) depth += letter === '{' ? 1 : letter === '}' ? -1 : 0;
    return depth > 0 ? { what: 'stylesheet', syntax: kind } : null;
  }
  // A page: its style and its script are languages of their own inside it.
  if (inside(['StyleSheet'])) return inside(['Block']) ? { what: 'stylesheet', syntax: 'css' } : null;
  if (inside(['Script', 'SingleExpression', 'SingleClassItem'])) return { what: 'code', language: 'script' };
  if (node.name !== 'Text') return null;
  if (kind !== 'template') return { what: 'markup', syntax: 'html' };
  // To the grammar of a page the marks of a template are text like any other: they are told by their letters.
  return inTemplateMark(state.sliceDoc(Math.max(0, pos - MARK_BACK_MOST), pos))
    ? null
    : { what: 'markup', syntax: 'html', template: true };
}

// ----- statements of a language -----

type Statement = {
  /** What is typed for it. Several spellings name the same statement. */
  typed: string[];
  /** The statement, with `${1:…}` for its gaps and a tab for one step of indentation. */
  text: string;
};

const STATEMENTS: Record<'python' | 'script', Statement[]> = {
  python: [
    { typed: ['def'], text: 'def ${1:name}(${2}):\n\t${3:pass}' },
    { typed: ['async def', 'adef'], text: 'async def ${1:name}(${2}):\n\t${3:pass}' },
    { typed: ['class'], text: 'class ${1:Name}:\n\t${2:pass}' },
    { typed: ['ifmain'], text: 'if __name__ == "__main__":\n\t${1:main()}' },
    { typed: ['for'], text: 'for ${1:item} in ${2:items}:\n\t${3:pass}' },
    { typed: ['with'], text: 'with ${1:expression} as ${2:name}:\n\t${3:pass}' },
  ],
  script: [
    { typed: ['fn'], text: 'function ${1:name}(${2}) {\n\t${3}\n}' },
    { typed: ['afn'], text: 'const ${1:name} = (${2}) => {\n\t${3}\n};' },
    { typed: ['imp'], text: "import { ${2} } from '${1:module}';" },
    { typed: ['clg'], text: 'console.log(${1});' },
    { typed: ['forof', 'for of'], text: 'for (const ${1:item} of ${2:items}) {\n\t${3}\n}' },
    {
      typed: ['switch'],
      text: 'switch (${1:value}) {\n\tcase ${2:one}:\n\t\t${3}\n\t\tbreak;\n\tdefault:\n\t\t${4}\n}',
    },
  ],
};

/** An abbreviation that was found: where it stands in its line, and the piece of code it is taken for. */
export type Offer = { from: number; to: number; typed: string; text: string };

/**
 * The statement a line is the abbreviation of. A statement is asked for on a line of its own:
 * the abbreviation is all there is before the caret, after the indentation. Exported for tests.
 */
export function statementOffer(language: 'python' | 'script', before: string): Offer | null {
  const typed = before.trimStart();
  const found = STATEMENTS[language].find((statement) => statement.typed.includes(typed));
  return found ? { from: before.length - typed.length, to: before.length, typed, text: found.text } : null;
}

// ----- Emmet -----

/** The part of the Emmet library that is used here. It is fetched when the first abbreviation is typed. */
export type Emmet = { default: typeof expand; extract: typeof extract; resolveConfig: typeof resolveConfig };

let fetched: Promise<Emmet> | undefined;
const emmet = (): Promise<Emmet> => (fetched ??= import('emmet'));

/** The tags of HTML. A word that is none of them, and no abbreviation Emmet knows, is a word and not a tag. */
const TAGS = new Set(
  (
    'a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col ' +
    'colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 ' +
    'h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu ' +
    'meta meter nav noscript object ol optgroup option output p picture pre progress q rp rt ruby s samp script ' +
    'search section select slot small source span strong style sub summary sup svg table tbody td template ' +
    'textarea tfoot th thead time title tr track u ul var video wbr'
  ).split(' '),
);

let knownToEmmet: Set<string> | undefined;

/**
 * Whether every tag an abbreviation names is one that exists: a tag of HTML, an abbreviation of
 * Emmet's own (`input:email`, `btn`, `!`), some words of filler text (`lorem10`), a component (a
 * name with a capital, in JSX) or an element with a dash in its name. This is what tells
 * `ul>li*3` from `index.html` written in a sentence.
 */
function namesExist(typed: string, syntax: 'html' | 'jsx', library: Emmet): boolean {
  knownToEmmet ??= new Set(Object.keys(library.resolveConfig({ type: 'markup', syntax: 'html' }).snippets));
  // What is written in brackets, braces and quotes is attributes and text, not tags.
  const bare = typed.replace(/\[[^\]]*\]|\{[^}]*\}|"[^"]*"|'[^']*'/g, '');
  for (const part of bare.split(/[>+^()]/)) {
    const name = /^[A-Za-z!][\w:!-]*/.exec(part)?.[0];
    // A part without a name (`.card`) is a `div`, or what fits where it stands.
    if (!name) continue;
    const exists =
      TAGS.has(name) ||
      knownToEmmet.has(name) ||
      /^(?:lorem|lipsum)\d*$/.test(name) ||
      (syntax === 'jsx' && /^[A-Z]/.test(name)) ||
      /^[a-z][a-z0-9]*-[\w-]+$/.test(name);
    if (!exists) return false;
  }
  return true;
}

/** Where the last mark of a template before the caret ends in its line; 0 for a line without one. */
function endOfLastMark(before: string): number {
  let end = 0;
  for (const mark of ['%}', '}}', '#}', '%>']) {
    const at = before.lastIndexOf(mark);
    if (at >= 0) end = Math.max(end, at + mark.length);
  }
  return end;
}

/**
 * The gaps of a piece of code in the order they are walked: Emmet counts the place where the
 * caret ends up as gap 0, and the editor walks gaps by their number, so that one becomes the
 * last. The numbers a page's `<meta>` lines are filled with stay as they are written: they are
 * right as they come, and the first gap of a new page is its title.
 */
function inOrder(text: string): string {
  const numbers = [...text.matchAll(/\$\{(\d+)/g)].map((gap) => Number(gap[1]));
  const last = Math.max(0, ...numbers) + 1;
  return text
    .replace(/<meta\b[^>]*>/g, (tag) => tag.replace(/\$\{\d+:([^}]*)\}/g, '$1'))
    .replace(/\$\{0(?=[:}])/g, `\${${last}`);
}

/**
 * The Emmet abbreviation that ends at `column` of a line, and what it expands to; `null` where
 * there is none worth offering. Exported for tests.
 */
export function emmetOffer(
  line: string,
  column: number,
  place: Exclude<Place, { what: 'code' }>,
  library: Emmet,
): Offer | null {
  const markup = place.what === 'markup';
  const template = place.what === 'markup' && place.template === true;
  // To Emmet braces are text of a tag, and it would take a mark of a template before the caret into the
  // abbreviation: in a template the line is read from the end of the last mark.
  const skipped = template ? endOfLastMark(line.slice(0, column)) : 0;
  // With what stands right after the caret: the editor closes a bracket as soon as it is opened.
  const read = library.extract(line.slice(skipped), column - skipped, { type: place.what, lookAhead: true });
  if (!read || read.abbreviation === '') return null;
  const found = { start: read.start + skipped, end: read.end + skipped };
  const typed = read.abbreviation;
  const before = line.slice(0, found.start).trimEnd();
  if (markup) {
    // Tags are asked for at the start of a line or right after a tag, not in the middle of a sentence.
    // In a template a mark of its language is as good as a tag: `{% block body %}` often has the first tag after it.
    const afterMark = template && /(?:%\}|\}\}|#\})$/.test(before);
    if (before !== '' && !before.endsWith('>') && !afterMark) return null;
    // An abbreviation that ends in a mark is still being typed.
    if (typed !== '!' && !/[\w\])}]$/.test(typed)) return null;
    if (!namesExist(typed, place.syntax, library)) return null;
  } else if (before !== '' && !/[{;]$/.test(before)) {
    // A property is asked for where a property can stand: not after a colon, in the value of another.
    return null;
  }
  let text: string;
  try {
    text = library.default(typed, {
      type: place.what,
      syntax: place.syntax,
      options: {
        'output.field': (index: number, placeholder: string) => `\${${index}${placeholder ? `:${placeholder}` : ''}}`,
        // A tab for a step of indentation: the editor writes it as the file is indented.
        'output.indent': '\t',
        'output.baseIndent': '',
        'output.newline': '\n',
        // Below this likeness a few letters are not taken for a property they only resemble.
        'stylesheet.fuzzySearchMinScore': 0.5,
      },
    });
  } catch {
    // Not an abbreviation after all.
    return null;
  }
  // A word Emmet knows nothing of comes back as a property of that name: that is the word, not an expansion.
  if (!markup && text.startsWith(`${typed}:`)) return null;
  if (text === '' || text === typed) return null;
  return { from: found.start, to: found.end, typed, text: inOrder(text) };
}

// ----- the suggestion -----

/** A piece of code as it reads once taken, with the words its gaps are filled with at first. */
export function asWritten(text: string): string {
  return text.replace(/\$\{\d+(?::([^}]*))?\}/g, '$1');
}

/** What an abbreviation becomes, in one line: its first line, and a mark that more follows. */
export function inShort(text: string): string {
  const lines = asWritten(text).split('\n');
  return lines.length > 1 ? `${lines[0]!.trim()} …` : lines[0]!.trim();
}

/**
 * The row of the list for an abbreviation at a place of the file: what was typed, and what it
 * becomes. `about` says what it is, where its writer said so.
 */
export function completionOf(offer: Pick<Offer, 'typed' | 'text'>, about?: string): Completion {
  return {
    label: offer.typed,
    detail: inShort(offer.text),
    type: 'keyword',
    // The whole of it, as it will stand in the file, beside the list.
    info: () => {
      const whole = document.createElement('pre');
      whole.className = 'cm-abbreviation-whole';
      whole.textContent = asWritten(offer.text).replaceAll('\t', '  ');
      if (!about) return whole;
      const both = document.createElement('div');
      const said = document.createElement('p');
      said.className = 'cm-abbreviation-about';
      said.textContent = about;
      both.append(said, whole);
      return both;
    },
    apply: snippet(offer.text),
  };
}

/** Whether abbreviations are offered in a file, and as what kind of file. */
const kindOfFile = Facet.define<AbbreviationKind, AbbreviationKind | null>({ combine: (given) => given[0] ?? null });

/**
 * The abbreviations a file has from elsewhere under the same letters as a statement here: one
 * written in Settings or brought by the project. The statement of that name is left out, so what
 * the user wrote is not offered beside what it was written to replace.
 */
export const typedElsewhere = Facet.define<ReadonlySet<string>, ReadonlySet<string>>({
  combine: (given) => given[0] ?? new Set(),
});

/**
 * Offers the abbreviation the caret stands after, as the only row of a list of its own. The
 * editor puts such a list before every other: the abbreviation is the first row, whatever else
 * is suggested for the same letters.
 */
export async function abbreviationSource(context: CompletionContext): Promise<CompletionResult | null> {
  const { state, pos } = context;
  const kind = state.facet(kindOfFile);
  if (!kind) return null;
  // A page that is still empty, and suggestions asked for: the skeleton of a page, as `!` gives it.
  if ((kind === 'html' || kind === 'template') && context.explicit && state.doc.toString().trim() === '') {
    const library = await emmet().catch(() => null);
    const skeleton =
      library && !context.aborted ? emmetOffer('!', 1, { what: 'markup', syntax: 'html' }, library) : null;
    return skeleton ? { from: pos, to: pos, options: [completionOf(skeleton)], filter: false } : null;
  }
  const place = placeAt(state, pos, kind);
  if (!place) return null;
  const line = state.doc.lineAt(pos);
  let offer: Offer | null;
  if (place.what === 'code') {
    offer = statementOffer(place.language, line.text.slice(0, pos - line.from));
    if (offer && state.facet(typedElsewhere).has(offer.typed)) offer = null;
  } else {
    // Nothing of Emmet's can end in a space, so the library is not fetched for one.
    if (pos === line.from || /\s/.test(line.text[pos - line.from - 1]!)) return null;
    const library = await emmet().catch(() => null);
    if (!library || context.aborted) return null;
    offer = emmetOffer(line.text, pos - line.from, place, library);
  }
  if (!offer) return null;
  return {
    from: line.from + offer.from,
    to: line.from + offer.to,
    options: [completionOf(offer)],
    // Shown as it is, and first: it is not one of the names that are sorted by how well they fit.
    filter: false,
  };
}

/**
 * Makes abbreviations known in a file of this kind. The list of suggestions asks
 * `abbreviationSource`, which answers only in a file that has this.
 */
export function abbreviations(kind: AbbreviationKind | null, on: boolean): Extension {
  return kind && on ? kindOfFile.of(kind) : [];
}
