import { createEffect, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import {
  byLetter,
  closeMenu,
  edge,
  keysShown,
  keysSpoken,
  menuNote,
  onMac,
  openMenu,
  place,
  runItem,
  sayNote,
  step,
  type MenuItem,
  type OpenMenu,
} from '../core/menu';
import { answerElsewhere, answerKey, notePress } from '../menus/show';

/** One open menu. Made anew for each menu, so nothing of the last one is left in it. */
function Menu(props: { menu: OpenMenu }): JSX.Element {
  let root: HTMLDivElement | undefined;
  const id = createUniqueId();
  const [spot, setSpot] = createSignal<{ left: number; top: number; maxHeight: number | null } | null>(null);
  const mac = onMac();

  const rowEl = (index: number) => root?.querySelector<HTMLElement>(`[data-row="${index}"]`) ?? null;
  const current = (): number | null => {
    const at = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.row : undefined;
    return at === undefined ? null : Number(at);
  };
  const focusRow = (index: number | null) => {
    if (index !== null) giveKeyboard(rowEl(index));
  };

  const choose = (item: MenuItem) => {
    // An item that cannot be chosen says why and stays where it is.
    if (item.disabled) return;
    // The keyboard is back where it was before the item does its work: "Paste" pastes into what had it.
    closeMenu();
    sayNote(null);
    runItem(item);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const { rows } = props.menu;
    // The key is the menu's alone: a panel under it that closes on Escape stays open.
    const stop = () => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    switch (event.key) {
      case 'Escape':
        stop();
        closeMenu();
        return;
      case 'Tab':
        // Tab leaves the menu the way Escape does; the keyboard is back where it was.
        stop();
        closeMenu();
        return;
      case 'ArrowDown':
        stop();
        focusRow(step(rows, current(), 1));
        return;
      case 'ArrowUp':
        stop();
        focusRow(step(rows, current(), -1));
        return;
      case 'Home':
      case 'PageUp':
        stop();
        focusRow(edge(rows, 'first'));
        return;
      case 'End':
      case 'PageDown':
        stop();
        focusRow(edge(rows, 'last'));
        return;
    }
    // A letter goes to the next item that starts with it.
    if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const next = byLetter(rows, current(), event.key);
      if (next !== null) {
        stop();
        focusRow(next);
      }
    }
  };

  onMount(() => {
    const el = root!;
    const box = el.getBoundingClientRect();
    setSpot(
      place(
        { x: props.menu.x, y: props.menu.y },
        { width: box.width, height: box.height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
    // From the keyboard the first item has the keyboard at once. After a click nothing is picked
    // yet, as in a menu of the system, and the arrows start from the top or the bottom. Done a
    // moment later, once the menu is shown where it fits: what is not shown cannot take the keyboard.
    queueMicrotask(() => {
      if (!el.isConnected) return;
      if (props.menu.byKeys) focusRow(edge(props.menu.rows, 'first'));
      else giveKeyboard(el);
    });
    // Heard on the window, on the way down: before anything in the page that listens for the same keys.
    window.addEventListener('keydown', onKeyDown, true);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown, true));
  });

  return (
    <div
      class="menu"
      role="menu"
      aria-label={props.menu.label}
      aria-orientation="vertical"
      tabindex="-1"
      ref={root}
      style={{
        left: `${spot()?.left ?? 0}px`,
        top: `${spot()?.top ?? 0}px`,
        'max-height': spot()?.maxHeight ? `${spot()!.maxHeight}px` : undefined,
        // Not shown until it has been measured and put where it fits.
        visibility: spot() ? undefined : 'hidden',
      }}
      onFocusOut={(event) => {
        // The keyboard went somewhere else, or the window lost it: the menu is over.
        if (!(event.relatedTarget instanceof Node) || !root?.contains(event.relatedTarget)) closeMenu(false);
      }}
      onPointerLeave={() => giveKeyboard(root)}
    >
      <For each={props.menu.rows}>
        {(row, index) =>
          row.kind === 'separator' ? (
            <div class="menu-line" role="separator" />
          ) : (
            <button
              type="button"
              class="menu-item"
              classList={{ danger: row.item.group === 'danger' }}
              role="menuitem"
              tabindex="-1"
              data-row={index()}
              aria-disabled={row.item.disabled ? 'true' : undefined}
              aria-describedby={row.item.disabled ? `${id}-why-${index()}` : undefined}
              aria-keyshortcuts={row.item.keys ? keysSpoken(row.item.keys, mac) : undefined}
              onClick={() => choose(row.item)}
              // One item is marked at a time, whether the pointer or the keyboard got there.
              onPointerMove={(event) =>
                event.currentTarget !== document.activeElement && giveKeyboard(event.currentTarget)
              }
            >
              <span class="menu-label">{row.item.label}</span>
              <Show when={row.item.keys}>
                {(keys) => (
                  <span class="menu-keys" aria-hidden="true">
                    {keysShown(keys(), mac)}
                  </span>
                )}
              </Show>
              <Show when={row.item.disabled}>
                {/* Read as the item's description, not as a part of its name. */}
                <span class="menu-why" id={`${id}-why-${index()}`} aria-hidden="true">
                  {row.item.disabled}
                </span>
              </Show>
            </button>
          )
        }
      </For>
    </div>
  );
}

/**
 * The context menu of the editor, and what goes with it for the whole window:
 * the system's menu is kept out wherever it has nothing to say, the Menu key
 * and Shift+F10 open the menu of what has the keyboard, and an open menu
 * closes when the user turns to anything else. Drawn once, by the app.
 */
/**
 * Gives a part of the menu the keyboard, and leaves what is selected on the page selected.
 *
 * WebKit takes a selection away whenever the keyboard goes to something outside it, the menu
 * included. The text a menu was opened on would lose its mark the moment the menu shows, and
 * "Copy" would stand next to text that no longer looks selected. So what was selected before the
 * keyboard moved is selected again after it.
 */
function giveKeyboard(el: HTMLElement | null | undefined) {
  if (!el) return;
  const selection = window.getSelection();
  const ranges: Range[] = [];
  if (selection && !selection.isCollapsed) {
    for (let at = 0; at < selection.rangeCount; at++) ranges.push(selection.getRangeAt(at).cloneRange());
  }
  el.focus();
  if (!selection || ranges.length === 0 || !selection.isCollapsed) return;
  selection.removeAllRanges();
  for (const range of ranges) selection.addRange(range);
}

export function ContextMenu(): JSX.Element {
  onMount(() => {
    // On the window, after everything in the page: a part of the interface with a menu of its own answers first.
    const onContextMenu = (event: MouseEvent) => answerElsewhere(event);
    const onKeyDown = (event: KeyboardEvent) => void answerKey(event);
    window.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', notePress, true);
    onCleanup(() => {
      window.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', notePress, true);
    });
  });

  // While a menu is open: a press or a turn of the wheel anywhere else, a window of another size
  // or one that is left, and another screen all close it.
  createEffect(
    on(openMenu, (open) => {
      if (!open) return;
      const outside = (event: Event) => !(event.target instanceof Element && event.target.closest('.menu'));
      const onPress = (event: Event) => outside(event) && closeMenu();
      const onWheel = (event: Event) => outside(event) && closeMenu();
      const onAway = () => closeMenu();
      window.addEventListener('pointerdown', onPress, true);
      window.addEventListener('wheel', onWheel, { capture: true, passive: true });
      window.addEventListener('touchmove', onWheel, { capture: true, passive: true });
      window.addEventListener('resize', onAway);
      window.addEventListener('blur', onAway);
      window.addEventListener('hashchange', onAway);
      onCleanup(() => {
        window.removeEventListener('pointerdown', onPress, true);
        window.removeEventListener('wheel', onWheel, true);
        window.removeEventListener('touchmove', onWheel, true);
        window.removeEventListener('resize', onAway);
        window.removeEventListener('blur', onAway);
        window.removeEventListener('hashchange', onAway);
      });
    }),
  );

  return (
    <>
      <Show when={openMenu()} keyed>
        {(open) => <Menu menu={open} />}
      </Show>
      <Show when={menuNote()}>
        <div class="menu-note" role="alert">
          <span class="grow">{menuNote()}</span>
          <button type="button" class="btn tiny" onClick={() => sayNote(null)}>
            Dismiss
          </button>
        </div>
      </Show>
    </>
  );
}
