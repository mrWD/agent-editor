/**
 * Hints on the interface itself: a ring around one thing on screen and a card
 * beside it that says what it is. This file is the part that draws nothing:
 * what a step is, and where its card goes.
 */

/**
 * The parts of the tour, in the order they are played: hints on Home before a
 * first task, hints in that task once its agent has had a first turn, and
 * hints on Issues. The setup's dialogs stand between them.
 */
export const PARTS = ['Tasks', 'Review', 'Issues'] as const;
export type Part = (typeof PARTS)[number];

/** One hint of a tour. */
export type TourStep = {
  /** What the hint is about, as a selector of the element on screen. */
  target: string;
  /** The page the element is on, such as `#/issues`. The tour goes there first. */
  route?: string;
  /** The part of the tour the hint belongs to. None for the last hint of all, which closes every part. */
  part?: Part;
  title: string;
  text: string;
  /** More to say, as a short list under the text. */
  lines?: string[];
  /** A line under the text in a softer voice: why the hint is here, or what comes after it. */
  note?: string;
  /**
   * True when the thing itself may be pressed: pressing it is the way on, the
   * same as "Next". Anything else on screen cannot be pressed during a tour.
   */
  press?: boolean;
  /**
   * True when the thing can be used while the hint waits: typed into, picked
   * from, pressed. Using it does not move the tour on by itself.
   */
  use?: boolean;
  /**
   * A wider part of the screen that stays usable around the ringed thing, as a
   * selector: the ring stays on the target, the rest of it is not dimmed.
   */
  hole?: string;
  /** A word beside the ring, such as "Press it". */
  badge?: string;
};

/** Where a hint stands in its part: its number there, how many the part has, and the parts behind it. */
export type Count = { part: Part | null; index: number; of: number; behind: Part[] };

/**
 * Counts a hint within its part ("2 of 6"), as the card says it. The last hint
 * of all belongs to no part, and every part is behind it.
 */
export function countOf(steps: TourStep[], at: number): Count {
  const step = steps[at];
  const part = step?.part ?? null;
  if (!part) return { part: null, index: 0, of: 0, behind: [...PARTS] };
  const same = steps.map((one, index) => ({ one, index })).filter(({ one }) => one.part === part);
  return {
    part,
    index: same.findIndex(({ index }) => index === at) + 1,
    of: same.length,
    behind: PARTS.slice(0, PARTS.indexOf(part)),
  };
}

export type Box = { top: number; left: number; width: number; height: number };
export type Size = { width: number; height: number };
export type Placed = { top: number; left: number; side: 'below' | 'above' | 'right' | 'left' | 'middle' };

/** How far the card stands from what it points at, and from the edge of the window. */
const GAP = 12;
const EDGE = 8;

const within = (value: number, least: number, most: number) => Math.min(Math.max(value, least), Math.max(least, most));

/**
 * Where the card goes: under what it points at when there is room, else
 * above, else beside it, and in the middle of the window when nothing fits or
 * there is nothing to point at. It never leaves the window.
 */
export function place(target: Box | null, card: Size, view: Size): Placed {
  const middle: Placed = {
    top: within((view.height - card.height) / 2, EDGE, view.height - card.height - EDGE),
    left: within((view.width - card.width) / 2, EDGE, view.width - card.width - EDGE),
    side: 'middle',
  };
  if (!target) return middle;
  const across = within(target.left + target.width / 2 - card.width / 2, EDGE, view.width - card.width - EDGE);
  const down = within(target.top + target.height / 2 - card.height / 2, EDGE, view.height - card.height - EDGE);
  const bottom = target.top + target.height;
  const right = target.left + target.width;
  if (bottom + GAP + card.height + EDGE <= view.height) return { top: bottom + GAP, left: across, side: 'below' };
  if (target.top - GAP - card.height >= EDGE)
    return { top: target.top - GAP - card.height, left: across, side: 'above' };
  if (right + GAP + card.width + EDGE <= view.width) return { top: down, left: right + GAP, side: 'right' };
  if (target.left - GAP - card.width >= EDGE) return { top: down, left: target.left - GAP - card.width, side: 'left' };
  return middle;
}

/** The ring around what a hint points at: the element's own box, a little wider. */
export function ringOf(target: Box, pad = 4): Box {
  return {
    top: target.top - pad,
    left: target.left - pad,
    width: target.width + pad * 2,
    height: target.height + pad * 2,
  };
}

/** The little point on the card's edge that shows what the card talks about. */
export type Pointer = { side: 'top' | 'bottom' | 'left' | 'right'; offset: number };

/**
 * Where the point goes: on the edge of the card that faces the ring, across
 * from the ring's middle, never into the card's rounded corners. Nothing when
 * the card stands in the middle of the window.
 */
export function pointerOf(ring: Box | null, card: Placed, size: Size, corner = 18): Pointer | null {
  if (!ring || card.side === 'middle') return null;
  const along = (centre: number, start: number, length: number) =>
    Math.round(within(centre - start, corner, length - corner));
  if (card.side === 'below' || card.side === 'above') {
    return {
      side: card.side === 'below' ? 'top' : 'bottom',
      offset: along(ring.left + ring.width / 2, card.left, size.width),
    };
  }
  return {
    side: card.side === 'right' ? 'left' : 'right',
    offset: along(ring.top + ring.height / 2, card.top, size.height),
  };
}
