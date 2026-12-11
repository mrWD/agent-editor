import { createSignal, onCleanup, Show, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';

/** What the tip of a tab says, and where on the screen it stands. */
type Shown = { id: string; path: string; dirty: boolean; left: number; top: number };

/** How long the pointer rests on a tab before its tip shows. */
const REST_MS = 350;
/** The room kept between the tip and the edge of the window. */
const EDGE = 8;

/**
 * The tip of a tab: the whole path of its file, in letters large enough to read. The system's
 * own tip (`title`) is small and cannot be made larger. It shows when the pointer rests on the
 * tab or the keyboard reaches it, under the tab, and never runs out of the window.
 */
export function createTabTip() {
  const [shown, setShown] = createSignal<Shown | null>(null);
  let waiting: number | undefined;

  const hide = () => {
    window.clearTimeout(waiting);
    setShown(null);
  };
  const show = (under: HTMLElement, what: { id: string; path: string; dirty: boolean }, rest = REST_MS) => {
    window.clearTimeout(waiting);
    waiting = window.setTimeout(() => {
      const box = under.getBoundingClientRect();
      setShown({ ...what, left: box.left, top: box.bottom + 6 });
    }, rest);
  };
  onCleanup(() => window.clearTimeout(waiting));

  /** A long path under a tab at the right edge is moved left until it is all in the window. */
  const keepInside = (tip: HTMLElement) =>
    requestAnimationFrame(() => {
      const over = tip.getBoundingClientRect().right - (window.innerWidth - EDGE);
      if (over > 0) tip.style.left = `${Math.max(EDGE, tip.offsetLeft - over)}px`;
    });

  const Tip = (): JSX.Element => (
    <Show when={shown()}>
      {(tip) => (
        <Portal>
          <div
            class="tab-tip"
            role="tooltip"
            id={tip().id}
            ref={keepInside}
            style={{ left: `${tip().left}px`, top: `${tip().top}px` }}
          >
            <span class="path">{tip().path}</span>
            <Show when={tip().dirty}>
              <span class="soft">not saved</span>
            </Show>
          </div>
        </Portal>
      )}
    </Show>
  );

  return { show, hide, shown, Tip };
}
