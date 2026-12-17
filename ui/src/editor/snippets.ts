import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { language, syntaxTree } from '@codemirror/language';
import { Facet, type EditorState, type Extension } from '@codemirror/state';
import { placeholder } from '@codemirror/view';
import type { AcceptWith } from '../core/editing';
import { completionOf, typedElsewhere } from './abbreviations';
import { languageOf, templateOf } from './languages';
import type { WrittenSnippet } from './snippetFiles';
import { snippetLanguagesOf } from './snippetLanguages';
import { snippetTemplate, stepsForSpaces, type Around } from './snippetText';

/**
 * The abbreviations that are not the editor's own: the snippets the user
 * wrote in Settings, the ones the project brings in its files of snippets,
 * and the skeleton of a file that is still empty (a Dockerfile, a workflow
 * of GitHub Actions).
 *
 * They are offered and taken as the editor's own abbreviations are: a row
 * at the top of the list of suggestions, with what it becomes, once the
 * letters before the caret are the letters of a snippet; taken with the key
 * that takes any suggestion; never by themselves. A snippet for every
 * language is not offered in a text in quotes, in a comment, in Markdown or
 * in plain text. One that names Markdown is offered there: its writer asked
 * for it by name.
 */

/** A snippet a file is offered: the user's own, or one of the project's. */
export type OwnSnippet = { typed: string; text: string; language: string | null };

/** What a file that is still empty can start as. */
type Skeleton = { of: string; text: string };

const DOCKERFILE: Skeleton = {
  of: 'a Dockerfile',
  text: [
    'FROM ${1:image}:${2:tag}',
    '',
    'WORKDIR ${3:/app}',
    '',
    'COPY ${4:.} ${5:.}',
    '',
    'RUN ${6:command}',
    '',
    'CMD ["${7:command}"]',
    '',
  ].join('\n'),
};

const WORKFLOW: Skeleton = {
  of: 'a workflow',
  text: [
    'name: ${1:CI}',
    '',
    'on:',
    '\tpush:',
    '\t\tbranches: [${2:main}]',
    '\tpull_request:',
    '',
    'jobs:',
    '\t${3:build}:',
    '\t\truns-on: ${4:ubuntu-latest}',
    '\t\tsteps:',
    '\t\t\t- uses: actions/checkout@${5:v4}',
    '\t\t\t- run: ${6:echo "It runs"}',
    '',
  ].join('\n'),
};

/** A page: its skeleton is Emmet's `!`, expanded where the abbreviations of a page are. */
const PAGE: Pick<Skeleton, 'of'> = { of: 'a page' };

/**
 * What a file that is still empty can start as, judged by its name and its place: a Dockerfile, or
 * a workflow in `.github/workflows`. `null` for every other file. Exported for tests.
 */
