import {
  snippetCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { language } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';

/**
 * Whole blocks offered among the suggestions: `try` with what catches an
 * error, with what runs at the end, and with both. Taken, a block is written
 * out with the indentation of the file, and Tab goes from one of its gaps to
 * the next.
 *
 * A block is found by the first letters of its words, the way they are said
 * aloud: "tryca" for try and catch, "trfin" for try and finally, "trcfin"
 * for all three. Python says `except` for `catch`, and both words find it.
 */

type Block = {
  /** The words the block is found by. Not shown: `shown` is. */
  words: string;
  shown: string;
  /** The block, with `${1:…}` for its gaps and a tab for one step of indentation. */
  text: string;
  /** Not offered by the language's own list: the language has a block of this name already. */
  ownOnly?: boolean;
};

const python: Block[] = [
  {
    words: 'try except catch',
    shown: 'try / except',
    text: 'try:\n\t${1:pass}\nexcept ${2:Exception} as ${3:error}:\n\t${4:raise}',
  },
  { words: 'try finally', shown: 'try / finally', text: 'try:\n\t${1:pass}\nfinally:\n\t${2:pass}' },
  {
    words: 'try except catch finally',
    shown: 'try / except / finally',
    text: 'try:\n\t${1:pass}\nexcept ${2:Exception} as ${3:error}:\n\t${4:raise}\nfinally:\n\t${5:pass}',
  },
];

/** Languages that write a block in braces and catch with `catch (…)`. */
const braces = (caught: string): Block[] => [
  // The language's own list has "try / catch" where the language is JavaScript or TypeScript.
  {
    words: 'try catch',
    shown: 'try / catch',
    text: `try {\n\t\${1}\n} catch (${caught}) {\n\t\${3}\n}`,
    ownOnly: true,
  },
  { words: 'try finally', shown: 'try / finally', text: 'try {\n\t${1}\n} finally {\n\t${2}\n}' },
  {
    words: 'try catch finally',
    shown: 'try / catch / finally',
    text: `try {\n\t\${1}\n} catch (${caught}) {\n\t\${3}\n} finally {\n\t\${4}\n}`,
  },
];

const BLOCKS: Record<string, { blocks: Block[]; hasOwn: boolean }> = {
  python: { blocks: python, hasOwn: false },
  javascript: { blocks: braces('${2:error}'), hasOwn: true },
  typescript: { blocks: braces('${2:error}'), hasOwn: true },
  jsx: { blocks: braces('${2:error}'), hasOwn: true },
  tsx: { blocks: braces('${2:error}'), hasOwn: true },
  java: { blocks: braces('${2:Exception} ${3:e}'), hasOwn: false },
  php: { blocks: braces('${2:Exception} \\$${3:e}'), hasOwn: false },
  cpp: { blocks: braces('const ${2:std::exception}& ${3:e}'), hasOwn: false },
};

/**
 * The blocks of the language a file is written in, as suggestions. `beside`: the suggestions stand
 * beside a language server's, which leaves the language's own list out, so nothing is said twice.
 */
export function blocksOf(state: EditorState, beside: boolean): Completion[] {
  const known = BLOCKS[state.facet(language)?.name ?? ''];
  if (!known) return [];
  return known.blocks
    .filter((block) => beside || !(block.ownOnly && known.hasOwn))
    .map((block) =>
      snippetCompletion(block.text, {
        label: block.words,
        displayLabel: block.shown,
        detail: 'block',
        type: 'keyword',
      }),
    );
}

/** The blocks as a source of suggestions of their own, for a file without a language server. */
export function blockSource(context: CompletionContext): CompletionResult | null {
  const word = context.matchBefore(/[\w$]+/);
  // A block is asked for by letters, at the start of a statement: not after a dot, not inside a name's tail.
  if (!word || (word.from === word.to && !context.explicit)) return null;
  if (word.from > 0 && /[.\w$]/.test(context.state.sliceDoc(word.from - 1, word.from))) return null;
  const options = blocksOf(context.state, false);
  return options.length === 0 ? null : { from: word.from, options, validFor: /^[\w$]*$/ };
}
