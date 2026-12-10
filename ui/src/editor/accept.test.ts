import { EditorState } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { completionKeys } from './accept';

/** The keys a choice binds, by name. */
const keysOf = (acceptWith: Parameters<typeof completionKeys>[0]) =>
  EditorState.create({ extensions: completionKeys(acceptWith) })
    .facet(keymap)
    .flat()
    .map((binding) => binding.key ?? binding.mac);

describe('completionKeys', () => {
  it('binds Tab and leaves Enter alone when Tab takes a suggestion', () => {
    expect(keysOf('tab')).toContain('Tab');
    expect(keysOf('tab')).not.toContain('Enter');
  });

  it('binds Enter and leaves Tab alone when Enter takes a suggestion', () => {
    expect(keysOf('enter')).toContain('Enter');
    expect(keysOf('enter')).not.toContain('Tab');
  });

  it('binds both when either key takes a suggestion', () => {
    expect(keysOf('either')).toEqual(expect.arrayContaining(['Tab', 'Enter']));
  });

  it('keeps the other keys of the list whatever the choice', () => {
    for (const choice of ['tab', 'enter', 'either'] as const) {
      expect(keysOf(choice)).toEqual(expect.arrayContaining(['Ctrl-Space', 'Escape', 'ArrowDown', 'ArrowUp']));
    }
  });
});