export function skeletonOf(path: string): Skeleton | null {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (name === 'dockerfile' || name.startsWith('dockerfile.') || name.endsWith('.dockerfile')) return DOCKERFILE;
  if (/(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(path)) return WORKFLOW;
  return null;
}

/** What a file that is still empty is said to start as, for the words shown in it; `null` where it has no skeleton. */
export function skeletonNameOf(path: string): string | null {
  const template = templateOf(path);
  const page = template ? template.markup : /\.html?$/i.test(path);
  return page ? PAGE.of : (skeletonOf(path)?.of ?? null);
}

/** What the snippets of one file are made of. */
type OfFile = {
  path: string;
  /** No language is fetched for the file: there is no grammar to wait for, and none that tells a comment. */
  plain: boolean;
  /** The snippets for the language of the file, the user's own before the project's. */
  written: WrittenSnippet[];
  skeleton: Skeleton | null;
};

const ofFile = Facet.define<OfFile, OfFile | null>({ combine: (given) => given[0] ?? null });

/** The languages where a snippet for every language is not offered: what is written there is prose. */
const PROSE = ['markdown', 'mdx', 'plaintext'];

/**
 * The snippets a file is offered, of all there are: those for its language, and those for every
 * language where the file is code. Exported for tests.
 */
export function snippetsOf(path: string, plain: boolean, all: WrittenSnippet[]): WrittenSnippet[] {
  const languages = snippetLanguagesOf(path);
  const prose = languages.length === 0 ? plain : PROSE.includes(languages[0]!);
  return all.filter((snippet) =>
    snippet.languages === null ? !prose : snippet.languages.some((one) => languages.includes(one)),
  );
}

/** A place where the letters of a snippet can start, by what stands right before them. */
function startsAt(before: string, typed: string): boolean {
  const start = before.length - typed.length;
  if (start === 0) return true;
  const previous = before[start - 1]!;
  // Letters are a snippet as a word of their own: not the tail of a longer name, and not what is asked of something.
  if (/[\w$]/.test(typed[0]!)) return !/[\w$.]/.test(previous);
  // A mark is one after a space or where something opens: `!` at the end of a sentence is an exclamation mark.
  return /[\s([{>;,=:]/.test(previous);
}

/**
 * The snippets whose letters end the text before the caret, and where those letters start. Of
 * several, those that take the most letters win: `async def` before `def`. Exported for tests.
 */
export function snippetOffers(before: string, written: WrittenSnippet[]): { from: number; found: WrittenSnippet[] } {
  let from = before.length;
  let found: WrittenSnippet[] = [];
  for (const snippet of written) {
    const longest = snippet.typed
      .filter((typed) => typed !== '' && before.endsWith(typed) && startsAt(before, typed))
      .reduce((most, typed) => Math.max(most, typed.length), 0);
    if (longest === 0) continue;
    const start = before.length - longest;
    if (start < from) [from, found] = [start, []];
    if (start === from) found.push(snippet);
  }
  return { from, found };
}

/** The tags and the names of a page: no snippet is meant inside them. */
const IN_A_TAG = /^(?:OpenTag|CloseTag|SelfClosingTag|StartTag|TagName|AttributeName|JSXOpenTag|JSXCloseTag)$/;

/** Whether a snippet can be meant at a place: not in a text in quotes, a comment or a tag. Exported for tests. */
export function snippetMayStand(state: EditorState, pos: number, plain: boolean): boolean {
  if (plain) return true;
  // Without the language there is no telling a comment from code: nothing is offered until it is there.
  if (!state.facet(language)) return false;
  let at: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(pos, -1);
  for (let depth = 0; at && depth < 2; depth++, at = at.parent) {
    if (/string|comment|regexp|attributevalue/i.test(at.name) || IN_A_TAG.test(at.name)) return false;
  }
  return true;
}

/** What is known of the file and the moment, for the words a snippet has the editor fill in. */
function aroundOf(state: EditorState, pos: number, path: string): Around {
  const comments = state.languageDataAt<{ line?: string; block?: { open: string; close: string } }>(
    'commentTokens',
    pos,
  )[0];
  return { path, now: new Date(), lineComment: comments?.line, blockComment: comments?.block };
}

/**
 * Offers the snippets the letters before the caret are the letters of, and the skeleton of a file
 * that is still empty. Like the editor's own abbreviations, they are shown as they are and first.
 */
export function snippetSource(context: CompletionContext): CompletionResult | null {
  const { state, pos } = context;
  const file = state.facet(ofFile);
  if (!file) return null;

  if (file.skeleton) {
    const all = state.doc.toString();
    const typed = all.trim();
    // An empty file with suggestions asked for, or with nothing in it but the `!` before the caret.
    if (typed === '' && context.explicit) {
      return { from: pos, to: pos, options: [completionOf({ typed: '!', text: file.skeleton.text })], filter: false };
    }
    if (typed === '!' && all.slice(0, pos).trim() === '!') {
      const from = all.indexOf('!');
      return { from, to: from + 1, options: [completionOf({ typed: '!', text: file.skeleton.text })], filter: false };
    }
  }

  if (file.written.length === 0 || !snippetMayStand(state, pos, file.plain)) return null;
  const line = state.doc.lineAt(pos);
  const { from, found } = snippetOffers(line.text.slice(0, pos - line.from), file.written);
  if (found.length === 0) return null;
  const around = aroundOf(state, pos, file.path);
  const options: Completion[] = found.map((snippet) =>
    completionOf(
      { typed: line.text.slice(from, pos - line.from), text: snippetTemplate(snippet.text, around) },
      snippet.about,
    ),
  );
  return { from: line.from + from, to: pos, options, filter: false };
}

/** The user's own snippets, as they are kept, in the form every snippet is offered in. */
export function writtenOf(own: OwnSnippet[]): WrittenSnippet[] {
  return own.map((snippet) => ({
    typed: [snippet.typed],
    // Written in a field of Settings, where Tab goes to the next field: its indentation is in spaces.
    text: stepsForSpaces(snippet.text),
    languages: snippet.language === null ? null : [snippet.language],
  }));
}

/** The key that takes a suggestion, as it is called. */
const keyName = (acceptWith: AcceptWith) => (acceptWith === 'enter' ? 'Enter' : 'Tab');

/**
 * Makes the snippets known in a file: the user's own and the project's for its language, and the
 * skeleton it can start as. An empty file that has a skeleton says so in grey, where its first
 * line will be, since nothing else would tell. The list of suggestions asks `snippetSource`,
 * which answers only in a file that has this.
 */
export function snippets(
  path: string,
  on: boolean,
  own: OwnSnippet[],
  project: WrittenSnippet[],
  acceptWith: AcceptWith,
): Extension {
  if (!on) return [];
  const plain = languageOf(path).name === 'Plain text';
  const written = snippetsOf(path, plain, [...writtenOf(own), ...project]);
  const starts = skeletonNameOf(path);
  return [
    ofFile.of({ path, plain, written, skeleton: skeletonOf(path) }),
    typedElsewhere.of(new Set(written.flatMap((snippet) => snippet.typed))),
    starts ? placeholder(`Type ! and press ${keyName(acceptWith)} for the skeleton of ${starts}.`) : [],
  ];
}
