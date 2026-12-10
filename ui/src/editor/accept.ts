import { acceptCompletion, completionKeymap, completionStatus } from '@codemirror/autocomplete';
import { Prec, type Extension } from '@codemirror/state';
import { keymap, type KeyBinding } from '@codemirror/view';
import type { AcceptWith } from '../core/editing';

/**
 * The keys of the list of suggestions, with the key that takes one as
 * Settings say: Tab, Enter, or either.
 *
 * A key that does not take a suggestion does what it always does, also while
 * the list is open: Enter starts a new line, Tab indents.
 */
export function completionKeys(acceptWith: AcceptWith): Extension {
  // The editor's own keys for the list, without the one that takes a suggestion: that one is chosen here.
  const keys: KeyBinding[] = completionKeymap.filter((binding) => binding.key !== 'Enter');
  if (acceptWith !== 'enter') {
    keys.push({
      key: 'Tab',
      // The editor ignores a key that comes in the instant the list appears, so a suggestion is not
      // taken by accident. Tab is then swallowed: indenting in the middle of a word helps nobody.
      run: (view) => acceptCompletion(view) || completionStatus(view.state) === 'active',
    });
  }
  if (acceptWith !== 'tab') keys.push({ key: 'Enter', run: acceptCompletion });
  // Before every other key binding, as the editor's own keys for the list are.
  return Prec.highest(keymap.of(keys));
}
