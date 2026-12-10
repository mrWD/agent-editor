/**
 * A click with the middle button, the wheel, on a tab closes the tab, as it
 * does in every editor and browser.
 *
 * The press and the release are followed by hand: not every web view tells a
 * page of such a click in one event. The press is also where the browser
 * would start scrolling by itself, and the release where Linux would paste
 * the selection; neither is wanted on a tab.
 */

/** The part of a mouse event that is looked at here. */
type Press = { button: number; preventDefault: () => void };

const MIDDLE = 1;

/**
 * Handlers for an element that does `act` when the middle button is pressed
 * and let go on it. A press that leaves the element before it is let go does
 * nothing, the way a click that is dragged away does nothing.
 */
export function middleClick(act: () => void) {
  let pressed = false;
  return {
    onMouseDown: (event: Press) => {
      if (event.button !== MIDDLE) return;
      event.preventDefault();
      pressed = true;
    },
    onMouseUp: (event: Press) => {
      if (event.button !== MIDDLE) return;
      event.preventDefault();
      const whole = pressed;
      pressed = false;
      if (whole) act();
    },
    onMouseLeave: () => {
      pressed = false;
    },
    onAuxClick: (event: Press) => {
      if (event.button === MIDDLE) event.preventDefault();
    },
  };
}
