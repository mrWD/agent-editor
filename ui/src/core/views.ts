import { createSignal, type Accessor } from 'solid-js';

/**
 * How a screen of many things shows them, as the user chose last: as a board, a column for each
 * stage, or as a list, a row for each. Home and Issues each keep their own choice, in this browser,
 * as the theme is kept: it holds across reloads.
 */
export type ShownAs = 'board' | 'list';

/** The screens that can show their things either way, and what each shows until the user picks. */
export const SHOWN_AS_FIRST = { home: 'board', issues: 'list' } as const satisfies Record<string, ShownAs>;
export type ShownScreen = keyof typeof SHOWN_AS_FIRST;

/** Where a screen's choice is kept. */
export const shownAsKey = (screen: ShownScreen) => `ae.${screen}.as`;

/** What was kept, if it is one of the two ways; else the screen's own first way. */
export function readShownAs(kept: string | null, screen: ShownScreen): ShownAs {
  return kept === 'board' || kept === 'list' ? kept : SHOWN_AS_FIRST[screen];
}

function stored(screen: ShownScreen): ShownAs {
  try {
    return readShownAs(localStorage.getItem(shownAsKey(screen)), screen);
  } catch {
    // Storage may be refused: the screen then shows its own first way.
    return SHOWN_AS_FIRST[screen];
  }
}

const made = new Map<ShownScreen, [Accessor<ShownAs>, (as: ShownAs) => void]>();

/** The way a screen shows its things, and how to change it. One signal per screen, kept while the window lives. */
export function shownAs(screen: ShownScreen): [Accessor<ShownAs>, (as: ShownAs) => void] {
  const known = made.get(screen);
  if (known) return known;
  const [value, setValue] = createSignal<ShownAs>(stored(screen));
  const set = (as: ShownAs) => {
    setValue(as);
    try {
      if (as === SHOWN_AS_FIRST[screen]) localStorage.removeItem(shownAsKey(screen));
      else localStorage.setItem(shownAsKey(screen), as);
    } catch {
      // The choice then holds for this window only.
    }
  };
  const pair: [Accessor<ShownAs>, (as: ShownAs) => void] = [value, set];
  made.set(screen, pair);
  return pair;
}
