import { canPaste, copyText, readClipboard } from '../core/clipboard';
import type { MenuItem } from '../core/menu';

/**
 * What a right click offers in a terminal and on the tab of one.
 */

/** What is known of the terminal that was clicked. */
export type TerminalAbout = {
  /** Something is selected in it. */
  selection: boolean;
  /** A program is there to take what is pasted: the shell has not ended. */
  alive: boolean;
  /** "Paste" can be offered here (see `clipboard`). */
  paste: boolean;
};

/** What the items do. */
export type TerminalDoes = {
  copy: () => unknown;
  paste: () => unknown;
  selectAll: () => void;
  clear: () => void;
  /** Adds what the terminal printed last to the message that is being written. Left out where there is nobody to write to. */
  attach?: () => unknown;
};

/** The items of a terminal, from what is known of it. Pure, so it can be checked without a terminal. */
export function terminalItems(about: TerminalAbout, does: TerminalDoes): MenuItem[] {
  const items: MenuItem[] = [
    {
      group: 'clipboard',
      label: 'Copy',
      disabled: about.selection ? undefined : 'Nothing is selected',
      run: does.copy,
    },
  ];
  if (about.paste) {
    items.push({
      group: 'clipboard',
      label: 'Paste',
      disabled: about.alive ? undefined : 'Nothing runs here to paste into',
      run: does.paste,
    });
  }
  items.push({ group: 'clipboard', label: 'Select all', run: does.selectAll });
  if (does.attach) items.push({ group: 'agent', label: 'Add the output to your message', run: does.attach });
  items.push({ group: 'view', label: 'Clear', run: does.clear });
  return items;
}

/** The part of a terminal the menu uses. `@xterm/xterm`'s `Terminal` is one. */
export type TerminalLike = {
  hasSelection: () => boolean;
  getSelection: () => string;
  selectAll: () => void;
  clear: () => void;
  paste: (text: string) => void;
  focus: () => void;
};

/** The items of the terminal `term`. What is pasted goes to the program the way typed text does. */
export function terminalMenu(term: TerminalLike, alive: boolean, attach?: () => unknown): MenuItem[] {
  return terminalItems(
    { selection: term.hasSelection(), alive, paste: canPaste() },
    {
      copy: () => copyText(term.getSelection()),
      paste: async () => {
        const text = await readClipboard();
        if (text === '') throw new Error('There is no text on the clipboard.');
        term.paste(text);
        term.focus();
      },
      selectAll: () => term.selectAll(),
      clear: () => term.clear(),
      attach,
    },
  );
}

/** What the tabs of the terminals do for their menu: the moves of the row's own buttons. */
export type ShellDoes = {
  add: () => void;
  /** Closes the terminal the way its × does: it asks first when a command still runs there. */
  close: () => unknown;
  /** Brings the terminal to the front; left out when it is there already. */
  show?: () => void;
};

/** The items of one of the task's terminals, on its tab and in the terminal itself. */
export function shellItems(does: ShellDoes): MenuItem[] {
  const items: MenuItem[] = [];
  if (does.show) items.push({ group: 'open', label: 'Show this terminal', run: does.show });
  items.push({ group: 'create', label: 'New terminal', run: does.add });
  items.push({ group: 'danger', label: 'Close this terminal', run: does.close });
  return items;
}
