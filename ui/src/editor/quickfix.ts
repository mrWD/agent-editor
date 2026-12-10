import { forEachDiagnostic, type Diagnostic } from '@codemirror/lint';
import { StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';
import { keymap, showTooltip, type EditorView, type Tooltip } from '@codemirror/view';

/**
 * Quick fixes as the editor shows them: under the message of a problem, in
 * the popup the pointer brings up, and in a small menu at the caret for the
 * keyboard. Where the fixes come from is not known here: whoever uses this
 * hands over a way to load them.
 */

/** A fix on offer. `blocked` says, in a sentence, why it cannot be applied; then `apply` is never called. */
export type OfferedFix = { title: string; blocked: string | null; apply: () => void };

/** Loads the fixes of one problem. Asking twice costs nothing more: the answer is kept by whoever loads. */
export type FixLoader = () => Promise<OfferedFix[]>;

/**
 * The fixes of a problem as a row of buttons. It is empty until they are
 * loaded. `whenNone` is said when there are none; `focus` puts the keyboard
 * on the first fix that can be applied.
 */
export function fixesElement(load: FixLoader, options: { whenNone?: string; focus?: boolean } = {}): HTMLElement {
  const list = document.createElement('div');
  list.className = 'cm-fixes';
  list.hidden = true;
  const say = (text: string) => {
    const note = document.createElement('span');
    note.className = 'cm-fix-note';
    note.textContent = text;
    list.replaceChildren(note);
    list.hidden = false;
  };
  if (options.whenNone) say('Looking for a fix');
  void load().then(
    (fixes) => {
      if (fixes.length === 0) {
        if (options.whenNone) say(options.whenNone);
        return;
      }
      list.replaceChildren();
      list.setAttribute('role', 'group');
      list.setAttribute('aria-label', fixes.length === 1 ? 'Quick fix' : 'Quick fixes');
      for (const fix of fixes) {
        if (fix.blocked) {
          // Not a button: there is nothing a press could do. It is said why.
          const row = document.createElement('div');
          row.className = 'cm-fix-blocked';
          const title = document.createElement('span');
          title.textContent = fix.title;
          const why = document.createElement('span');
          why.className = 'cm-fix-note';
          why.textContent = fix.blocked;
          row.append(title, why);
          list.append(row);
          continue;
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'cm-fix';
        button.textContent = fix.title;
        button.onclick = (event) => {
          event.preventDefault();
          fix.apply();
        };
        list.append(button);
      }
      list.hidden = false;
      if (options.focus) list.querySelector<HTMLElement>('button.cm-fix')?.focus();
    },
    () => {
      if (options.whenNone) say(options.whenNone);
    },
  );
  return list;
}

/** A problem and where it is now: the place moves with the text after the problem was reported. */
export type Placed = { diagnostic: Diagnostic; from: number; to: number };

/** How bad each kind of problem is, worst first, for picking one of several at the caret. */
const WORST_FIRST = ['error', 'warning', 'info', 'hint'];

/**
 * The problem the keyboard's fix is about: the worst one the caret is in,
 * or else the worst one on the caret's line. Exported for tests.
 */
export function problemAtCaret(state: EditorState): Placed | null {
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  let atCaret: Placed | null = null;
  let onLine: Placed | null = null;
  const worse = (one: Diagnostic, than: Placed | null) =>
    !than || WORST_FIRST.indexOf(one.severity) < WORST_FIRST.indexOf(than.diagnostic.severity);
  forEachDiagnostic(state, (diagnostic, from, to) => {
    if (to < line.from || from > line.to) return;
    if (from <= head && head <= to) {
      if (worse(diagnostic, atCaret)) atCaret = { diagnostic, from, to };
    } else if (worse(diagnostic, onLine)) onLine = { diagnostic, from, to };
  });
  return atCaret ?? onLine;
}

type Menu = Placed & { load: FixLoader };

const setMenu = StateEffect.define<Menu | null>();

/** The menu of fixes at the caret. Typing or moving the caret closes it. */
const menuField = StateField.define<Tooltip | null>({
  create: () => null,
  update(shown, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setMenu)) return effect.value ? menuTooltip(effect.value) : null;
    }
    return shown && (tr.docChanged || tr.selection) ? null : shown;
  },
  provide: (field) => showTooltip.from(field),
});

function menuTooltip(menu: Menu): Tooltip {
  return {
    pos: menu.from,
    end: menu.to,
    above: false,
    create(view) {
      const dom = document.createElement('div');
      dom.className = 'cm-fix-menu';
      dom.tabIndex = -1;
      dom.setAttribute('role', 'dialog');
      dom.setAttribute('aria-label', 'Quick fixes for the problem at the caret');
      const message = document.createElement('div');
      message.className = 'cm-fix-menu-message';
      message.textContent = menu.diagnostic.message;
      dom.append(
        message,
        fixesElement(menu.load, { whenNone: 'No quick fix is known for this problem.', focus: true }),
      );
      const close = () => {
        if (view.state.field(menuField, false)) view.dispatch({ effects: setMenu.of(null) });
      };
      dom.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
          view.focus();
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const buttons = [...dom.querySelectorAll<HTMLElement>('button.cm-fix')];
        const at = buttons.indexOf(document.activeElement as HTMLElement);
        const next = event.key === 'ArrowDown' ? at + 1 : at - 1;
        buttons[(next + buttons.length) % buttons.length]?.focus();
      });
      // The keyboard went somewhere else than into the menu: it has nothing left to wait for.
      dom.addEventListener('focusout', (event) => {
        if (!dom.contains(event.relatedTarget as Node | null)) close();
      });
      return {
        dom,
        // The keyboard goes into the menu at once, so Escape closes it while the fixes are still looked for.
        mount: () => dom.focus(),
      };
    },
  };
}

/**
 * The keyboard's way to the fixes: a key opens a menu for the problem at the
 * caret. `loaderFor` gives the way to load the fixes of a problem, or `null`
 * when nothing can be asked about it; `say` tells the user something in passing.
 */
export function fixMenu(
  loaderFor: (diagnostic: Diagnostic) => FixLoader | null,
  say: (text: string) => void,
): Extension {
  return [
    menuField,
    keymap.of([
      {
        key: 'Mod-.',
        run: (view: EditorView) => {
          const found = problemAtCaret(view.state);
          const load = found ? loaderFor(found.diagnostic) : null;
          if (!found || !load) {
            say('There is no problem at the caret to fix. Put the caret on an underlined place first.');
            return true;
          }
          view.dispatch({ effects: setMenu.of({ ...found, load }) });
          return true;
        },
      },
    ]),
  ];
}
