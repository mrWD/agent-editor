import { createEffect, createSignal, onCleanup, Show, type JSX } from 'solid-js';
import { PICTURES_AT_ONCE } from '../core/devices';

/**
 * What the frames of the Preview share, a browser width and a device alike: the handle a
 * frame is moved by, the menu behind its "⋯", and the gate the pictures of devices pass.
 */

/** Three dots in a row: what opens a frame's menu. */
export const Dots = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <circle cx="3.5" cy="8" r="1.3" />
    <circle cx="8" cy="8" r="1.3" />
    <circle cx="12.5" cy="8" r="1.3" />
  </svg>
);

/** Six dots in two columns: a handle to drag by. */
export const Grip = () => (
  <svg width="10" height="14" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
    <circle cx="3" cy="3.5" r="1.2" />
    <circle cx="7" cy="3.5" r="1.2" />
    <circle cx="3" cy="8" r="1.2" />
    <circle cx="7" cy="8" r="1.2" />
    <circle cx="3" cy="12.5" r="1.2" />
    <circle cx="7" cy="12.5" r="1.2" />
  </svg>
);

/**
 * The handle of a frame. Dragged, it moves the frame among the others (the Preview works out
 * where it lands); with the keyboard, the arrow keys move it one place at a time.
 */
export function Handle(props: {
  name: string;
  /** A place forward (-1) or back (+1), from the keyboard. */
  onStep: (by: number) => void;
  /** The pointer went down on the handle: the Preview follows it from there. */
  onGrab: (event: PointerEvent) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      class="frame-handle"
      aria-label={`Move ${props.name}`}
      title="Drag to move it among the others, or press the arrow keys"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        // The pointer stays the handle's while it is dragged, also over the pages in the frames.
        event.currentTarget.setPointerCapture?.(event.pointerId);
        props.onGrab(event);
      }}
      onKeyDown={(event) => {
        const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
        if (by === undefined) return;
        event.preventDefault();
        props.onStep(by);
      }}
    >
      <Grip />
    </button>
  );
}

/**
 * The "⋯" of a frame and the menu it opens: a small panel of buttons beside it. It closes on
 * Escape, on a press elsewhere, and when the window loses its focus.
 */
export function MoreMenu(props: { name: string; children: (close: () => void) => JSX.Element }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [place, setPlace] = createSignal({ left: 0, top: 0 });
  let button: HTMLButtonElement | undefined;
  let panel: HTMLDivElement | undefined;
  const close = () => setOpen(false);
  const toggle = () => {
    if (open()) return close();
    const box = button!.getBoundingClientRect();
    // Beside the button, inside the window: to its left when there is no room on the right.
    const width = 340;
    const left = box.right + 8 + width > window.innerWidth ? Math.max(8, box.right - width) : box.left;
    // Under the button when there is room for the whole panel, else as low as it still fits.
    const tall = Math.min(560, window.innerHeight - 24);
    setPlace({ left, top: Math.max(12, Math.min(box.bottom + 4, window.innerHeight - tall - 12)) });
    setOpen(true);
  };
  createEffect(() => {
    if (!open()) return;
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel?.contains(target) && !button?.contains(target)) close();
    };
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('blur', close);
    onCleanup(() => {
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('blur', close);
    });
  });
  return (
    <>
      <button
        ref={button}
        type="button"
        class="icon-button frame-more"
        aria-label={`More for ${props.name}`}
        aria-haspopup="dialog"
        aria-expanded={open()}
        title="Its buttons: see it big, how it looks, hide or remove it"
        onClick={toggle}
      >
        <Dots />
      </button>
      <Show when={open()}>
        <div
          ref={panel}
          class="frame-menu"
          role="dialog"
          aria-label={props.name}
          style={{ left: `${place().left}px`, top: `${place().top}px` }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
            button?.focus();
          }}
        >
          {props.children(close)}
        </div>
      </Show>
    </>
  );
}

/**
 * Lets only so many pictures of devices be on their way at once: each device asks for its own,
 * and many at once would keep a busy computer from anything else.
 */
export function createGate(most = PICTURES_AT_ONCE) {
  let busy = 0;
  const waiting: (() => void)[] = [];
  return {
    async run<T>(work: () => Promise<T>): Promise<T> {
      if (busy >= most) await new Promise<void>((resolve) => waiting.push(resolve));
      busy += 1;
      try {
        return await work();
      } finally {
        busy -= 1;
        waiting.shift()?.();
      }
    },
  };
}
export type Gate = ReturnType<typeof createGate>;
