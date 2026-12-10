import { describe, expect, it } from 'vitest';
import { middleClick } from './middleClick';

/** A press of a mouse button that notes whether the browser was told to leave it alone. */
function press(button: number) {
  const event = { button, prevented: false, preventDefault: () => (event.prevented = true) };
  return event;
}

describe('a click with the middle button', () => {
  it('does its work when the wheel is pressed and let go on the element', () => {
    let closed = 0;
    const tab = middleClick(() => closed++);
    tab.onMouseDown(press(1));
    expect(closed).toBe(0);
    tab.onMouseUp(press(1));
    expect(closed).toBe(1);
  });

  it('keeps the browser from scrolling by itself, and from pasting on the release', () => {
    const tab = middleClick(() => {});
    const down = press(1);
    const up = press(1);
    const click = press(1);
    tab.onMouseDown(down);
    tab.onMouseUp(up);
    tab.onAuxClick(click);
    expect([down.prevented, up.prevented, click.prevented]).toEqual([true, true, true]);
  });

  it('leaves the other buttons alone', () => {
    let closed = 0;
    const tab = middleClick(() => closed++);
    for (const button of [0, 2]) {
      const down = press(button);
      const up = press(button);
      tab.onMouseDown(down);
      tab.onMouseUp(up);
      tab.onAuxClick(up);
      expect(down.prevented || up.prevented, `button ${button}`).toBe(false);
    }
    expect(closed).toBe(0);
  });

  it('does nothing when the press began somewhere else, or left before it was let go', () => {
    let closed = 0;
    const tab = middleClick(() => closed++);
    // Pressed on the empty part of the row and let go over a tab.
    tab.onMouseUp(press(1));
    // Pressed on a tab and dragged away.
    tab.onMouseDown(press(1));
    tab.onMouseLeave();
    tab.onMouseUp(press(1));
    expect(closed).toBe(0);
  });

  it('counts each click once', () => {
    let closed = 0;
    const tab = middleClick(() => closed++);
    tab.onMouseDown(press(1));
    tab.onMouseUp(press(1));
    tab.onMouseUp(press(1));
    expect(closed).toBe(1);
  });
});
