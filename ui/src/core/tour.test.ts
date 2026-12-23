import { describe, expect, it } from 'vitest';
import { countOf, place, pointerOf, ringOf, type TourStep } from './tour';

const view = { width: 1000, height: 700 };
const card = { width: 320, height: 160 };

describe('where the card of a hint goes', () => {
  it('stands under what it points at, centred on it', () => {
    expect(place({ top: 20, left: 400, width: 100, height: 30 }, card, view)).toEqual({
      top: 62,
      left: 290,
      side: 'below',
    });
  });

  it('goes above when there is no room under', () => {
    const placed = place({ top: 640, left: 400, width: 100, height: 40 }, card, view);
    expect(placed).toEqual({ top: 468, left: 290, side: 'above' });
  });

  it('goes beside something as tall as the window', () => {
    expect(place({ top: 0, left: 0, width: 200, height: 700 }, card, view).side).toBe('right');
    expect(place({ top: 0, left: 800, width: 200, height: 700 }, card, view).side).toBe('left');
  });

  it('never leaves the window, however near the edge its target is', () => {
    const atTheEdge = place({ top: 20, left: 980, width: 16, height: 16 }, card, view);
    expect(atTheEdge.left).toBe(1000 - 320 - 8);
    expect(place({ top: 20, left: 0, width: 16, height: 16 }, card, view).left).toBe(8);
  });

  it('stands in the middle when there is nothing to point at, or nowhere to stand', () => {
    expect(place(null, card, view)).toEqual({ top: 270, left: 340, side: 'middle' });
    expect(place({ top: 0, left: 0, width: 1000, height: 700 }, card, view).side).toBe('middle');
    // A window smaller than the card: as far up and left as the edge allows, not off screen.
    expect(place(null, card, { width: 300, height: 100 })).toEqual({ top: 8, left: 8, side: 'middle' });
  });

  it('draws the ring a little wider than the thing', () => {
    expect(ringOf({ top: 10, left: 20, width: 100, height: 30 })).toEqual({ top: 6, left: 16, width: 108, height: 38 });
  });
});

describe('counting the hints of a tour', () => {
  const step = (part?: TourStep['part']): TourStep => ({ target: 'x', title: 't', text: 't', part });
  const issuesAndLast = [step('Issues'), step('Issues'), step('Issues'), step()];

  it('counts a hint within its part, and names the parts behind it', () => {
    expect(countOf(issuesAndLast, 1)).toEqual({ part: 'Issues', index: 2, of: 3, behind: ['Tasks', 'Review'] });
    expect(countOf([step('Tasks'), step('Tasks')], 0)).toEqual({ part: 'Tasks', index: 1, of: 2, behind: [] });
    expect(countOf([step('Review')], 0).behind).toEqual(['Tasks']);
  });

  it('puts the last hint of all in no part, with every part behind it', () => {
    expect(countOf(issuesAndLast, 3)).toEqual({ part: null, index: 0, of: 0, behind: ['Tasks', 'Review', 'Issues'] });
  });
});

describe('the point on the edge of the card', () => {
  const size = { width: 320, height: 160 };

  it('stands on the edge that faces the ring, across from its middle', () => {
    const ring = { top: 20, left: 400, width: 100, height: 30 };
    expect(pointerOf(ring, { top: 62, left: 290, side: 'below' }, size)).toEqual({ side: 'top', offset: 160 });
    expect(pointerOf(ring, { top: 0, left: 290, side: 'above' }, size)).toEqual({ side: 'bottom', offset: 160 });
    expect(
      pointerOf({ top: 100, left: 0, width: 200, height: 100 }, { top: 70, left: 212, side: 'right' }, size),
    ).toEqual({
      side: 'left',
      offset: 80,
    });
  });

  it('keeps out of the rounded corners, and is not there for a card in the middle', () => {
    const farRight = { top: 20, left: 980, width: 16, height: 16 };
    expect(pointerOf(farRight, { top: 62, left: 672, side: 'below' }, size)?.offset).toBe(320 - 18);
    expect(pointerOf(farRight, { top: 270, left: 340, side: 'middle' }, size)).toBeNull();
    expect(pointerOf(null, { top: 62, left: 290, side: 'below' }, size)).toBeNull();
  });
});
