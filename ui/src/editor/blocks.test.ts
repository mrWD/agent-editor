import { CompletionContext } from '@codemirror/autocomplete';
import { java } from '@codemirror/lang-java';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { EditorState, type Extension } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { blockSource, blocksOf } from './blocks';

const stateOf = (text: string, language: Extension | null) =>
  EditorState.create({ doc: text, extensions: language ? [language] : [] });
/** What is shown for each block offered after `text`. */
const offered = (text: string, language: Extension | null) =>
  blockSource(new CompletionContext(stateOf(text, language), text.length, false))?.options.map(
    (option) => option.displayLabel,
  ) ?? null;
/** Whether the letters, in their order, are first letters of the block's words or go on from one. */
const found = (typed: string, words: string) => {
  let at = 0;
  for (const word of words.split(' ')) {
    for (const letter of word) {
      if (typed[at] !== letter) break;
      at++;
    }
  }
  return at === typed.length;
};

describe('blocksOf', () => {
  it('offers the three blocks of try in Python, in its own words', () => {
    const blocks = blocksOf(stateOf('', python()), false);
    expect(blocks.map((block) => block.displayLabel)).toEqual([
      'try / except',
      'try / finally',
      'try / except / finally',
    ]);
    expect(blocks.every((block) => typeof block.apply === 'function')).toBe(true);
  });

  it('is found by the first letters of its words, with "catch" or "except"', () => {
    const [handled, ended, both] = blocksOf(stateOf('', python()), false).map((block) => block.label);
    expect(found('tryca', handled!)).toBe(true);
    expect(found('tryex', handled!)).toBe(true);
    expect(found('trfin', ended!)).toBe(true);
    expect(found('trcfin', both!)).toBe(true);
    expect(found('trefin', both!)).toBe(true);
  });

  it('leaves "try / catch" to the language that has it, unless a server took the language’s list away', () => {
    const state = stateOf('', javascript({ typescript: true }));
    expect(blocksOf(state, false).map((block) => block.displayLabel)).toEqual([
      'try / finally',
      'try / catch / finally',
    ]);
    expect(blocksOf(state, true).map((block) => block.displayLabel)).toEqual([
      'try / catch',
      'try / finally',
      'try / catch / finally',
    ]);
    expect(blocksOf(stateOf('', java()), false).map((block) => block.displayLabel)).toEqual([
      'try / catch',
      'try / finally',
      'try / catch / finally',
    ]);
  });

  it('has nothing for a language without such blocks, and for no language', () => {
    expect(blocksOf(stateOf('', null), false)).toEqual([]);
  });
});

describe('blockSource', () => {
  it('offers blocks for a word of its own, and not after a dot or with nothing typed', () => {
    expect(offered('    tr', python())).toEqual(['try / except', 'try / finally', 'try / except / finally']);
    expect(offered('wallet.tr', python())).toBeNull();
    expect(offered('    ', python())).toBeNull();
    expect(offered('tr', null)).toBeNull();
  });
});
